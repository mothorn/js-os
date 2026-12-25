'use strict';

// ─── yt-dlp: the extractor behind the built-in JS Tube player ───
// Downloads the official yt-dlp release for this platform into the cache directory the first time it
// is needed and compares it with the latest release once a day, so a plain `npm start` plays videos
// without any manual setup and keeps up with YouTube's changes (a stale copy quietly loses videos).
// YTDLP_PATH pins a binary of your own; a copy on PATH is only used when the download is impossible.
// YouTube requires a JavaScript runtime to solve its player challenges; the Node running this server
// is handed to yt-dlp for that.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const config = require('./config');
const { log } = require('./log');

const LATEST = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
const RELEASE_RE = /^https:\/\/github\.com\/yt-dlp\/yt-dlp\/releases\/download\/[A-Za-z0-9._-]+\//;
const CHECK_AFTER_MS = 24 * 60 * 60 * 1000;         // a managed binary is compared with the latest release once a day
const RETRY_AFTER_MS = 60 * 60 * 1000;              // after a failed check or a failed run, at most one more look per hour
const RETRY_FIRST_MS = 5 * 60 * 1000;               // with no binary at all, videos use the YouTube player this long between tries
const LOOKUP_TIMEOUT_MS = 20000;
const DOWNLOAD_TIMEOUT_MS = 180000;
const MAX_BINARY_BYTES = 200 * 1024 * 1024;
const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 3000;
const STALE_TEMP_MS = 10 * 60 * 1000;
const EXE = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';

/** @type {{ binary: { path: string, managed: boolean, standIn?: boolean } | null, updating: Promise<{ path: string, changed: boolean }> | null, lastCheckAt: number, lastForcedAt: number, lastError: string | null, unavailableUntil: number }} */
const state = {
    binary: null,
    updating: null,        // in-flight update()
    lastCheckAt: 0,
    lastForcedAt: 0,
    lastError: null,
    unavailableUntil: 0,   // no binary could be had; not worth trying again before this
};
const running = new Set();   // child processes, so a shutdown can take them along

// Alpine and other musl systems cannot run the glibc build. Node reports the glibc it runs on; when
// it reports none and a musl loader is mapped, this is musl (the test the detect-libc package uses).
/** @type {boolean | undefined} */
let musl;
function onMusl() {
    if (musl === undefined) {
        musl = false;
        try {
            // Without this the report looks up the name of every connection, and everything waits while a name
            // server that does not answer takes its ten seconds each.
            /** @type {any} */ (process.report).excludeNetwork = true;
            const report = /** @type {any} */ (process.report.getReport());
            musl = !report.header.glibcVersionRuntime && report.sharedObjects.some((file) => /ld-musl-|libc\.musl-/.test(file));
        } catch { /* no report on this runtime: assume glibc */ }
    }
    return musl;
}

function releaseAsset(platform = process.platform, arch = process.arch, isMusl = platform === 'linux' && onMusl()) {
    if (platform === 'darwin') return 'yt-dlp_macos';            // universal: Intel and Apple Silicon
    if (platform === 'win32') {
        if (arch === 'arm64') return 'yt-dlp_arm64.exe';
        return arch === 'ia32' ? 'yt-dlp_x86.exe' : 'yt-dlp.exe';
    }
    if (platform === 'linux') {
        if (arch === 'x64') return isMusl ? 'yt-dlp_musllinux' : 'yt-dlp_linux';
        if (arch === 'arm64') return isMusl ? 'yt-dlp_musllinux_aarch64' : 'yt-dlp_linux_aarch64';
    }
    return null;   // 32-bit ARM Linux only ships a zip; set YTDLP_PATH there
}

const managedPath = () => path.join(config.tube.cacheDir, 'bin', EXE);
const ytdlpCacheDir = () => path.join(config.tube.cacheDir, 'yt-dlp');
const tempDir = () => path.join(config.tube.cacheDir, 'tmp');

