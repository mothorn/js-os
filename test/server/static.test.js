'use strict';

// What an owner may put into public/ beside the page itself. The tests use a copy, so that nothing they add
// can end up in the real one.

process.env.NODE_ENV = 'test';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');
const { once } = require('node:events');

const ROOT = path.join(__dirname, '..', '..');
const SHELL = ['/index.html', '/scripts/core.js', '/css/style.css', '/sounds/startup.mp3'];
let copy;
let folder;
let base;
let files;
const server = http.createServer((req, res) => {
    files.serveStatic(req, res, new URL(req.url || '/', 'http://x').pathname).catch((err) => { res.writeHead(500); res.end(String(err)); });   // as in lib/app.js
});

before(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
    copy = fs.mkdtempSync(path.join(os.tmpdir(), 'jsos-static-'));
    for (const item of ['lib', 'public', 'package.json']) fs.cpSync(path.join(ROOT, item), path.join(copy, item), { recursive: true });
    folder = path.join(copy, 'public');
    files = require(path.join(copy, 'lib', 'static.js'));
});
const cleanUp = (t) => { const done = copy; t.after(() => fs.rmSync(done, { recursive: true, force: true, maxRetries: 5 })); };
const status = async (address) => { const answer = await fetch(base + address); await answer.arrayBuffer(); return answer.status; };

test('a new file shows up without a restart, and a removed one is gone', async (t) => {
    cleanUp(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    assert.equal(await status('/new.txt'), 404);
    fs.writeFileSync(path.join(folder, 'new.txt'), 'hello');
    now += 2000;
    const answer = await fetch(base + '/new.txt');
    assert.equal(await answer.text(), 'hello');
    fs.rmSync(path.join(folder, 'new.txt'));
    assert.equal(await status('/new.txt'), 404);
    assert.ok(!('/new.txt' in await files.fileVersions()));
});

test('folders may be linked, even in circles', async (t) => {
    cleanUp(t);
    const elsewhere = path.join(copy, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, 'deeper'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'deeper', 'clip.txt'), 'from elsewhere');
    // "junction" is the kind of link Windows lets everybody make; other systems ignore it.
    for (const name of ['media', '.well-known']) fs.symlinkSync(elsewhere, path.join(folder, name), 'junction');
    fs.symlinkSync(elsewhere, path.join(elsewhere, 'deeper', 'round'), 'junction');
    fs.symlinkSync(path.join(copy, 'nowhere'), path.join(folder, 'broken'), 'junction');
    for (const name of ['media', '.well-known']) assert.equal(await (await fetch(`${base}/${name}/deeper/clip.txt`)).text(), 'from elsewhere');
    assert.equal(await status('/media/deeper/round/deeper/clip.txt'), 404);
    assert.equal(await status('/broken'), 404);
    assert.equal(await status('/scripts/core.js'), 200);
});

test('a folder that cannot be read is left out, and the rest is served', async (t) => {
    cleanUp(t);
    fs.mkdirSync(path.join(folder, 'lost+found'));
    const readdir = fs.promises.readdir;
    t.mock.method(fs.promises, 'readdir', (where, options) => (String(where).endsWith('lost+found')
        ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })) : readdir(where, options)));
    for (const address of ['/', ...SHELL]) assert.equal(await status(address), 200, address);
    assert.equal(await status('/lost+found/x'), 404);
    assert.ok((await files.fileVersions())['/scripts/core.js']);
});

test('files somebody has added do not fill the memory, and take nothing from the page', async (t) => {
    cleanUp(t);
    const size = 1024 * 1024;
    for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(folder, `picture-${i}.png`), Buffer.alloc(size, i));
    fs.writeFileSync(path.join(folder, 'film.mp4'), Buffer.alloc(3 * size, 'x'));
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc');
    gc();
    const before = process.memoryUsage().arrayBuffers;
    for (let i = 0; i < 60; i++) assert.equal(await status(`/picture-${i}.png`), 200);   // looked at first, the page after them
    const versions = await files.fileVersions();
    for (const address of [...SHELL, '/picture-0.png', '/picture-59.png']) assert.ok(versions[address], address);
    assert.equal(versions['/film.mp4'], undefined);
    gc();
    const held = (process.memoryUsage().arrayBuffers - before) / size;
    assert.ok(held < 40, `${Math.round(held)} MB`);
    assert.equal((await fetch(base + '/', { headers: { 'accept-encoding': 'br' } })).headers.get('content-encoding'), 'br', 'the page is still compressed');
    for (const name of ['picture-0.png', 'picture-59.png', 'film.mp4']) {
        const answer = await fetch(`${base}/${name}`);
        assert.ok(Buffer.from(await answer.arrayBuffer()).equals(fs.readFileSync(path.join(folder, name))), name);
    }
});

test('thousands of files are not opened all at once', async (t) => {
    cleanUp(t);
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(folder, `note-${i}.txt`), 'note ' + i);
    let [open, most] = [0, 0];
    const readFile = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', async (...args) => {
        most = Math.max(most, open += 1);
        try { return await readFile(...args); } finally { open -= 1; }
    });
    const versions = await files.fileVersions();
    assert.ok(versions['/note-0.txt'] && versions['/note-299.txt'] && versions['/scripts/core.js']);
    assert.ok(most > 1 && most <= 32, String(most));
});
