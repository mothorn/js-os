'use strict';

// ─── Static file serving for public/ ───
// Locally this serves everything. On Vercel the CDN serves public/** directly and
// this only sees whatever the CDN did not answer (for example "/").
// Files are read once and answered from memory until they change on disk; the whole folder is under
// a megabyte. When somebody has put more there, the files asked for last stay in memory. Large ones are streamed.

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { log } = require('./log');
const { SECURITY_HEADERS } = require('./http');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
};

// Images, sounds and fonts never change without changing name in practice; code and HTML must revalidate.
const LONG_LIVED = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.mp3', '.wav', '.ogg', '.woff', '.woff2', '.ttf', '.wasm']);

// Text shrinks to roughly a quarter; images, sounds and fonts are compressed already.
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.txt', '.svg', '.wasm']);
const MIN_COMPRESS_BYTES = 1024;
const MAX_FILE_IN_MEMORY = 2 * 1024 * 1024;
const MAX_IN_MEMORY = 32 * 1024 * 1024;   // all of them together
const ENCODERS = {
    br: (body) => promisify(zlib.brotliCompress)(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }),
    gzip: (body) => promisify(zlib.gzip)(body, { level: 9 }),
};

const RESCAN_MS = 1000;
/** @type {{ files: Map<string, string>, at: number, scan: Promise<void> | null }} */
const listing = { files: new Map(), at: -Infinity, scan: null };   // address → path on disk, see find()
const contents = new Map();   // path on disk → { stamp, size, file } where file resolves to { body, tag, encoded }; used last, listed last
const tags = new Map();       // path on disk → { stamp, tag }, also of files that are not in memory any more
const unreadable = new Set(); // folders that have been complained about

function plain(res, status, text) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
}

/** The address a request means, with "..", "." and duplicate slashes resolved; null when it cannot be one. */
function publicAddress(pathname) {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return null; }
    if (decoded.includes('\0') || decoded.includes('\\')) return null;
    const address = path.posix.normalize(decoded);
    return address.endsWith('/') ? address + 'index.html' : address;
}

function scan() {
    listing.scan ??= list().finally(() => { listing.scan = null; });
    return listing.scan;
}

async function list() {
    const files = new Map();
    const walk = async (folder, address, above) => {
        await Promise.all((await fsp.readdir(folder, { withFileTypes: true })).map(async (entry) => {
            // Dotfiles (.DS_Store, a stray .env) are never meant for visitors.
            if (entry.name.startsWith('.') && entry.name !== '.well-known') return;
            const filePath = path.join(folder, entry.name);
            // Links are followed; one that leads nowhere is left out.
            const what = entry.isSymbolicLink() ? await fsp.stat(filePath).catch(() => null) : entry;
            if (what && what.isFile()) files.set(address + entry.name, filePath);
            if (!what || !what.isDirectory()) return;
            try {
                const real = await fsp.realpath(filePath);
                if (!above.includes(real)) await walk(filePath, address + entry.name + '/', [...above, real]);   // or links could go round in circles
            } catch (err) {
                // Such as lost+found, where public/ is a volume of its own. No reason to serve nothing at all.
                if (!unreadable.has(filePath)) log.warn('HTTP', `Leaving out ${filePath}: ${err.message}`);
                unreadable.add(filePath);
            }
        }));
    };
    await walk(PUBLIC_DIR, '/', [await fsp.realpath(PUBLIC_DIR)]);
    const paths = new Set(files.values());
    for (const known of [contents, tags]) for (const filePath of known.keys()) if (!paths.has(filePath)) known.delete(filePath);
    listing.files = files;
    listing.at = Date.now();
}

/**
 * The file behind an address. Only files found by listing the folder are ever served, by exactly these
 * names. A path put together from what a visitor sent could lead elsewhere, and on Windows and macOS one
 * file answers to thousands of spellings. The folder is listed again, at most once a second, when an
 * address is unknown, so a new file shows up without a restart.
 */
async function find(address) {
    if (!listing.files.has(address) && Math.abs(Date.now() - listing.at) > RESCAN_MS) await scan();
    return listing.files.get(address) || null;
}

/**
 * One byte range of a file: { start, end }, or null when it lies outside the file (416). Undefined when
 * there is no range to honour, which includes several ranges and other units: those get the whole file.
 */
function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
    if (!match || (!match[1] && !match[2])) return undefined;
    if (match[1] && match[2] && Number(match[1]) > Number(match[2])) return undefined;   // not a range at all
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    return start <= end && start < size ? { start, end } : null;
}

// The best encoding this client accepts ("br;q=0" and "identity only" clients get none).
function pickEncoding(header) {
    const accepted = new Set();
    for (const part of String(header || '').toLowerCase().split(',')) {
        const [name, ...params] = part.trim().split(';').map((s) => s.trim());
        if (name && !params.some((p) => /^q=0(\.0*)?$/.test(p))) accepted.add(name);
    }
    return accepted.has('br') ? 'br' : accepted.has('gzip') ? 'gzip' : null;
}

// If-None-Match may list several tags, weak or strong; the comparison for GET is always weak.
function etagMatches(header, etag) {
    if (!header) return false;
    if (header.trim() === '*') return true;
    const bare = etag.replace(/^W\//, '');
    return header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === bare);
}

