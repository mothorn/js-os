'use strict';

// ─── JSON API ───
//   GET  /health          server stats
//   GET  /api/files       version of every file under public/, for the service worker
//   GET  /api/search?q=   JS Tube search
//   GET  /api/ai/status   is JS AI configured, and with which model
//   POST /api/ai/chat     streaming Gemini answer (Server-Sent Events)
//   GET  /api/tube/*      built-in video player (see tube.js)

const config = require('./config');
const { log } = require('./log');
const { sendJson, readJsonBody, getClientIp, requireOurPage, HttpError } = require('./http');
const gemini = require('./gemini');
const { searchVideos } = require('./youtube');
const tube = require('./tube');
const ice = require('./ice');
const { fileVersions } = require('./static');
const pkg = require('../package.json');

const routes = {
    '/health': {
        GET(req, res, url, ctx) {
            const memory = process.memoryUsage();
            sendJson(res, 200, {
                status: 'ok',
                version: pkg.version,
                uptime: Math.floor(process.uptime()),
                instance: ctx.instanceId,
                ...ctx.stats(),
                memory: { rss: Math.round(memory.rss / 1048576) + 'MB', heap: Math.round(memory.heapUsed / 1048576) + 'MB' },
                gemini: gemini.status().status,
                tube: tube.status(),
                ice: ice.describe(),
            });
        },
    },

    '/api/files': {
        async GET(req, res) { sendJson(res, 200, await fileVersions()); },
    },

    '/api/search': {
        async GET(req, res, url, ctx) {
            requireOurPage(req);
            const query = (url.searchParams.get('q') || '').trim();
            if (!query) throw new HttpError(400, 'Missing q parameter');
            if (query.length > config.limits.maxSearchQuery) throw new HttpError(400, 'Query too long');
            const ip = getClientIp(req);
            if (!ctx.limiter.consume(ip, 'search')) {
                throw new HttpError(429, 'Too many searches. Try again in a minute.', { 'Retry-After': String(ctx.limiter.retryAfterSec(ip, 'search')) });
            }
            let results;
            try { results = await searchVideos(query, ip); }
            catch (err) {
                log.warn('JSTUBE', 'Search error: ' + err.message + (err.cause ? ` (${err.cause.cause?.code || err.cause.message})` : ''));
                throw new HttpError(502, 'YouTube search failed: ' + err.message);
            }
            log.debug('JSTUBE', `Search returned ${results.length} results`);
            sendJson(res, 200, results);
        },
    },

    '/api/ai/status': {
        GET(req, res) { sendJson(res, 200, gemini.status()); },
    },

    '/api/ai/chat': {
        async POST(req, res, url, ctx) {
            // Only our own pages may spend the Gemini key. app.js already refused foreign origins; a JSON
            // content type also forces browsers to preflight, so a plain cross-site form can never post here.
            const contentType = String(req.headers['content-type'] || '');
            if (!contentType.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Content-Type must be application/json');
            const ip = getClientIp(req);
            if (!ctx.limiter.consume(ip, 'ai')) {
                throw new HttpError(429, 'Too many questions at once. Try again in a moment.', { 'Retry-After': String(ctx.limiter.retryAfterSec(ip, 'ai')) });
            }
            const body = await readJsonBody(req, config.limits.maxBodyBytes);
            await gemini.streamChat(body && body.messages, req, res, ctx.limiter);
        },
    },
};

/** Handles API routes. Returns false when the URL is not an API route. */
async function handleApi(req, res, url, ctx) {
    const route = routes[url.pathname];
    const isTube = url.pathname.startsWith('/api/tube/');
    if (!route && !isTube) {
        if (!url.pathname.startsWith('/api/')) return false;
        sendJson(res, 404, { error: 'Not found' });
        return true;
    }
    try {
        if (isTube) {
            if (!await tube.handleTube(req, res, url, ctx)) sendJson(res, 404, { error: 'Not found' });
            return true;
        }
        const handler = route[req.method === 'HEAD' ? 'GET' : req.method];   // Node leaves the body out of a HEAD answer
        if (!handler) {
            res.setHeader('Allow', Object.keys(route).join(', '));
            throw new HttpError(405, 'Method not allowed');
        }
        await handler(req, res, url, ctx);
    } catch (err) {
        if (!(err instanceof HttpError)) throw err;   // unexpected: app.js logs it and answers with a reference
        if (res.headersSent) res.destroy();
        else sendJson(res, err.status, { error: err.message }, err.headers || undefined);
    }
    return true;
}

module.exports = { handleApi };
