'use strict';

// ─── JS Tube: built-in player (HLS relayed through this server) ───
// yt-dlp resolves a video to YouTube's own HLS ladder (MPEG-TS video, with the audio inside or as a
// playlist of its own), which YouTube serves for some videos. Its separate DASH streams are deliberately
// not used: without YouTube's bot attestation tokens they stop after about a minute of media, for every
// quality. Videos with no HLS play in the YouTube embed instead (the page falls back on its own).
// Playlists are rewritten so every address points back at this server, which fetches the bytes from
// googlevideo.com, because the addresses YouTube hands out are tied to whoever asked. Only addresses
// that came out of those playlists are ever fetched, and only from googlevideo.com.
//
//   GET /api/tube/player                    which player the page should use
//   GET /api/tube/hls/<id>/master.m3u8      the qualities (up to 720p), pointing at the playlists below
//   GET /api/tube/hls/<id>/v<n>.m3u8        one quality's segment list
//   GET /api/tube/hls/<id>/s<n>-<i>.ts      a media segment
//   GET /api/tube/hls/<id>/i<n>-<j>.bin     an init segment (fragmented-MP4 variants only)

const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const config = require('./config');
const { log } = require('./log');
const { sendJson, getClientIp, requireOurPage, HttpError } = require('./http');
const { Places } = require('./limits');
const { BROWSER_HEADERS, readText } = require('./youtube');
const ytdlp = require('./ytdlp');

const ROUTE_RE = /^\/api\/tube\/hls\/([A-Za-z0-9_-]{11})\/(?:(master\.m3u8)|v(\d{1,3})\.m3u8|s(\d{1,3})-(\d{1,5})\.ts|i(\d{1,3})-(\d{1,3})\.bin)$/;
const UPSTREAM_HOST_RE = /(^|\.)googlevideo\.com$/i;
const MAX_PLAYLIST_CHARS = 4 * 1024 * 1024;
const MAX_VARIANTS = 64;
const MAX_SEGMENTS = 20000;
const MAX_HEIGHT = 720;                     // plenty inside a 750 px window, and half the bandwidth of 1080p
const PLAYLIST_TIMEOUT_MS = 20000;
const SEGMENT_TIMEOUT_MS = 60000;

const entries = new Map();    // videoId → entry (see resolve), least recently used first
const pending = new Map();    // videoId → in-flight resolve()
const lookups = new Places(config.tube.maxInFlightResolves, config.tube.maxResolvesPerVisitor);
const transfers = new Places(config.tube.maxInFlightSegments, config.tube.maxSegmentsPerVisitor);

function playerMode() {
    if (config.tube.player === 'embed') return 'embed';
    if (config.tube.player === 'native') return ytdlp.canProvide() ? 'native' : 'embed';
    return config.onVercel || !ytdlp.canProvide() ? 'embed' : 'native';
}

function isUpstream(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && UPSTREAM_HOST_RE.test(parsed.hostname);
    } catch { return false; }
}

function absolute(uri, base) {
    try { return new URL(uri, base).href; } catch { return ''; }
}

// A video someone is watching stays open until YouTube's addresses run out, however many others are
// opened meanwhile and however long it is.
function getEntry(videoId) {
    const entry = entries.get(videoId);
    if (!entry) return null;
    entries.delete(videoId);
    if (entry.openedAt + config.tube.entryTtlMs <= Date.now()) return null;
    entries.set(videoId, entry);
    return entry;
}

// Playing a video again after a while resolves it anew, so the viewer starts with addresses that will last.
function getFreshEntry(videoId) {
    const entry = getEntry(videoId);
    return entry && entry.openedAt + config.tube.reuseMs > Date.now() ? entry : null;
}

// Drops an entry whose addresses have died, unless a newer one has taken its place already.
function forget(videoId, entry) { if (entries.get(videoId) === entry) entries.delete(videoId); }

function trimEntries() {
    while (entries.size > config.tube.maxEntries) {
        const oldest = entries.keys().next().value;
        entries.delete(oldest);
    }
}

// ─── Choosing streams ───

function pickManifest(info) {
    if (typeof info.manifest_url === 'string' && isUpstream(info.manifest_url)) return info.manifest_url;
    for (const format of Array.isArray(info.formats) ? info.formats : []) {
        if (typeof format.manifest_url === 'string' && /m3u8/.test(String(format.protocol)) && isUpstream(format.manifest_url)) return format.manifest_url;
    }
    return null;
}

