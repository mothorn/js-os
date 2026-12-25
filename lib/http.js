'use strict';

// ─── Small HTTP helpers shared by the API, static and upgrade handlers ───

const net = require('net');
const config = require('./config');
const { log } = require('./log');

const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob: https://i.ytimg.com",
    "media-src 'self' blob:",
    "connect-src 'self' ws: wss:",
    "frame-src https://www.youtube.com",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
].join('; ');

// vercel.json repeats these for the files Vercel's CDN serves without asking this server; a test keeps the two in step.
const SECURITY_HEADERS = Object.freeze({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
});

function applySecurityHeaders(req, res) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    // Only a TLS-terminating proxy we trust can tell us the page was reached over HTTPS. Vercel adds its own.
    if (config.trustProxy && !config.onVercel && req.headers['x-forwarded-proto'] === 'https') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
}

// One key per client for rate limits and connection counts. IPv4-mapped addresses lose
// their prefix and IPv6 clients are grouped by /56, what a home line is usually given (RIPE-690).
function normalizeIp(raw) {
    // Some proxies write "203.0.113.9:51234" or "[2001:db8::1]:443".
    let ip = String(raw || '').trim().toLowerCase().replace(/^\[([^\]]*)\](:\d+)?$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
    ip = ip.replace(/%.*$/, '');   // the interface name of a link-local address
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (mapped) ip = [mapped[1], mapped[2]].map((part) => parseInt(part, 16)).map((n) => (n >> 8) + '.' + (n & 255)).join('.');
    else if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    const family = net.isIP(ip);
    if (family === 4) return ip;
    if (family !== 6) return 'unknown';
    // "::" stands for as many zero groups as are missing; write them out before taking the first four.
    const [head, tail] = ip.split('::');
    const groups = head ? head.split(':') : [];
    if (tail !== undefined) {
        const rest = tail ? tail.split(':') : [];
        const known = groups.length + rest.length + (ip.includes('.') ? 1 : 0);
        groups.push(...Array(8 - known).fill('0'), ...rest);
    }
    const [a, b, c, d] = groups.slice(0, 4).map((group) => parseInt(group, 16));
    return [a, b, c, d & 0xff00].map((group) => group.toString(16)).join(':') + '::/56';
}

let toldAboutProxy = false;
function getClientIp(req) {
    if (config.trustProxy) {
        if (config.onVercel) {
            const real = req.headers['x-real-ip'];
            if (typeof real === 'string' && real.trim()) return normalizeIp(real);
        }
        const forwarded = req.headers['x-forwarded-for'];
        if (typeof forwarded === 'string' && forwarded.trim()) {
            // The last entry was appended by the proxy in front of us; earlier ones are client-supplied.
            const hops = forwarded.split(',').map(s => s.trim()).filter(Boolean);
            if (hops.length) return normalizeIp(hops[hops.length - 1]);
        }
    } else if (req.headers['x-forwarded-for'] && !toldAboutProxy) {
        toldAboutProxy = true;
        log.warn('HTTP', 'Requests arrive through a proxy, but TRUST_PROXY is off: every visitor behind it shares one rate limit. Set TRUST_PROXY=true if the proxy is yours.');
    }
    return normalizeIp(req.socket.remoteAddress);
}

/** The name in a Host header, without port or brackets; null when there is none to speak of. */
function hostnameOf(hostHeader) {
    if (typeof hostHeader !== 'string' || !hostHeader) return null;
    try { return new URL('http://' + hostHeader).hostname.replace(/^\[|\]$/g, '') || null; } catch { return null; }
}

// A page on another site can point a name of its own at this machine and then pass for same-origin
// (DNS rebinding). With ALLOWED_HOSTS set, the server answers only to the names listed there, to
// localhost and to plain addresses, none of which such a page can use.
function isKnownHost(req) {
    if (!config.allowedHosts.length) return true;
    const name = hostnameOf(req.headers.host);
    return name !== null && (name === 'localhost' || net.isIP(name) !== 0 || config.allowedHosts.includes(name));
}

// Browsers send Origin on cross-site requests and WebSocket handshakes; only our own pages may use them.
function isAllowedOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;   // non-browser client or same-origin GET
    const host = req.headers.host;
    if (host && (origin === 'https://' + host || origin === 'http://' + host)) return true;
    return config.allowedOrigins.includes(origin);
}

// The API spends the operator's Gemini quota and bandwidth, so it only answers our own pages. Browsers
// send Origin on cross-origin requests that can carry a body, and label requests with Sec-Fetch-Site.
function isFromOurPages(req) {
    if (req.headers.origin) return isAllowedOrigin(req);
    return req.headers['sec-fetch-site'] !== 'cross-site';
}

// That label is only sent to HTTPS and localhost. At home, on http://192.168.x.x, a plain GET looks the same
// whichever site caused it. So requests that cost something also carry a header of ours (see fetchJson in
// public/scripts/clients.js), which another site cannot add without asking first.
function requireOurPage(req) {
    const { origin, 'sec-fetch-site': site, 'x-jsos': ours } = req.headers;
    if (!origin && !site && !ours) throw new HttpError(403, 'this page is out of date. Reload it and try again');   // or not ours, and then cannot read this
}

function sendJson(res, status, body, extraHeaders) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(data),
        ...extraHeaders,
    });
    res.end(data);
}

class HttpError extends Error {
    constructor(status, message, headers) { super(message); this.status = status; this.headers = headers || null; }
}

// Collects a JSON body with a hard size cap. Throws HttpError(413|400).
function readJsonBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let tooLarge = false;
        req.on('data', (chunk) => {
            if (tooLarge) return;            // keep draining so the 413 can still be written
            size += chunk.length;
            if (size > maxBytes) {
                tooLarge = true;
                chunks.length = 0;
                reject(new HttpError(413, 'Request body too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooLarge) return;
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); }
            catch { reject(new HttpError(400, 'Invalid JSON')); }
        });
        req.on('error', () => reject(new HttpError(400, 'Request aborted')));
    });
}

module.exports = { SECURITY_HEADERS, applySecurityHeaders, getClientIp, normalizeIp, hostnameOf, isKnownHost, isAllowedOrigin, isFromOurPages, requireOurPage, sendJson, readJsonBody, HttpError };
