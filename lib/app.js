'use strict';

// ─── The JS OS application: static files, JSON API and WebSockets on one http.Server ───
// createApp() wires everything up without listening and without touching the process (signals,
// exit), so server.js can run one and the tests can start their own on a free port.

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const config = require('./config');
const { log } = require('./log');
const { RateLimiter, ConnectionTracker } = require('./limits');
const { applySecurityHeaders, getClientIp, isKnownHost, isAllowedOrigin, isFromOurPages, sendJson } = require('./http');
const { serveStatic } = require('./static');
const { handleApi } = require('./api');
const { attachChat } = require('./chat');
const { attachCall } = require('./call');

const CLOSE_GRACE_MS = 5000;   // in-flight answers and video segments get this long to finish on shutdown
const SLOWEST_LINK_BYTES_PER_MS = 4;   // 32 kbit/s: the slowest connection a heartbeat still waits for
const MAX_EXTRA_WAIT_MS = 5 * 60 * 1000;

// Answers on a raw socket and closes it. Ending our side alone would leave the connection open for as
// long as the other side cares to hold it.
function refuse(socket, status, reason) {
    if (socket.writable) socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroySoon();
}

function createApp() {
    const instanceId = crypto.randomBytes(4).toString('hex');
    const heartbeatMs = config.limits.heartbeatMs;
    const limiter = new RateLimiter();
    const tracker = new ConnectionTracker();

    const socketOptions = { noServer: true, maxPayload: config.limits.maxWsMessageBytes };
    const chatSockets = new WebSocketServer(socketOptions);
    const callSockets = new WebSocketServer(socketOptions);
    const socketRoutes = { '/ws/chat': chatSockets, '/ws/call': callSockets };

    const ctx = { instanceId, limiter };
    const chat = attachChat(chatSockets, ctx);
    const call = attachCall(callSockets, ctx);
    ctx.stats = () => ({ connections: tracker.total, chatRooms: chat.rooms.size, callRooms: call.rooms.size });

    // ─── HTTP ───
    const unused = new Set();   // connections that have not carried a request yet; browsers like to have a spare one
    const options = {
        // A request gets a minute to arrive in full (a 1 MB body on a weak uplink), and an idle connection
        // is kept for 30 s so a video's next segment or a retry does not pay for a new handshake.
        headersTimeout: 30000,
        requestTimeout: 60000,
        keepAliveTimeout: 30000,
        // Clients that offer HTTP/2 on the side (curl --http2) are content with an ordinary answer. Older
        // versions of Node.js do not know this option; such requests then get a 404.
        shouldUpgradeCallback: (req) => String(req.headers.upgrade).toLowerCase() === 'websocket',
    };
    const server = http.createServer(options, async (req, res) => {
        unused.delete(req.socket);
        // The id ties a "something went wrong" on someone's screen to one line in the log.
        const requestId = crypto.randomBytes(6).toString('base64url');
        res.setHeader('X-Request-Id', requestId);
        applySecurityHeaders(req, res);

        if (!isKnownHost(req)) return sendJson(res, 421, { error: 'This server does not go by that name. Its owner can add it to ALLOWED_HOSTS.' });

        let url;
        try { url = new URL(req.url || '/', 'http://localhost'); }
        catch { return sendJson(res, 400, { error: 'Bad request' }); }

        // Only the API draws from the per-IP budget; the page and its assets are cheap and cached.
        // Video playback fetches many small pieces, so it has its own, larger budget.
        if (url.pathname.startsWith('/api/')) {
            if (!isFromOurPages(req)) return sendJson(res, 403, { error: 'This API only answers JS OS pages' });
            const ip = getClientIp(req);
            const bucket = url.pathname.startsWith('/api/tube/hls/') ? 'media' : 'api';
            if (!limiter.consume(ip, bucket)) {
                return sendJson(res, 429, { error: 'Rate limit exceeded. Try again later.' }, { 'Retry-After': String(limiter.retryAfterSec(ip, bucket)) });
            }
        }

        try {
            if (await handleApi(req, res, url, ctx)) return;
            await serveStatic(req, res, url.pathname);
        } catch (err) {
            log.error('HTTP', `${req.method} ${url.pathname} failed (ref ${requestId}): ${err.stack || err.message}`);
            if (!res.headersSent) sendJson(res, 500, { error: `Internal server error (ref ${requestId})` });
            else res.destroy();   // a half-sent answer must not look complete
        }
    });

    server.on('connection', (socket) => {
        unused.add(socket);
        socket.once('close', () => unused.delete(socket));
    });

    server.on('clientError', (/** @type {NodeJS.ErrnoException} */ err, socket) => {
        if (err.code === 'ECONNRESET') socket.destroy();
        else if (err.code === 'ERR_HTTP_REQUEST_TIMEOUT') refuse(socket, 408, 'Request Timeout');
        else if (err.code === 'HPE_HEADER_OVERFLOW') refuse(socket, 431, 'Request Header Fields Too Large');
        else refuse(socket, 400, 'Bad Request');
    });

    // ─── WebSocket upgrades ───
    server.on('upgrade', (req, socket, head) => {
        unused.delete(socket);
        socket.on('error', () => {});   // a raw upgrade socket has no error listener until ws adopts it
        const ip = getClientIp(req);
        let pathname = '/';
        try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch { /* keep '/' */ }

        const sockets = socketRoutes[pathname];
        if (!sockets) { log.debug('WS', `Upgrade on unknown path ${pathname} rejected`); return refuse(socket, 404, 'Not Found'); }
        const reject = (status, reason, why) => { log.sparing(`ws ${status} ${ip}`, 'warn', 'WS', `Connection from ${ip} refused: ${why}`); refuse(socket, status, reason); };
        if (!limiter.consume(ip, 'conn')) return reject(429, 'Too Many Requests', 'too many new ones');
        if (!isKnownHost(req) || !isAllowedOrigin(req)) return reject(403, 'Forbidden', `it comes from ${String(req.headers.origin).slice(0, 100)}`);
        const check = tracker.canConnect(ip);
        if (!check.ok) return reject(503, 'Service Unavailable', check.reason);

        sockets.handleUpgrade(req, socket, head, (ws) => {
            ws.clientIp = ip;
            ws.givenUp = false;
            ws.link = { socket: req.socket, pingAt: 0, aheadOfPing: 0, writtenAtPing: 0, delivered: req.socket.bytesWritten, readAtCheck: 0 };
            ws.on('pong', () => {
                ws.link.pingAt = 0;
                ws.link.delivered = ws.link.writtenAtPing;   // everything sent before that ping has arrived
            });
            tracker.add(ip);
            ws.on('close', () => tracker.remove(ip));
            sockets.emit('connection', ws, req);
        });
    });

    // ─── Heartbeat: ping regularly and drop sockets that stopped answering ───
    // On a slow link, "no pong yet" does not mean "gone". A pong can only come back once everything queued
    // ahead of the ping has been delivered, and it waits behind whatever the client is still uploading.
    // So bytes still arriving count as life, and a ping is given longer the more was sent ahead of it.
    function checkSocket(ws, now) {
        const link = ws.link;
        if (ws.readyState !== 1) return;
        if (link.pingAt) {
            const read = link.socket.bytesRead;
            if (read !== link.readAtCheck) { link.readAtCheck = read; link.pingAt = now; return; }   // still uploading
            const allowance = heartbeatMs + Math.min(link.aheadOfPing / SLOWEST_LINK_BYTES_PER_MS, MAX_EXTRA_WAIT_MS);
            if (now - link.pingAt < allowance) return;
            log.debug('WS', 'Terminating unresponsive connection');
            ws.givenUp = true;   // so its seat is not held any longer (rooms.js)
            ws.terminate();
            return;
        }
        link.pingAt = now;
        link.writtenAtPing = link.socket.bytesWritten;
        link.aheadOfPing = link.writtenAtPing - link.delivered;
        link.readAtCheck = link.socket.bytesRead;
        ws.ping();
    }
    const heartbeat = setInterval(() => {
        const now = Date.now();
        for (const sockets of [chatSockets, callSockets]) for (const ws of sockets.clients) checkSocket(ws, now);
    }, heartbeatMs);
    heartbeat.unref();

    /**
     * Stops accepting work, tells every socket the server is going away and resolves once connections are gone.
     * @returns {Promise<void>}
     */
    function close() {
        clearInterval(heartbeat);
        limiter.destroy();
        for (const sockets of [chatSockets, callSockets]) {
            for (const ws of sockets.clients) ws.close(1001, 'Server shutting down');
        }
        return new Promise((resolve) => {
            const force = setTimeout(() => {
                for (const sockets of [chatSockets, callSockets]) for (const ws of sockets.clients) ws.terminate();
                server.closeAllConnections();
            }, CLOSE_GRACE_MS);
            // Browsers keep their connections open for the next request; there will not be one.
            const sweep = setInterval(() => {
                server.closeIdleConnections();
                for (const socket of unused) socket.destroy();
            }, 100);
            server.close(() => { clearTimeout(force); clearInterval(sweep); resolve(); });
        });
    }

    return { server, instanceId, chat, call, limiter, tracker, close };
}

module.exports = { createApp };