/** Runs yt-dlp once per video (single-flight) and remembers which streams to relay. */
function resolve(videoId, visitor) {
    const cached = getFreshEntry(videoId);
    if (cached) return Promise.resolve(cached);
    if (pending.has(videoId)) return pending.get(videoId);
    const release = lookups.take(visitor);
    if (!release) return Promise.reject(new HttpError(503, 'The player is busy. Try again in a moment.', { 'Retry-After': '5' }));

    const promise = (async () => {
        try {
            const info = await ytdlp.info(videoId);
            if (info.is_live || info.live_status === 'is_live' || info.live_status === 'is_upcoming') throw new HttpError(422, 'Live streams play through the YouTube player.');
            const masterUrl = pickManifest(info);
            if (!masterUrl) throw new HttpError(422, 'YouTube serves no HLS stream for this video; it plays in the YouTube player.');
            const entry = { openedAt: Date.now(), masterUrl, masterText: '', variants: [] };
            entry.masterText = rewriteMaster(entry, await fetchPlaylist(masterUrl));
            entries.set(videoId, entry);   // only now: someone may still be watching from the one it replaces
            trimEntries();
            return entry;
        } catch (err) {
            if (err instanceof HttpError) throw err;
            log.warn('JSTUBE', `Resolve failed for ${videoId}: ${err.message}`);   // details stay in the log, not in the response
            throw new HttpError(502, 'Could not open this video.');
        }
    })().finally(() => { release(); pending.delete(videoId); });
    pending.set(videoId, promise);
    return promise;
}

// ─── Fetching from YouTube ───

function noteUpstreamFailure(key, status, what) {
    log.sparing(`tube ${status} ${String(key).slice(0, 80)}`, 'info', 'JSTUBE', `YouTube answered HTTP ${status} for a ${what} (${status === 403 ? 'throttled; the player retries' : 'gone'})`);
}

// An answer that is not read has to be let go of, or its connection stays busy.
function discard(response) { if (response.body) response.body.cancel().catch(() => {}); }

// fetch() that follows redirects only while they stay on googlevideo.com; nothing else is ever requested.
async function fetchUpstream(url, init) {
    let current = url;
    for (let hop = 0; hop < 3; hop++) {
        if (!isUpstream(current)) throw new HttpError(502, 'The stream moved somewhere unexpected');
        const response = await fetch(current, { ...init, redirect: 'manual' });
        if (![301, 302, 303, 307, 308].includes(response.status)) return response;
        const location = response.headers.get('location');
        discard(response);
        if (!location) throw new HttpError(502, 'YouTube redirected nowhere');
        current = absolute(location, current);
    }
    throw new HttpError(502, 'Too many redirects from YouTube');
}

async function fetchPlaylist(url) {
    let response;
    try { response = await fetchUpstream(url, { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(PLAYLIST_TIMEOUT_MS) }); }
    catch (err) { throw err instanceof HttpError ? err : new HttpError(502, 'Could not reach YouTube for the playlist (' + err.message + ')'); }
    if (!response.ok || !response.body) {
        discard(response);
        noteUpstreamFailure(url, response.status, 'playlist');
        throw new HttpError(response.status === 404 || response.status === 410 ? 410 : 502, `YouTube answered HTTP ${response.status} for the playlist`);
    }
    let text;
    try { text = await readText(response, MAX_PLAYLIST_CHARS, new HttpError(502, 'The playlist was unexpectedly large')); }
    catch (err) { throw err instanceof HttpError ? err : new HttpError(502, 'YouTube cut the playlist short (' + err.message + ')'); }
    if (!text.startsWith('#EXTM3U')) throw new HttpError(502, 'YouTube returned something that is not a playlist');
    return text;
}

// ─── YouTube HLS: rewriting real playlists ───

