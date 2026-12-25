'use strict';

// server.js as it is really started: a process of its own.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const WebSocket = require('ws');
const { until } = require('../helpers');
const freePort = require('../free-port');

const ROOT = path.join(__dirname, '..', '..');

// Undone in reverse order: Windows does not remove the folder of a program that is still running.
const undo = [];
afterEach(async () => { for (const step of undo.splice(0).reverse()) await step(); });

/** What someone has after cloning the repository. */
function freshCopy({ installed = true } = {}) {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'js os copy '));   // a space in the path, as on many a desktop
    undo.push(() => fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5 }));
    for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(ROOT, item), path.join(copy, item), { recursive: true });
    if (installed) fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
    return copy;
}

/**
 * Starts `node server.js` from `cwd` with only these variables on top of what a process needs. Not in this folder:
 * whoever runs the tests may have a .env here.
 */
function start(env, { root = freshCopy(), cwd = root } = {}) {
    const child = spawn(process.execPath, [path.join(root, 'server.js')], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot, HOST: '127.0.0.1', TUBE_PLAYER: 'embed', ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
    const exited = once(child, 'close').then(([code]) => ({ code, output }));
    undo.push(() => { child.kill('SIGKILL'); return exited; });
    return {
        child, exited, output: () => output,
        async ready() {
            await until(() => output.includes('Ready on') || child.exitCode !== null, 'the server is ready');
            assert.equal(child.exitCode, null, 'exited early:\n' + output);
        },
    };
}

test('malformed settings stop the start and are all explained', async () => {
    const { code, output } = await start({ PORT: 'eighty', TUBE_PLAYER: 'vhs', NODE_ENV: 'test' }).exited;
    assert.equal(code, 1);
    assert.match(output, /cannot start because of its configuration/);
    assert.match(output, /PORT must be a whole number from 1 to 65535 \(got "eighty"\)/);
    assert.match(output, /TUBE_PLAYER must be one of auto, native, embed/);
    assert.doesNotMatch(output, /at Object|node:internal/, 'no stack trace');
});

test('a port in use is an explained failure, not a crash', async () => {
    const port = await freePort();
    const holder = net.createServer().listen(port, '127.0.0.1');
    await once(holder, 'listening');
    undo.push(() => holder.close());
    const { code, output } = await start({ PORT: String(port) }).exited;
    assert.equal(code, 1);
    assert.match(output, new RegExp(`port ${port} is already in use`));
});

test('in production the log is JSON, one object per line', async () => {
    const server = start({ PORT: String(await freePort()), NODE_ENV: 'production' });
    await server.ready();
    const lines = server.output().trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(lines.every((line) => line.time && line.level && line.category && line.msg));
    assert.ok(lines.some((line) => line.level === 'warn' && /GEMINI_API_KEY is not set/.test(line.msg)));
});

test('it runs from a fresh copy, from any directory, with settings from .env', async () => {
    const copy = freshCopy();
    const port = await freePort();
    fs.writeFileSync(path.join(copy, '.env'), `\ufeffPORT=${port}   # as Windows Notepad saves it\r\nGEMINI_API_KEY="not-a-real-key"\r\nGEMNI_MODEL=oops\r\nGEMINI_MODEL=from-the-file\r\n`);
    const server = start({ GEMINI_MODEL: 'from-the-environment' }, { root: copy, cwd: os.tmpdir() });
    await server.ready();
    assert.match(server.output(), /\.env sets GEMNI_MODEL, which JS OS does not read/);
    assert.ok(!server.output().includes('not-a-real-key'));
    const get = (address) => fetch(`http://127.0.0.1:${port}${address}`);
    assert.equal((await get('/')).status, 200);
    assert.deepEqual(await (await get('/api/ai/status')).json(), { status: 'ok', model: 'from-the-environment' }, 'the real environment wins');

    // Files can be added, changed and removed while it runs, and go by their exact names on every system.
    const file = path.join(copy, 'public', 'news.txt');
    assert.equal((await get('/news.txt')).status, 404);
    fs.writeFileSync(file, 'one');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(await (await get('/news.txt')).text(), 'one');
    assert.equal((await get('/News.TXT')).status, 404);
    fs.writeFileSync(file, 'second');
    assert.equal(await (await get('/news.txt')).text(), 'second');
    fs.rmSync(file);
    assert.equal((await get('/news.txt')).status, 404);
});

test('settings written by Windows PowerShell are understood; ones that cannot be read are not passed over', async () => {
    const copy = freshCopy();
    fs.writeFileSync(path.join(copy, '.env'), Buffer.from('\ufeffPORT=eighty\r\n', 'utf16le'));
    assert.match((await start({}, { root: copy }).exited).output, /PORT must be a whole number/);
    fs.rmSync(path.join(copy, '.env'));
    fs.mkdirSync(path.join(copy, '.env'));
    const { code, output } = await start({}, { root: copy }).exited;
    assert.equal(code, 1);
    assert.match(output, /\.env is there but could not be read \(EISDIR\)/);
});

test('started too early or on an old Node.js, it says what to do', async () => {
    const { code, output } = await start({}, { root: freshCopy({ installed: false }) }).exited;
    assert.equal(code, 1);
    assert.match(output, /Run "npm ci" in this folder/);
    assert.doesNotMatch(output, /at Module/);

    const copy = freshCopy();
    const file = path.join(copy, 'package.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"node": ">=[^"]*"/, '"node": ">=99.1.0"'));
    const server = start({ PORT: String(await freePort()) }, { root: copy });
    await server.ready();
    assert.match(server.output(), /is older than 99\.1\.0/);
});

test('a signal ends it cleanly: sockets are told, requests on their way are finished', { skip: process.platform === 'win32' && 'Windows has no signals to send' }, async () => {
    const port = await freePort();
    const server = start({ PORT: String(port), NODE_ENV: 'production' });
    await server.ready();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/chat`);
    await once(ws, 'open');
    const spare = net.connect(port, '127.0.0.1');   // browsers keep one ready that has not asked for anything yet
    await once(spare, 'connect');
    const slow = net.connect(port, '127.0.0.1');
    await once(slow, 'connect');
    slow.write('POST /api/ai/chat HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n{"messages"');
    let answer = '';
    slow.on('data', (data) => { answer += data; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    server.child.kill('SIGTERM');
    const [code] = await once(ws, 'close');
    assert.equal(code, 1001);
    slow.write(':5}\n');
    const answered = Date.now();
    await once(slow, 'end');
    assert.match(answer, /^HTTP\/1\.1 503/, 'the late request still got its answer');
    const result = await server.exited;
    assert.equal(result.code, 0);
    assert.match(result.output, /Shutdown complete/);
    assert.ok(Date.now() - answered < 2000, 'and nothing was waited for after that');
});

test('a second signal does not wait', { skip: process.platform === 'win32' && 'Windows has no signals to send' }, async () => {
    const port = await freePort();
    const server = start({ PORT: String(port) });
    await server.ready();
    const stuck = net.connect(port, '127.0.0.1');
    await once(stuck, 'connect');
    stuck.on('error', () => {});
    stuck.write('POST /api/ai/chat HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 9\r\n\r\n{');   // never finished
    await new Promise((resolve) => setTimeout(resolve, 100));
    server.child.kill('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const began = Date.now();
    server.child.kill('SIGINT');
    assert.equal((await server.exited).code, 1);
    assert.ok(Date.now() - began < 1000);
});