const hash = (data) => crypto.createHash('sha256').update(data).digest('hex').slice(0, 32);

const stampOf = (stat) => stat.size + '-' + stat.mtimeMs;

// The file from memory, or null when it is too large for that. Its version is a hash of its contents. The
// modification time will not do: Vercel stamps every deployed file with the same date, so an edit that kept
// the size would look unchanged.
function load(filePath, stat) {
    const stamp = stampOf(stat);
    const known = contents.get(filePath);
    contents.delete(filePath);
    if (known && known.stamp === stamp) { contents.set(filePath, known); return known.file; }
    if (stat.size > MAX_FILE_IN_MEMORY) return null;
    let total = stat.size;
    for (const { size } of contents.values()) total += size;
    for (const [oldest, { size }] of contents) {
        if (total <= MAX_IN_MEMORY) break;
        contents.delete(oldest);
        total -= size;
    }
    const file = fsp.readFile(filePath).then((body) => {
        const tag = hash(body);
        tags.set(filePath, { stamp, tag });
        return { body, tag, encoded: {} };
    });
    contents.set(filePath, { stamp, size: stat.size, file });
    file.catch(() => { if (contents.get(filePath)?.file === file) contents.delete(filePath); });
    return file;
}

/** The version of a file; null when it is too large, cannot be read or has just been removed. */
async function versionOf(filePath) {
    try {
        const stat = await fsp.stat(filePath);
        const known = tags.get(filePath);
        if (known && known.stamp === stampOf(stat)) return known.tag;
        const file = await load(filePath, stat);
        return file && file.tag;
    } catch { return null; }
}

/**
 * The version of every file by its address. For a page it covers the security headers as well: the service
 * worker keeps them with the page, and a new policy has to reach people whose page has not changed.
 */
async function fileVersions() {
    await scan();
    const versions = {};
    const files = [...listing.files];
    while (files.length) {   // a few at a time: a system lets nobody open thousands at once
        await Promise.all(files.splice(0, 32).map(async ([address, filePath]) => {
            const tag = await versionOf(filePath);
            if (tag) versions[address] = address.endsWith('.html') ? hash(tag + JSON.stringify(SECURITY_HEADERS)) : tag;
        }));
    }
    return versions;
}

/** The compressed copy, made once per version however many requests arrive while that runs. */
function encodedBody(file, encoding) {
    file.encoded[encoding] ??= ENCODERS[encoding](file.body);
    return file.encoded[encoding];
}

/** @returns {Promise<void>} */
function stream(res, filePath, options) {
    return new Promise((resolve) => {
        if (res.destroyed) { resolve(); return; }   // left already: there will be no 'close' to stop the reading
        const source = fs.createReadStream(filePath, options);
        source.on('error', () => { res.destroy(); resolve(); });
        source.on('close', () => resolve());
        res.on('close', () => source.destroy());   // the visitor left: stop reading the file
        source.pipe(res);
    });
}

async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return plain(res, 405, 'Method not allowed');
    }

    const address = publicAddress(pathname);
    const filePath = address && (await find(address) || await find(address + '/index.html'));
    let stat;
    /** @type {{ body: Buffer, tag: string, encoded: Record<string, Promise<Buffer>> } | null} */
    let file;
    try {
        if (!filePath) throw new Error('no such file');
        stat = await fsp.stat(filePath);
        file = await load(filePath, stat);
    } catch {
        log.debug('HTTP', `404 ${req.method} ${pathname}`);
        return plain(res, 404, 'Not found');
    }

    const ext = path.extname(filePath).toLowerCase();
    const compressible = file !== null && COMPRESSIBLE.has(ext) && file.body.length >= MIN_COMPRESS_BYTES;
    const size = file ? file.body.length : stat.size;
    // A byte range addresses the file itself, so ranged requests always get it uncompressed.
    const encoding = compressible && !req.headers.range ? pickEncoding(req.headers['accept-encoding']) : null;
    const etag = file ? `"${file.tag}${encoding ? '-' + encoding : ''}"` : `W/"${size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': LONG_LIVED.has(ext) ? 'public, max-age=86400' : 'no-cache',
        'ETag': etag,
    };
    if (compressible) headers.Vary = 'Accept-Encoding';

    if (etagMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, headers);
        return res.end();
    }

    if (encoding) {
        const body = await encodedBody(file, encoding);
        headers['Content-Encoding'] = encoding;
        headers['Content-Length'] = body.length;
        res.writeHead(200, headers);
        return res.end(body);
    }

    // Media players (iOS Safari especially) probe audio files with byte ranges. If-Range asks for the
    // range only if the file is still the one the client has a part of.
    headers['Accept-Ranges'] = 'bytes';
    const ifRange = req.headers['if-range'];
    const range = ifRange && ifRange !== etag ? undefined : parseRange(req.headers.range, size);
    if (range === null) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
    }
    if (range) {
        headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
        headers['Content-Length'] = range.end - range.start + 1;
    } else {
        headers['Content-Length'] = size;
    }
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    if (file) return res.end(range ? file.body.subarray(range.start, range.end + 1) : file.body);
    return stream(res, filePath, range);
}

module.exports = { serveStatic, fileVersions, publicAddress, parseRange, pickEncoding };