// Master playlist: keep the H.264 quality ladder up to 720p and any separate audio renditions, point
// each at v<n>.m3u8, and drop what is not relayed (subtitles, trick-play streams, session keys).
// YouTube serves two shapes: muxed (audio inside each quality) and demuxed (audio in a rendition group).
function rewriteMaster(entry, text) {
    const lines = text.split(/\r?\n/);
    const out = [];
    const variants = [];
    const add = (uri) => { variants.push({ url: uri, text: null, pending: null, segments: null, maps: null }); return `v${variants.length - 1}.m3u8`; };
    const streams = lines.filter(l => l.startsWith('#EXT-X-STREAM-INF:'));
    const hasH264 = streams.some(l => /CODECS="[^"]*avc1/.test(l));
    let qualities = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
            const next = (lines[i + 1] || '').trim();
            i += 1;
            if (!next || next.startsWith('#')) continue;   // a tag with no address is not a quality
            const uri = absolute(next, entry.masterUrl);
            const res = /RESOLUTION=(\d+)x(\d+)/.exec(line);
            if (res && Math.min(Number(res[1]), Number(res[2])) > MAX_HEIGHT) continue;   // "720p" is the short side; portrait videos count too
            if (hasH264 && !/CODECS="[^"]*avc1/.test(line)) continue;   // VP9/AV1 copies of the same ladder: Safari cannot play them
            if (!isUpstream(uri) || variants.length >= MAX_VARIANTS) continue;
            out.push(line.replace(/,SUBTITLES="[^"]*"/, ''));
            out.push(add(uri));
            qualities += 1;
            continue;
        }
        if (line.startsWith('#EXT-X-MEDIA:')) {
            if (!/TYPE=AUDIO/.test(line)) continue;
            const match = /URI="([^"]+)"/.exec(line);
            const uri = match ? absolute(match[1], entry.masterUrl) : '';
            if (!isUpstream(uri) || variants.length >= MAX_VARIANTS) continue;
            out.push(line.replace(/URI="[^"]+"/, `URI="${add(uri)}"`));
            continue;
        }
        if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:') || line.startsWith('#EXT-X-SESSION-KEY:')) continue;
        if (line.startsWith('#')) out.push(line);
        // A bare address outside a STREAM-INF pair is not part of a valid master playlist: dropped.
    }
    if (!qualities) throw new HttpError(502, 'The playlist has no playable qualities');
    entry.variants = variants;
    return out.join('\n') + '\n';
}

// Quality playlist: every segment address becomes s<n>-<i>.ts (init segments i<n>-<j>.bin).
function rewriteVariant(variant, index, text) {
    const segments = [];
    const maps = [];
    const out = [];
    for (let line of text.split(/\r?\n/)) {
        line = line.trim();
        if (!line) continue;
        if (line.startsWith('#')) {
            if (line.startsWith('#EXT-X-KEY:') && !/METHOD=NONE/.test(line)) throw new HttpError(422, 'Encrypted streams are not supported');
            if (line.startsWith('#EXT-X-MAP:')) {
                const match = /URI="([^"]+)"/.exec(line);
                const uri = match ? absolute(match[1], variant.url) : '';
                if (!isUpstream(uri) || maps.length >= 16) throw new HttpError(502, 'Unexpected init segment address');
                maps.push(uri);
                out.push(line.replace(/URI="[^"]+"/, `URI="i${index}-${maps.length - 1}.bin"`));
                continue;
            }
            out.push(line);
            continue;
        }
        const uri = absolute(line, variant.url);
        if (!isUpstream(uri)) throw new HttpError(502, 'Unexpected segment address');
        if (segments.length >= MAX_SEGMENTS) throw new HttpError(422, 'This video has too many segments');
        segments.push(uri);
        out.push(`s${index}-${segments.length - 1}.ts`);
    }
    if (!segments.length) throw new HttpError(502, 'The playlist has no segments');
    variant.segments = segments;
    variant.maps = maps;
    return out.join('\n') + '\n';
}

// ─── Playlists ───

async function variantText(videoId, entry, index) {
    const variant = entry.variants[index];
    if (!variant) throw new HttpError(404, 'Unknown quality');
    if (variant.text) return variant.text;
    if (!variant.pending) {
        variant.pending = fetchPlaylist(variant.url)
            .then((text) => { variant.text = rewriteVariant(variant, index, text); return variant.text; })
            .catch((err) => { if (err.status === 410) forget(videoId, entry); throw err; })
            .finally(() => { variant.pending = null; });
    }
    return variant.pending;
}

function sendPlaylist(req, res, text) {
    res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : text);
}

// ─── Media bytes ───