async function isExecutable(file) {
    try {
        await fsp.access(file, fs.constants.X_OK);
        return (await fsp.stat(file)).isFile();
    } catch { return false; }
}

async function findOnPath() {
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
        const candidate = path.join(dir, EXE);
        if (await isExecutable(candidate)) return candidate;
    }
    return null;
}

async function mtimeOf(file) {
    try { return (await fsp.stat(file)).mtimeMs; } catch { return 0; }
}

async function sha256Of(file) {
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(file), hash);
    return hash.digest('hex');
}

/** True when this machine can have a yt-dlp at all (configured, found, or downloadable). */
function canProvide() {
    return Boolean(state.binary || config.tube.ytdlpPath || releaseAsset());
}

/** The checksum a release publishes for one of its files: a line of SHA2-256SUMS, "<64 hex>  <name>". */
function checksumFor(sums, asset) {
    for (const line of sums.split('\n')) {
        const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
        if (match && match[2] === asset) return match[1];
    }
    return null;
}

// Where the latest release lives and what its file must hash to. The "latest" address redirects to a
// numbered release; the checksums are read from that same release, so a release published between the
// two requests cannot make a good download look corrupt.
async function latestRelease(asset) {
    const pointer = await fetch(LATEST + asset, { redirect: 'manual', signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (pointer.body) pointer.body.cancel().catch(() => {});
    const base = (RELEASE_RE.exec(pointer.headers.get('location') || '') || [])[0];
    if (!base) throw new Error(`could not find the latest yt-dlp release (HTTP ${pointer.status})`);
    const response = await fetch(base + 'SHA2-256SUMS', { redirect: 'follow', signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`could not read the yt-dlp checksums (HTTP ${response.status})`);
    const sha256 = checksumFor((await response.text()).slice(0, 65536), asset);
    if (!sha256) throw new Error(`the yt-dlp release lists no checksum for ${asset}`);
    return { url: base + asset, sha256, version: base.split('/').at(-2) };
}

// Puts a finished download in place of the installed one.
async function install(download, target) {
    try { await fsp.rename(download, target); return; }
    catch { /* Windows, while the installed one is running: it cannot be replaced then, but it can be renamed */ }
    const old = target + '.old';
    await fsp.rm(old, { force: true });
    await fsp.rename(target, old);
    try { await fsp.rename(download, target); }
    catch (err) { await fsp.rename(old, target).catch(() => {}); throw err; }
    fsp.rm(old, { force: true }).catch(() => {});   // not while it is running; prepare() gets it at the next start
}

// Brings the managed binary in line with the latest release: nothing to do when the installed file
// already has the published checksum, otherwise a download that is only installed when it has it.
// The checksum comes from the same place as the file, so it catches a damaged or truncated download
// and a wrong file, not a compromised release. Single-flight. Resolves to { path, changed }.
function update(reason) {
    if (state.updating) return state.updating;
    state.updating = (async () => {
        const asset = releaseAsset();
        if (!asset) throw new Error(`no yt-dlp release exists for ${process.platform}/${process.arch}; set YTDLP_PATH`);
        const target = managedPath();
        const release = await latestRelease(asset);
        if (await isExecutable(target) && await sha256Of(target) === release.sha256) {
            const now = new Date();
            await fsp.utimes(target, now, now).catch(() => {});   // the file's time records when it was last known current
            log.debug('JSTUBE', `yt-dlp ${release.version} is current (${reason})`);
            state.lastError = null;
            state.binary = { path: target, managed: true };
            return { path: target, changed: false };
        }

        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.mkdir(tempDir(), { recursive: true });
        log('JSTUBE', `Downloading yt-dlp ${release.version} (${asset}): ${reason}`);
        const response = await fetch(release.url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        if (!response.ok || !response.body) throw new Error(`yt-dlp download failed: HTTP ${response.status}`);
        const declared = parseInt(response.headers.get('content-length') || '0', 10);
        if (declared > MAX_BINARY_BYTES) throw new Error('yt-dlp download is unexpectedly large');

        const temp = path.join(tempDir(), `${asset}-${process.pid}`);   // another server may share this directory
        const hash = crypto.createHash('sha256');
        let size = 0;
        const meter = new Transform({
            transform(chunk, _encoding, callback) {
                size += chunk.length;
                if (size > MAX_BINARY_BYTES) return callback(new Error('yt-dlp download is unexpectedly large'));
                hash.update(chunk);
                callback(null, chunk);
            },
        });
        try {
            // pipeline() tears everything down on any error (network, disk full, unwritable directory).
            await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(temp, { mode: 0o755 }));
            if (hash.digest('hex') !== release.sha256) throw new Error('yt-dlp download does not match its published checksum');
            await fsp.chmod(temp, 0o755).catch(() => {});
            await install(temp, target);
        } catch (err) {
            await fsp.rm(temp, { force: true }).catch(() => {});
            throw err;
        }
        state.lastError = null;
        state.binary = { path: target, managed: true };
        log('JSTUBE', `yt-dlp ${release.version} ready at ${target} (${Math.round(size / 1048576)} MB)`);
        return { path: target, changed: true };
    })().catch((err) => { state.lastError = err.message; throw err; })
        .finally(() => { state.updating = null; });
    return state.updating;
}

// YouTube changes break old extractors, so a managed binary is checked against the latest release once
// a day, behind whatever request noticed that the check was due. A copy from PATH that stands in for a
// download that failed is replaced as soon as one succeeds.
function refreshIfDue() {
    const { binary } = state;
    if (!binary || !(binary.managed || binary.standIn) || state.updating) return;
    const now = Date.now();
    if (now - state.lastCheckAt < RETRY_AFTER_MS) return;
    state.lastCheckAt = now;
    mtimeOf(binary.path)
        .then((mtime) => (binary.standIn || now - mtime > CHECK_AFTER_MS ? update('daily check') : null))
        .catch((err) => log.warn('JSTUBE', 'yt-dlp update check failed: ' + err.message));
}

/** Whether a video opened now could be resolved at once: false during the first download and after it failed. */
function ready() {
    if (state.binary) return true;
    if (Date.now() < state.unavailableUntil || state.updating) return false;
    ensure().catch(() => {});   // nothing here yet: get one for the videos after this one
    return false;
}

/** Path to a usable yt-dlp, downloading one on first use. */
async function ensure() {
    if (state.binary && await isExecutable(state.binary.path)) { refreshIfDue(); return state.binary.path; }
    state.binary = null;
    if (config.tube.ytdlpPath) {
        if (!await isExecutable(config.tube.ytdlpPath)) throw new Error(`YTDLP_PATH (${config.tube.ytdlpPath}) is not an executable file`);
        state.binary = { path: config.tube.ytdlpPath, managed: false };
        return state.binary.path;
    }
    const managed = managedPath();
    if (await isExecutable(managed)) {
        state.binary = { path: managed, managed: true };
        refreshIfDue();
        return managed;
    }
    if (Date.now() < state.unavailableUntil) throw new Error('yt-dlp is unavailable: ' + state.lastError);
    try { return (await update('first use')).path; }
    catch (err) {
        const onPath = await findOnPath();
        if (!onPath) { state.unavailableUntil = Date.now() + RETRY_FIRST_MS; throw err; }
        log.warn('JSTUBE', `yt-dlp download failed (${err.message}); using the copy on PATH at ${onPath}`);
        state.binary = { path: onPath, managed: false, standIn: releaseAsset() !== null };   // for some platforms there is nothing to download
        state.lastCheckAt = Date.now();
        return onPath;
    }
}

// ─── Running it ───

// What the child may see of this server's environment: enough to start, find its way to the network
// and speak the right language. yt-dlp passes its environment on to the JavaScript runtime that runs
// YouTube's player code, which has no business reading API keys or TURN secrets.
const CHILD_ENV = new Set([
    'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'TZ',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
    // Windows cannot start a program, or open a socket, without these
    'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME',
    'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
]);

function childEnv(source = process.env) {
    const env = {};
    for (const [name, value] of Object.entries(source)) {
        const upper = name.toUpperCase();
        if (CHILD_ENV.has(upper) || upper.startsWith('LC_')) env[name] = value;
    }
    // The packaged yt-dlp unpacks itself (about 85 MB) into the temp directory for every run. Keeping that
    // inside the cache directory means leftovers from a killed run can be found and cleared (see prepare),
    // and that it runs from a place already known to allow executables.
    env.TMPDIR = env.TEMP = env.TMP = tempDir();
    env.PYTHONIOENCODING = 'utf-8';
    return env;
}

/** Creates the temp directory and clears what killed runs and updates left behind. Safe to call at every start. */
async function prepare() {
    const dir = tempDir();
    await fsp.mkdir(dir, { recursive: true });
    await fsp.rm(managedPath() + '.old', { force: true }).catch(() => {});
    const cutoff = Date.now() - STALE_TEMP_MS;   // a run lasts 90 seconds at most; anything this old is abandoned
    for (const name of await fsp.readdir(dir)) {
        const entry = path.join(dir, name);
        if (await mtimeOf(entry) < cutoff) await fsp.rm(entry, { recursive: true, force: true }).catch(() => {});
    }
}

// yt-dlp spawns a JavaScript runtime of its own for YouTube's challenges. The whole tree runs in its own
// process group, so stopping a stuck run takes the runtime with it and nothing in that tree can signal us.
const OWN_GROUP = process.platform !== 'win32';

function signalTree(child, signal) {
    const alone = () => { try { child.kill(signal); } catch { /* already gone */ } };
    if (OWN_GROUP) {
        try { process.kill(-child.pid, signal); } catch { alone(); }
        return;
    }
    // Windows has no process groups, and what was started is only a launcher for the actual program. Detached,
    // because this process may be about to end itself.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, detached: true, stdio: 'ignore' }).on('error', alone).unref();
}

function run(binary, args, timeoutMs) {
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: OWN_GROUP, env: childEnv() });
        } catch (err) { return reject(err); }
        running.add(child);
        const stdout = [];
        let outBytes = 0;
        let stderr = '';
        let done = false;
        let closed = false;
        const gone = () => { closed = true; running.delete(child); };
        const finish = (err, result) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (err) reject(err); else resolve(result);
        };
        // Asked to stop, the packaged yt-dlp removes what it unpacked; killed outright it leaves it behind.
        // So: ask first, and insist only if the tree is still there a few seconds later.
        const stop = (reason) => {
            finish(new Error(reason));
            signalTree(child, 'SIGTERM');
            setTimeout(() => { if (!closed) signalTree(child, 'SIGKILL'); }, KILL_GRACE_MS).unref();
        };
        const timer = setTimeout(() => stop('yt-dlp took too long'), timeoutMs);
        child.on('error', (err) => { gone(); finish(err); });
        child.stdout.on('data', (chunk) => {
            if (done) return;
            outBytes += chunk.length;
            if (outBytes > MAX_STDOUT_BYTES) { stop('yt-dlp output was too large'); return; }
            stdout.push(chunk);
        });
        child.stderr.on('data', (chunk) => { if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8'); });
        child.on('close', (code) => { gone(); finish(null, { code, stdout: Buffer.concat(stdout).toString('utf8'), stderr }); });
    });
}

