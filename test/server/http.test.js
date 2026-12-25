'use strict';

const { startApp } = require('../helpers');
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { SECURITY_HEADERS } = require('../../lib/http');

let app;
before(async (t) => { app = await startApp(t); });
beforeEach(() => app.app.limiter.buckets.clear());

// fetch() hides encodings and forbids some headers, so these requests are made by hand.
function request(path, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(app.base + path, { method, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

test('every kind of answer carries the security headers and a request id', async () => {
    const ids = new Set();
    for (const path of ['/', '/scripts/core.js', '/health', '/api/nope', '/missing', '/%00']) {
        const { headers } = await request(path);
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(headers[name.toLowerCase()], value, `${name} on ${path}`);
        assert.equal(headers['strict-transport-security'], undefined, 'not over plain HTTP');
        ids.add(headers['x-request-id']);
    }
    assert.equal(ids.size, 6);
    assert.ok(![...ids].includes(undefined));
});

test('the page is compressed, and unchanged files cost a 304', async () => {
    const plain = await request('/');
    assert.equal(plain.status, 200);
    assert.match(plain.headers['content-type'], /text\/html/);
    assert.equal(plain.headers['cache-control'], 'no-cache');
    for (const [encoding, decode] of [['br', zlib.brotliDecompressSync], ['gzip', zlib.gunzipSync]]) {
        const packed = await request('/', { headers: { 'accept-encoding': encoding } });
        assert.equal(packed.headers['content-encoding'], encoding);
        assert.equal(packed.headers.vary, 'Accept-Encoding');
        assert.ok(packed.body.length < plain.body.length / 3);
        assert.deepEqual(decode(packed.body), plain.body);
        assert.notEqual(packed.headers.etag, plain.headers.etag);
        const again = await request('/', { headers: { 'accept-encoding': encoding, 'if-none-match': `"other", ${packed.headers.etag}` } });
        assert.equal(again.status, 304);
        assert.equal(again.body.length, 0);
    }
    assert.equal((await request('/', { headers: { 'if-none-match': 'W/' + plain.headers.etag } })).status, 304, 'a proxy may have weakened the tag');
    assert.equal((await request('/', { headers: { 'if-none-match': '"something-else"' } })).status, 200);
    // Vercel dates every file 2018, so a date says nothing about whether the visitor has the current one.
    assert.equal((await request('/', { headers: { 'if-modified-since': new Date().toUTCString() } })).status, 200);
});

test('sounds can be fetched in pieces', async () => {
    const whole = await request('/sounds/startup.mp3');
    assert.equal(whole.headers['accept-ranges'], 'bytes');
    assert.equal(whole.headers['content-encoding'], undefined);
    const piece = await request('/sounds/startup.mp3', { headers: { range: 'bytes=10-19' } });
    assert.equal(piece.status, 206);
    assert.equal(piece.headers['content-range'], `bytes 10-19/${whole.body.length}`);
    assert.deepEqual(piece.body, whole.body.subarray(10, 20));
    assert.equal((await request('/sounds/startup.mp3', { headers: { range: 'bytes=999999999-' } })).status, 416);
    assert.equal((await request('/sounds/startup.mp3', { headers: { range: 'bytes=0-1,4-5' } })).status, 200);
    assert.equal((await request('/sounds/startup.mp3', { headers: { range: 'bytes=0-1', 'if-range': '"old"' } })).status, 200, 'the file changed: start over');
    assert.equal((await request('/sounds/startup.mp3', { headers: { range: 'bytes=0-1', 'if-range': whole.headers.etag } })).status, 206);
});

test('methods: HEAD answers like GET without a body, others are refused', async () => {
    for (const path of ['/', '/health', '/api/ai/status', '/api/tube/player']) {
        const get = await request(path);
        const head = await request(path, { method: 'HEAD' });
        assert.equal(head.status, 200, path);
        assert.equal(head.body.length, 0, path);
        assert.equal(head.headers['content-type'], get.headers['content-type'], path);
    }
    const refused = await request('/', { method: 'DELETE' });
    assert.equal(refused.status, 405);
    assert.equal(refused.headers.allow, 'GET, HEAD');
    assert.equal((await request('/api/ai/status', { method: 'POST' })).status, 405);
    assert.equal((await request('/api/ai/chat')).status, 405);
});

const [major, minor] = process.versions.node.split('.').map(Number);
test('a client that offers HTTP/2 on the side gets an ordinary answer', { skip: (major < 22 || (major === 22 && minor < 21)) && 'needs a newer Node.js' }, async () => {
    const { status } = await request('/health', { headers: { connection: 'Upgrade, HTTP2-Settings', upgrade: 'h2c', 'http2-settings': 'AAMAAABkAAQAAP__' } });
    assert.equal(status, 200);
});

test('nothing outside public/ is served', async () => {
    for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fserver.js', '/.env', '/scripts/../../.env', '/node_modules/ws/package.json']) {
        const { status, body } = await request(path);
        assert.ok([403, 404].includes(status), `${path} → ${status}`);
        assert.ok(body.length < 20);
    }
});

test('the API refuses pages of other sites', async () => {
    const host = app.base.replace('http://', '');
    assert.equal((await request('/api/ai/status', { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request('/api/ai/status', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await request('/api/ai/status', { headers: { origin: 'http://' + host } })).status, 200);
    assert.equal((await request('/api/search?q=x', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await request('/', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 200, 'following a link here is fine');
});

test('questions must be JSON of a sensible size', async () => {
    const post = (body, headers) => request('/api/ai/chat', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    assert.equal((await post('{}', { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post('{nope')).status, 400);
    assert.equal((await post('x'.repeat(1024 * 1024 + 1))).status, 413);
    const missing = await post('{"messages":[{"role":"user","content":"hi"}]}');
    assert.equal(missing.status, 503);
    assert.match(missing.body.toString(), /not configured/);
});

test('/health says enough to see what is on, and nothing secret', async () => {
    const { status, headers, body } = await request('/health');
    assert.equal(status, 200);
    assert.equal(headers['cache-control'], 'no-store');
    const health = JSON.parse(body.toString());
    assert.equal(health.status, 'ok');
    assert.equal(health.gemini, 'missing-key');
    assert.equal(health.ice.turn, 'off');
});

test('a refused or broken connection does not stay open', async () => {
    const cases = {
        'an unknown socket path': 'GET /ws/nope HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        'a foreign origin': 'GET /ws/chat HTTP/1.1\r\nHost: x\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        'garbage': 'hello\r\n\r\n',
    };
    for (const [what, bytes] of Object.entries(cases)) {
        const socket = net.connect({ port: app.port, host: '127.0.0.1', allowHalfOpen: true });
        await once(socket, 'connect');
        socket.write(bytes);
        let answer = '';
        socket.on('data', (chunk) => { answer += chunk; });
        await once(socket, 'end');
        assert.match(answer, /^HTTP\/1\.1 4\d\d /, what);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const open = await new Promise((resolve) => app.app.server.getConnections((_, count) => resolve(count)));
        assert.equal(open, 0, `${what}: the server let go although this side did not`);
        socket.destroy();
    }
});

test('the rate limit answers 429 and says when to come back', async () => {
    let limited = null;
    for (let i = 0; i < 120 && !limited; i++) {
        const answer = await request('/api/tube/player');
        if (answer.status === 429) limited = answer;
    }
    assert.ok(limited);
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    assert.equal((await request('/')).status, 200, 'the page itself is not limited');
});

test('the service worker can ask for the version of every file', async () => {
    const before = await (await fetch(app.base + '/api/files')).json();
    assert.ok(before['/index.html'] && before['/scripts/apps/chat.js'] && before['/sounds/startup.mp3']);
    assert.ok(Object.keys(before).every((file) => !file.includes('/.')));
    const answer = await fetch(app.base + '/scripts/core.js');
    const version = crypto.createHash('sha256').update(Buffer.from(await answer.arrayBuffer())).digest('hex').slice(0, 32);
    assert.equal(before['/scripts/core.js'], version);
    assert.ok(answer.headers.get('etag').includes(version));
    // The page's own version also changes with the policy it is sent with.
    assert.ok(!(await fetch(app.base + '/')).headers.get('etag').includes(before['/index.html']));
});