// Streams one segment (or byte range of a stream) from YouTube to the viewer and stops when the viewer leaves.
async function proxySegment(req, res, url, contentType, videoId, entry) {
    const release = transfers.take(getClientIp(req));
    if (!release) throw new HttpError(503, 'Too many pieces of video at once. Try again in a moment.', { 'Retry-After': '2' });
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.on('close', onClose);
    try {
        const headers = typeof req.headers.range === 'string' ? { ...BROWSER_HEADERS, Range: req.headers.range } : BROWSER_HEADERS;
        let upstream;
        for (let attempt = 0; ; attempt++) {
            try { upstream = await fetchUpstream(url, { headers, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(SEGMENT_TIMEOUT_MS)]) }); }
            catch (err) {
                if (abort.signal.aborted) return;
                throw err instanceof HttpError ? err : new HttpError(502, 'Could not reach YouTube for the segment (' + err.message + ')');
            }
            // YouTube throttles bursts of range requests with a 403 that clears within a moment: try once more.
            if (upstream.status !== 403 || attempt >= 1) break;
            discard(upstream);
            await new Promise((resolve) => setTimeout(resolve, 400));
            if (abort.signal.aborted) return;
        }
        if (upstream.status !== 200 && upstream.status !== 206) {
            discard(upstream);
            // 404/410: the addresses are gone, so the next play must resolve afresh. A 403 inside the entry's
            // lifetime is YouTube throttling a burst of requests; the player retries it on its own.
            if (upstream.status === 404 || upstream.status === 410) forget(videoId, entry);
            noteUpstreamFailure(videoId, upstream.status, 'segment');
            throw new HttpError(502, `YouTube answered HTTP ${upstream.status} for the segment`, { 'Retry-After': '1' });
        }
        const outHeaders = { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' };
        const length = upstream.headers.get('content-length');
        if (length && !upstream.headers.get('content-encoding')) outHeaders['Content-Length'] = length;
        const contentRange = upstream.headers.get('content-range');
        if (contentRange) outHeaders['Content-Range'] = contentRange;
        if (res.destroyed) { abort.abort(); return; }
        res.writeHead(upstream.status, outHeaders);
        if (req.method === 'HEAD' || !upstream.body) { abort.abort(); return res.end(); }
        await pipeline(Readable.fromWeb(upstream.body), res);
    } catch (err) {
        if (res.destroyed || abort.signal.aborted) return;   // the viewer went away mid-segment
        if (res.headersSent) { res.destroy(); return; }
        throw err instanceof HttpError ? err : new HttpError(502, 'Could not fetch the video segment');
    } finally {
        release();
        res.off('close', onClose);
    }
}

// ─── Routing ───

/** Handles /api/tube/* requests. Returns false when the URL is not one of them. */
async function handleTube(req, res, url, ctx) {
    if (url.pathname === '/api/tube/player') {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET, HEAD'); throw new HttpError(405, 'Method not allowed'); }
        // Until yt-dlp is in place (40 MB on the very first start) videos play in the YouTube player
        // instead of waiting; "preparing" tells the page to ask again for the next one.
        const preparing = playerMode() === 'native' && !ytdlp.ready();
        sendJson(res, 200, preparing ? { mode: 'embed', preparing } : { mode: playerMode() });
        return true;
    }
    const match = ROUTE_RE.exec(url.pathname);
    if (!match) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET, HEAD'); throw new HttpError(405, 'Method not allowed'); }
    if (playerMode() !== 'native') throw new HttpError(404, 'The built-in player is off on this server');

    const videoId = match[1];
    if (match[2]) {   // master.m3u8
        // Opening a video runs yt-dlp, so that is what the budget counts; re-reads of an open video are free.
        const ip = getClientIp(req);
        if (!getFreshEntry(videoId)) {
            requireOurPage(req);
            if (!ctx.limiter.consume(ip, 'tube')) throw new HttpError(429, 'Too many videos opened at once. Try again in a minute.', { 'Retry-After': String(ctx.limiter.retryAfterSec(ip, 'tube')) });
        }
        const { masterText } = await resolve(videoId, ip);
        log.debug('JSTUBE', `Playing ${videoId} through the built-in player`);
        sendPlaylist(req, res, masterText);
        return true;
    }
    const entry = getEntry(videoId);
    if (!entry) throw new HttpError(404, 'This video is not open. Play it again.');

    if (match[3] !== undefined) {   // v<n>.m3u8
        sendPlaylist(req, res, await variantText(videoId, entry, Number(match[3])));
        return true;
    }
    // s<n>-<i>.ts or i<n>-<j>.bin. When the video was resolved anew under a viewer who is part-way
    // through, their segment list has to be read again before its addresses are known.
    const isInit = match[4] === undefined;
    const variant = entry.variants[Number(isInit ? match[6] : match[4])];
    if (variant && !variant.segments) await variantText(videoId, entry, entry.variants.indexOf(variant));
    const address = variant && (isInit ? variant.maps[Number(match[7])] : variant.segments[Number(match[5])]);
    if (!address) throw new HttpError(404, 'Unknown segment');
    await proxySegment(req, res, address, isInit ? 'video/mp4' : 'video/mp2t', videoId, entry);
    return true;
}

/** Warms up the extractor at startup so the first video does not wait for a download. */
function prepare() {
    if (playerMode() !== 'native') return;
    ytdlp.prepare()
        .then(() => ytdlp.ensure())
        .then((file) => log('JSTUBE', 'Built-in player ready (yt-dlp: ' + file + ')'))
        .catch((err) => log.warn('JSTUBE', 'Built-in player unavailable, JS Tube will use the YouTube player: ' + err.message));
}

const stop = () => ytdlp.stop();

function status() {
    return { player: playerMode(), open: entries.size, streaming: transfers.taken, ytdlp: ytdlp.status() };
}

module.exports = { handleTube, prepare, stop, status, playerMode };