/** Ends the runs still going. They have process groups of their own, so they would outlive this process. */
function stop() {
    for (const child of running) signalTree(child, 'SIGTERM');
}

// "ERROR: [youtube] abc: Sign in to confirm ..." → "Sign in to confirm ..."
function cleanError(stderr) {
    const lines = stderr.split('\n').map(s => s.trim()).filter(Boolean);
    const error = [...lines].reverse().find(line => line.startsWith('ERROR:')) || lines[lines.length - 1] || '';
    return error.replace(/^ERROR:\s*/, '').replace(/^\[[^\]]+\]\s*[A-Za-z0-9_-]{11}:\s*/, '').slice(0, 200);
}

// yt-dlp reports a missing JavaScript runtime, a failed challenge or an outdated release as warnings and
// still exits successfully, with fewer streams. Each distinct warning is logged once an hour, so the
// reason videos fall back to the YouTube player is on record without a line per video.
const warned = new Map();
function noteWarnings(stderr) {
    const now = Date.now();
    for (const line of stderr.split('\n')) {
        if (!line.startsWith('WARNING:')) continue;
        const text = line.slice(8).trim().replace(/^\[[^\]]+\]\s*([A-Za-z0-9_-]{11}:\s*)?/, '').slice(0, 300);
        if (!text || (warned.get(text) || 0) > now - RETRY_AFTER_MS) continue;
        warned.set(text, now);
        if (warned.size > 50) warned.delete(warned.keys().next().value);
        log.warn('JSTUBE', 'yt-dlp: ' + text);
    }
}

