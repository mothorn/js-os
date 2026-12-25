'use strict';

const { spawn } = require('node:child_process');
const dgram = require('node:dgram');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { before, after } = require('node:test');
const { chromium } = require('playwright');
const { noSettings } = require('../clean-environment');
const freePort = require('../free-port');

const ROOT = path.join(__dirname, '..', '..');
const stunUrl = () => 'stun:127.0.0.1:' + stun.address().port;

// Stands in for the STUN server: it hears the browsers out and says nothing. A port where nobody listens
// would not do, because the refusal makes Chromium give up the socket that asked, and with it the call.
const stun = dgram.createSocket('udp4');
stun.unref();
const stunReady = new Promise((resolve) => stun.bind(0, '127.0.0.1', resolve));

/** `node server.js` in production mode, with the outside world replaced. Resolves once it serves. */
async function startServer({ port, ...env } = {}, root = ROOT) {
    port = port || await freePort();
    await stunReady;
    const child = spawn(process.execPath, ['--require', path.join(__dirname, 'fake-upstreams.js'), path.join(root, 'server.js')], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot, ...noSettings, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), GEMINI_API_KEY: 'not-a-real-key', TUBE_PLAYER: 'embed', STUN_URLS: stunUrl(), ...env },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
    while (!output.includes('Ready on')) {
        if (child.exitCode !== null) throw new Error('the server exited early:\n' + output);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { port, url: `http://127.0.0.1:${port}/`, async stop() { if (child.exitCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); } } };
}

/**
 * A network between a browser and the server that can be broken on purpose. cut(): every connection is torn
 * down and new ones are refused; stall(): connections stay open but nothing gets through, as when a phone
 * walks out of range; mend(): new connections work again. Stalled ones stay dead, as they do in life.
 */
async function startLink(targetPort) {
    const pairs = new Set();
    let mode = 'up';
    const server = net.createServer((client) => {
        if (mode === 'cut') { client.destroy(); return; }
        const target = net.connect(targetPort, '127.0.0.1');
        const pair = { client, target, dead: mode === 'stall' };
        pairs.add(pair);
        const pass = (from, to) => from.on('data', (data) => { if (!pair.dead) to.write(data); });
        pass(client, target);
        pass(target, client);
        for (const [one, other] of [[client, target], [target, client]]) {
            one.on('error', () => {});
            one.on('close', () => { if (!pair.dead) other.destroy(); pairs.delete(pair); });
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const drop = () => { for (const { client, target } of pairs) { client.destroy(); target.destroy(); } };
    return {
        url: `http://127.0.0.1:${server.address().port}/`,
        cut() { mode = 'cut'; drop(); },
        blink() { drop(); },   // every connection breaks, new ones work at once
        stall() { mode = 'stall'; for (const pair of pairs) pair.dead = true; },
        mend() { mode = 'up'; },
        stop() { drop(); server.close(); },
    };
}

/** One server and one browser for a test file; everything is stopped when the file is done. */
function setup(env) {
    const context = { server: null, browser: null };
    const cleanup = [];
    before(async () => {
        context.server = await startServer(env);
        context.browser = await chromium.launch({
            args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
        });
    });
    after(async () => {
        for (const stop of cleanup.reverse()) await stop();
        await context.browser?.close();
        await context.server?.stop();
    });
    return {
        context,
        async link() { const link = await startLink(context.server.port); cleanup.push(() => link.stop()); return link; },
        /** A new visitor with the page open. `problems` collects script errors and policy violations. */
        async visit(t, { url = context.server.url, enter = true, ...options } = {}) {
            // What someone in a call has agreed to: the microphone, and connections to addresses on the local network.
            const visitor = await context.browser.newContext({ serviceWorkers: 'block', permissions: ['microphone', 'local-network-access'], ...options });
            t.after(() => visitor.close());
            // Thumbnails and embedded players come from elsewhere; the tests stay on this machine. (Not together
            // with a service worker: intercepted requests go past it.)
            if (options.serviceWorkers !== 'allow') await visitor.route((address) => !['127.0.0.1', 'localhost'].includes(address.hostname), (route) => route.fulfill({ contentType: 'text/html', body: '' }));
            const page = await visitor.newPage();
            page.setDefaultTimeout(8000);
            const problems = [];
            page.on('pageerror', (err) => problems.push('script error: ' + err.message));
            page.on('console', (message) => { if (/Content Security Policy|Refused to/.test(message.text())) problems.push(message.text()); });
            await page.goto(url);
            if (enter) { await page.click('#splash'); await page.waitForSelector('#explorer-window:not([hidden])'); }
            return { page, visitor, problems };
        },
    };
}

/** Waits until `check`, run in the page, gives something truthy. Unlike with waitForFunction it may be asynchronous. */
async function eventually(page, check, arg, timeoutMs = 8000) {
    for (const end = Date.now() + timeoutMs; ;) {
        const result = await page.evaluate(check, arg);
        if (result) return result;
        if (Date.now() > end) throw new Error(`still not so after ${timeoutMs} ms: ${check}`);
        await page.waitForTimeout(50);
    }
}

/** Opens an app from the desktop. */
async function open(page, app) {
    await page.click({ chat: '#app-icon', ai: '#ai-icon', tube: '#jstube-icon', call: '#call-icon' }[app]);
    await page.waitForSelector({ chat: '#chat-window', ai: '#ai-window', tube: '#jstube-window', call: '#call-window' }[app] + ':not([hidden])');
}

module.exports = { ROOT, stunUrl, startServer, setup, open, eventually };
