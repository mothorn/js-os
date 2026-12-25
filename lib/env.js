'use strict';

// ─── Environment variables ───
// Every setting JS OS takes from the environment is read here, once, with its type and default.
// loadConfig() turns an environment into the frozen object the rest of the server uses and
// reports all malformed values together, so a typo stops the start instead of quietly
// becoming a default.

const net = require('net');
const os = require('os');
const path = require('path');
const v8 = require('v8');

const ROOT = path.join(__dirname, '..');

// What .env.example ships with; a key left like this is the same as no key.
const PLACEHOLDER_RE = /^(your[-_ ]?(api[-_ ]?)?key([-_ ]?here)?|change[-_ ]?me|xxx+|todo)$/i;
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

// Not ours, but fair to find in our .env: yt-dlp reads them.
const FOR_YTDLP_RE = /^(https?_proxy|all_proxy|no_proxy|ssl_cert_(file|dir)|tz)$/i;
// Read by Node.js itself, before any of this runs.
const FOR_NODE_RE = /^(node|uv)_/i;

/** host[:port], the host being a name, an IPv4 address or an IPv6 address in brackets: what browsers accept. */
function isHostAndPort(value) {
    const match = /^(?:\[([0-9a-f:.]+)\]|[^\s:/?#@&[\]]+)(?::(\d{1,5}))?$/i.exec(value);
    if (!match) return false;
    const [, v6, port] = match;
    return (!v6 || net.isIPv6(v6)) && (port === undefined || (Number(port) >= 1 && Number(port) <= 65535));
}
// Browsers refuse the whole list when one address in it is malformed, and then no call connects.
const isStunUrl = (url) => /^stuns?:/i.test(url) && isHostAndPort(url.replace(/^stuns?:/i, ''));
const isTurnUrl = (url) => /^turns?:/i.test(url) && isHostAndPort(url.replace(/^turns?:/i, '').replace(/\?transport=(udp|tcp)$/i, ''));

class ConfigError extends Error {
    constructor(problems) {
        super('Invalid configuration:\n' + problems.map((problem) => '  - ' + problem).join('\n'));
        this.name = 'ConfigError';
        this.problems = problems;
    }
}

// Typed access to one environment. Each getter records the name it read and any problem it found.
function reader(source) {
    const problems = [];
    const names = new Set();
    const raw = (name) => {
        names.add(name);
        const value = source[name];
        return typeof value === 'string' ? value.trim() : '';
    };
    const bad = (name, expected, value) => { problems.push(`${name} must be ${expected} (got "${value}")`); };

    return {
        problems,
        names,
        string: (name, fallback = '') => raw(name) || fallback,
        int(name, fallback, min, max) {
            const value = raw(name);
            if (!value) return fallback;
            if (!/^\d{1,15}$/.test(value) || Number(value) < min || Number(value) > max) { bad(name, `a whole number from ${min} to ${max}`, value); return fallback; }
            return Number(value);
        },
        bool(name, fallback = false) {
            const value = raw(name).toLowerCase();
            if (!value) return fallback;
            if (['true', '1', 'yes', 'on'].includes(value)) return true;
            if (['false', '0', 'no', 'off'].includes(value)) return false;
            bad(name, 'true or false', value);
            return fallback;
        },
        oneOf(name, choices, fallback) {
            const value = raw(name).toLowerCase();
            if (!value) return fallback;
            if (choices.includes(value)) return value;
            bad(name, 'one of ' + choices.join(', '), value);
            return fallback;
        },
        // Comma-separated; `check` returns the normalised item, or null when the item is malformed.
        list(name, expected, check) {
            const items = [];
            for (const item of raw(name).split(',').map((s) => s.trim()).filter(Boolean)) {
                const value = check(item);
                if (value === null) bad(name, 'a comma-separated list of ' + expected, item);
                else items.push(value);
            }
            return items;
        },
    };
}

// "https://Example.com/" → "https://example.com"; anything with a path, query or other scheme is not an origin.
function originOf(value) {
    try {
        const url = new URL(value);
        const bare = (url.protocol === 'http:' || url.protocol === 'https:') && url.pathname === '/' && !url.search && !url.hash && !url.username;
        return bare ? url.origin : null;
    } catch { return null; }
}

function deepFreeze(object) {
    for (const value of Object.values(object)) {
        if (value !== null && typeof value === 'object' && !(value instanceof RegExp)) deepFreeze(value);
    }
    return Object.freeze(object);
}

/**
 * Builds the configuration from an environment such as process.env. `envFileKeys` are the names
 * found in the .env file, so a misspelt one can be pointed out. Throws ConfigError when a value is malformed.
 */
function loadConfig(source, envFileKeys = []) {
    const env = reader(source);
    const { problems } = env;
    const warnings = [];

    const onVercel = Boolean(env.string('VERCEL'));
    const mode = env.oneOf('NODE_ENV', ['development', 'production', 'test'], onVercel ? 'production' : 'development');

    // ── Server ──
    const port = env.int('PORT', 8080, 1, 65535);
    const host = env.string('HOST');
    if (host && !net.isIP(host) && !HOSTNAME_RE.test(host)) problems.push(`HOST must be an IP address or hostname to listen on, such as 127.0.0.1 (got "${host}")`);
    const trustProxy = env.bool('TRUST_PROXY', false) || onVercel;
    const allowedOrigins = env.list('ALLOWED_ORIGINS', 'origins such as https://example.com', originOf);
    const allowedHosts = env.list('ALLOWED_HOSTS', 'host names such as chat.example.com, without https:// or a port', (name) => (HOSTNAME_RE.test(name) ? name.toLowerCase() : null));
    const logFormat = env.oneOf('LOG_FORMAT', ['pretty', 'json'], mode === 'production' ? 'json' : 'pretty');
    const logLevel = env.oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error'], mode === 'test' ? 'error' : 'info');
    const maxConnections = env.int('MAX_CONNECTIONS', 100000, 1, 10000000);
    const maxPerIp = env.int('MAX_PER_IP', 50, 1, 1000000);

    // ── JS AI ──
    let apiKey = env.string('GEMINI_API_KEY');
    if (PLACEHOLDER_RE.test(apiKey)) {
        warnings.push('GEMINI_API_KEY still holds the placeholder from .env.example. JS AI stays off until a real key is set (get one at https://aistudio.google.com).');
        apiKey = '';
    } else if (!apiKey) {
        warnings.push('GEMINI_API_KEY is not set. JS AI stays off until it is; the other apps work without it (see .env.example).');
    } else if (/[^\x21-\x7e]/.test(apiKey)) {
        problems.push('GEMINI_API_KEY contains a space or a character no key has. One that is copied from a web page can bring an invisible character along; type the end of it again');
    }
    const model = env.string('GEMINI_MODEL', 'gemini-3.6-flash').replace(/^models\//, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(model)) problems.push(`GEMINI_MODEL must be a model id such as gemini-3.6-flash (got "${model}")`);
    // How long the model deliberates before it answers. 'default' leaves the choice to the model.
    const thinking = env.oneOf('GEMINI_THINKING_LEVEL', ['minimal', 'low', 'medium', 'high', 'default'], 'low');
    const questionsPerDay = env.int('GEMINI_MAX_PER_DAY', 1000, 1, 10000000);

    // ── JS Tube ──
    const player = env.oneOf('TUBE_PLAYER', ['auto', 'native', 'embed'], 'auto');
    const ytdlpPath = env.string('YTDLP_PATH');
    const cacheDir = env.string('JSOS_CACHE_DIR');

    // ── JS Call ──
    const stunUrls = env.list('STUN_URLS', 'stun: addresses such as stun:stun.l.google.com:19302', (url) => (isStunUrl(url) ? url : null));
    const turnUrls = env.list('TURN_URLS', 'turn: addresses such as turn:turn.example.com:3478?transport=udp', (url) => (isTurnUrl(url) ? url : null));
    const turnUsername = env.string('TURN_USERNAME');
    const turnPassword = env.string('TURN_PASSWORD');
    const turnSecret = env.string('TURN_SECRET');
    const turnPort = env.int('TURN_PORT', 0, 0, 65535);
    const publicHost = env.string('PUBLIC_HOST');
    const publicIp = env.string('PUBLIC_IP');
    const upnp = env.bool('UPNP', false);

    let turnRelayPorts = [49160, 49223];   // 64 relay allocations at once
    const range = env.string('TURN_RELAY_PORTS');
    if (range) {
        const match = /^(\d{1,5})\s*-\s*(\d{1,5})$/.exec(range);
        const low = match ? Number(match[1]) : 0;
        const high = match ? Number(match[2]) : 0;
        if (!match || low < 1024 || high > 65535 || low > high) problems.push(`TURN_RELAY_PORTS must be a range such as 49160-49223, within 1024-65535 (got "${range}")`);
        else turnRelayPorts = [low, high];
    }
    if (turnPort && turnPort === port && !onVercel) problems.push(`TURN_PORT and PORT must differ (both are ${port}): the relay and the website each need a TCP port of their own`);
    if (Boolean(turnUsername) !== Boolean(turnPassword)) problems.push('TURN_USERNAME and TURN_PASSWORD must be set together');
    if (PLACEHOLDER_RE.test(turnSecret)) problems.push('TURN_SECRET still holds a placeholder. Use a long random value, or leave it empty to get a fresh one on every start');
    if (publicHost && !HOSTNAME_RE.test(publicHost) && !net.isIP(publicHost)) problems.push(`PUBLIC_HOST must be a bare hostname or IP address, without http:// or a port (got "${publicHost}")`);
    if (publicIp && !net.isIPv4(publicIp)) problems.push(`PUBLIC_IP must be an IPv4 address such as 203.0.113.5 (got "${publicIp}")`);
    if (turnUrls.length && !(turnUsername && turnPassword) && !turnSecret) {
        warnings.push('TURN_URLS is set without TURN_USERNAME + TURN_PASSWORD or TURN_SECRET. Browsers refuse a relay without credentials, so it is ignored.');
    }
    if (onVercel && (turnPort || upnp)) warnings.push('TURN_PORT and UPNP do nothing on Vercel (functions cannot accept UDP). Use TURN_URLS there.');

    const tooLate = envFileKeys.filter((name) => !env.names.has(name) && FOR_NODE_RE.test(name));
    if (tooLate.length) warnings.push(`.env sets ${tooLate.join(', ')}, which Node.js reads before it reads .env. Set ${tooLate.length === 1 ? 'it' : 'them'} in the environment the server is started from.`);
    const unknown = envFileKeys.filter((name) => !env.names.has(name) && !FOR_YTDLP_RE.test(name) && !FOR_NODE_RE.test(name));
    if (unknown.length) warnings.push(`.env sets ${unknown.join(', ')}, which JS OS does not read. Check the spelling against .env.example.`);

    if (problems.length) throw new ConfigError(problems);

    return deepFreeze({
        port,
        host,                // interface to listen on; empty means all of them
        onVercel,
        // Behind Vercel (or any proxy you control) the client IP arrives in a header.
        trustProxy,
        allowedOrigins,      // besides the one that matches the Host header
        // Host names the server answers to; empty means any. PUBLIC_HOST counts as one of them.
        allowedHosts: allowedHosts.length && publicHost ? [...allowedHosts, publicHost.toLowerCase()] : allowedHosts,
        logFormat,
        logLevel,
        warnings,
        variables: [...env.names].sort(),   // every name read above

        gemini: {
            apiKey,
            model,
            thinkingLevel: thinking === 'default' ? '' : thinking,
            timeoutMs: 120000,       // whole streamed answer
            maxRetries: 2,           // for failures Gemini reports before the answer starts (overload, rate limit)
            maxRetryDelayMs: 8000,   // a longer wait than this is reported instead of slept through
            maxInFlight: 24,         // answers streaming at once, across everyone...
            maxPerVisitor: 6,        // ...and for one address
            // Per answer, what the model thinks included: a dozen pages. 0 leaves it to the model, which may need
            // more than that just to think when it is told to think hard.
            maxOutputTokens: thinking === 'minimal' || thinking === 'low' ? 16384 : 0,
            maxMessages: 60,         // newest messages kept from a conversation
            maxMessageChars: 24000,  // per message
            maxTotalChars: 200000,   // per request
        },

        // JS Tube playback. 'auto' uses the built-in HLS player wherever yt-dlp can run (everywhere but Vercel,
        // whose datacenter addresses YouTube refuses); 'native' forces it; 'embed' keeps the YouTube iframe.
        tube: {
            player,
            ytdlpPath: ytdlpPath && path.resolve(ROOT, ytdlpPath),
            // The downloaded yt-dlp binary and its own cache live here. Vercel only allows writes under /tmp.
            cacheDir: cacheDir ? path.resolve(ROOT, cacheDir) : (onVercel ? path.join(os.tmpdir(), 'jsos-cache') : path.join(ROOT, '.cache')),
            resolveTimeoutMs: 90000,            // one yt-dlp run
            entryTtlMs: 5.5 * 60 * 60 * 1000,   // an open video is served until its YouTube addresses run out (~6 h)
            reuseMs: 2 * 60 * 60 * 1000,        // but a new viewer gets addresses no older than this
            maxEntries: 50,                     // each open video keeps its playlists and segment addresses in memory
            maxInFlightResolves: 3,             // yt-dlp runs at once, across everyone...
            maxResolvesPerVisitor: 2,           // ...and for one address
            maxInFlightSegments: 64,            // the same for pieces of video on their way
            maxSegmentsPerVisitor: 24,
            searchTtlMs: 5 * 60 * 1000,         // identical searches within this window reuse the first answer
            maxCachedSearches: 200,
        },

        // WebRTC connectivity for JS Call. STUN lets a browser learn its public address; TURN relays the audio
        // when a firewall or symmetric NAT blocks the direct path. TURN_PORT starts the built-in relay.
        ice: {
            stunUrls: stunUrls.length ? stunUrls : ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'],
            turnUrls,                                          // an external TURN server (coturn, a hosted one, ...)
            turnUsername,
            turnPassword,
            turnSecret,                                        // shared secret for time-limited credentials
            turnPort,                                          // 0 = built-in TURN server off
            turnRelayPorts,
            publicHost,                                        // hostname or IP people use to reach this machine
            publicIp,                                          // public IPv4 of this machine (auto-detected when empty)
            upnp,                                              // ask the router to forward the ports above
            credentialTtlSec: 12 * 60 * 60,
        },

        limits: {
            maxConnections,
            maxPerIp,
            heartbeatMs: 15000,          // ping cadence; a silent socket is dropped after two misses
            seatHoldMs: 15000,           // a member whose connection broke can return unnoticed for this long
            emptyRoomGraceMs: 3 * 60000, // an empty room outlives the longest automatic reconnect (about two minutes)
            historyCap: 100,             // chat messages remembered per room
            historyBytesCap: 4 * 1024 * 1024, // and at most this much text + image data per room
            // Across all rooms, and never more than a quarter of what Node.js may use: running out ends the process.
            totalHistoryBytesCap: Math.min(256 * 1024 * 1024, Math.floor(v8.getHeapStatistics().heap_size_limit / 4)),
            maxCallPeers: 8,             // full-mesh audio gets heavy past this
            maxFailedJoins: 8,           // wrong room codes on one socket before it is closed
            maxBodyBytes: 1024 * 1024,   // JSON request bodies
            maxWsMessageBytes: 1024 * 1024,
            maxSdpBytes: 64 * 1024,      // a WebRTC offer or answer (audio ones are a few KB)
            maxCandidateBytes: 4 * 1024, // one ICE candidate
            maxMsgChars: 10000,
            maxImageBytes: 800 * 1024,   // image data URLs in chat (the page compresses to <= 700 KB)
            maxSearchQuery: 200,
            maxRooms: 10000,
            rate: {
                api:    { max: 100, refillPerSec: 100 / 60 }, // 100 API requests / minute
                ai:     { max: 12,  refillPerSec: 12 / 60 },  // 12 JS AI questions / minute (each spends the Gemini key)
                aiAll:  { max: questionsPerDay, refillPerSec: questionsPerDay / 86400 },  // and this many a day from everyone together,
                aiDay:  { max: Math.ceil(questionsPerDay / 4), refillPerSec: questionsPerDay / 4 / 86400 },  // a quarter of which is the most for one address
                search: { max: 20,  refillPerSec: 20 / 60 },  // 20 YouTube searches / minute
                ws:     { max: 30,  refillPerSec: 30 },       // 30 chat/control messages / second
                image:  { max: 6,   refillPerSec: 0.5 },      // 6 chat images in a burst, then one every 2 seconds
                pull:   { max: 120, refillPerSec: 4 },        // pictures fetched from a room: a full history at once, then 4 / second
                signal: { max: 300, refillPerSec: 100 },      // WebRTC signalling bursts on join
                offer:  { max: 30,  refillPerSec: 1 },        // of which offers to one person from one address: each costs that browser a new connection
                conn:   { max: 60,  refillPerSec: 30 / 60 },  // new sockets: 60 burst, 30 / minute sustained
                guess:  { max: 60,  refillPerSec: 10 / 60 },  // different room codes that do not exist: 60, then 10 / minute
                miss:   { max: 1,   refillPerSec: 1 / 600 },  // the same one counts once in ten minutes
                tube:   { max: 30,  refillPerSec: 30 / 60 },  // 30 JS Tube videos opened / minute (each runs yt-dlp)
                media:  { max: 600, refillPerSec: 10 },       // playlist and segment fetches while watching
            },
        },

        usernameRe: /^[a-zA-Z0-9_ -]{1,20}$/,
        roomCodeRe: /^[A-HJ-NP-Z2-9]{6}$/,
        roomCodeChars: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
    });
}

module.exports = { loadConfig, ConfigError, ROOT };
