'use strict';

// Shared by the server tests. Each test file runs in its own process (node --test), so a file that needs
// other settings puts them into process.env before requiring this one. Settings of the person running the
// tests are taken out by test/clean-environment.js.

process.env.NODE_ENV = 'test';
process.env.TUBE_PLAYER ??= 'embed';   // the built-in player would download yt-dlp

const { once } = require('node:events');
const WebSocket = require('ws');
const { createApp } = require('../lib/app');

// No test leaves this machine: what would is answered by fakeUpstream() below, or fails.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => (new URL(String(url)).hostname === '127.0.0.1' ? realFetch(url, init)
    : Promise.reject(new TypeError('fetch failed', { cause: new Error('the tests stay on this machine; tried ' + url) })));

/** Starts the app on a free port and stops it when the test (or file) that owns `t` is over. */
async function startApp(t) {
    const app = createApp();
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const { port } = app.server.address();
    t.after(() => app.close());
    return { app, port, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}` };
}

/**
 * A WebSocket client that keeps every message until someone asks for it.
 * next(type) resolves to the next message of that type, skipping (and dropping) others before it.
 */
async function connect(url, options = {}) {
    const ws = new WebSocket(url, { maxPayload: 32 * 1024 * 1024, ...options });
    const queue = [];
    let wake = () => {};
    ws.on('message', (data) => { queue.push(JSON.parse(data.toString())); wake(); });
    const closed = new Promise((resolve) => ws.on('close', (code) => { resolve(code); wake(); }));
    ws.on('error', () => {});
    await Promise.race([once(ws, 'open'), once(ws, 'unexpected-response').then(([, response]) => { throw new Error('refused with ' + response.statusCode); })]);
    return {
        ws,
        closed,
        send: (payload) => ws.send(JSON.stringify(payload)),
        close: (code) => ws.close(code),
        async next(type, timeoutMs = 3000) {
            const deadline = Date.now() + timeoutMs;
            for (;;) {
                while (queue.length) {
                    const msg = queue.shift();
                    if (!type || msg.type === type) return msg;
                }
                const left = deadline - Date.now();
                if (left <= 0) throw new Error(`no "${type || 'any'}" message within ${timeoutMs} ms`);
                await new Promise((resolve) => { const timer = setTimeout(resolve, left); wake = () => { clearTimeout(timer); resolve(undefined); }; });
            }
        },
        /** Everything that has arrived and not been asked for. */
        pending: () => queue.splice(0),
        /** Resolves once everything the server had to say so far is in, by asking it something. */
        async settle() {
            ws.send(JSON.stringify({ type: 'ping' }));
            const seen = [];
            for (;;) {
                const msg = await this.next();
                if (msg.type === 'pong') return seen;
                seen.push(msg);
            }
        },
    };
}

/** Replaces the global fetch for calls that would leave this machine; `answer(url, init)` stands in for them. */
function fakeUpstream(t, base, answer) {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = (url, init) => {
        if (String(url).startsWith(base)) return real(url, init);
        calls.push({ url: String(url), init });
        return Promise.resolve().then(() => answer(String(url), init, calls.length));
    };
    t.after(() => { globalThis.fetch = real; });
    return calls;
}

/** Waits for something to become true, and says what never did. */
async function until(condition, what, timeoutMs = 10000) {
    for (const end = Date.now() + timeoutMs; !condition();) {
        if (Date.now() > end) throw new Error(`waited ${timeoutMs} ms in vain until ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

const jpeg = (chars) => 'data:image/jpeg;base64,' + 'A'.repeat(chars - 23);

module.exports = { startApp, connect, fakeUpstream, until, jpeg };