/** Runs `yt-dlp -J` for a video and returns the parsed metadata (formats, manifests, flags). */
async function info(videoId) {
    const args = [
        // Nothing on this machine may change what the server's lookups do: not a yt-dlp.conf in the working
        // directory or the operator's home, and not a plugin, which yt-dlp would load and run unasked.
        '--ignore-config', '--no-plugin-dirs',
        '-J', '--skip-download', '--no-playlist', '--no-progress',
        '--js-runtimes', 'node:' + process.execPath,
        '--cache-dir', ytdlpCacheDir(),
    ];
    // yt-dlp trusts only the certificates it ships with. These variables say this machine has its own,
    // which is the case behind a company proxy that inspects traffic.
    if (process.env.SSL_CERT_FILE || process.env.SSL_CERT_DIR) args.push('--compat-options', 'no-certifi');
    args.push('--', 'https://www.youtube.com/watch?v=' + videoId);

    const binary = await ensure();
    let result = await run(binary, args, config.tube.resolveTimeoutMs);
    // Only a failure that looks like a broken extractor justifies looking for a new release; a private or removed
    // video, a sign-in wall or a network error would fail identically with the newest yt-dlp.
    const looksLikeExtractorBreak = result.code !== 0 && /nsig|n challenge|signature|player response|unable to extract|jsinterp|failed to parse|jsc|challenge solver/i.test(result.stderr);
    if (looksLikeExtractorBreak && state.binary && (state.binary.managed || state.binary.standIn) && Date.now() - state.lastForcedAt > RETRY_AFTER_MS) {
        state.lastForcedAt = Date.now();
        log.warn('JSTUBE', 'yt-dlp failed (' + cleanError(result.stderr) + '); checking for a newer release');
        try {
            const updated = await update('extractor failure');
            if (updated.changed) result = await run(updated.path, args, config.tube.resolveTimeoutMs);
        } catch (err) { log.warn('JSTUBE', 'yt-dlp update failed: ' + err.message); }
    }
    if (result.code !== 0) throw new Error(cleanError(result.stderr) || `yt-dlp exited with code ${result.code}`);
    noteWarnings(result.stderr);
    try { return JSON.parse(result.stdout); }
    catch { throw new Error('yt-dlp returned unreadable data'); }
}

function status() {
    return {
        ready: Boolean(state.binary),
        managed: state.binary ? state.binary.managed : false,
        downloading: Boolean(state.updating),
        failed: Boolean(state.lastError && !state.binary),
    };
}

module.exports = { ensure, ready, info, status, canProvide, prepare, stop, releaseAsset, checksumFor, childEnv };
