'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, setup, startServer, open, eventually } = require('./harness');

const { visit, link, context } = setup();
const installed = (page) => eventually(page, async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    return Boolean(registration && registration.active && registration.active.state === 'activated' && navigator.serviceWorker.controller);
});

test('after the first visit JS OS starts without a connection and says what does not work', async (t) => {
    const network = await link();
    const { page, problems } = await visit(t, { url: network.url, enter: false, serviceWorkers: 'allow' });
    await installed(page);
    network.cut();
    await page.reload();
    await page.click('#splash');
    await page.waitForSelector('#explorer-window:not([hidden])');
    assert.ok(await page.evaluate(() => document.querySelector('.splash-logo').naturalWidth > 0), 'pictures too');
    await open(page, 'chat');
    await page.fill('#lobby-username', 'Ann');
    await page.click('#btn-create');
    assert.equal(await (await page.waitForSelector('.error-dialog-text')).textContent(), 'Could not reach the server. Check your connection and try again.');
    network.mend();
    await page.keyboard.press('Enter');
    await page.click('#btn-create');
    await page.waitForSelector('#chat-view:not([hidden])');
    assert.deepEqual(problems, []);
});

test('starting again costs almost nothing, even on a server that has stopped answering', async (t) => {
    const network = await link();
    const { page } = await visit(t, { url: network.url, enter: false, serviceWorkers: 'allow' });
    await installed(page);
    network.stall();
    const began = Date.now();
    await page.goto(network.url);
    await page.waitForFunction(() => typeof desktop === 'object');
    assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
});

/** A server of its own whose files the test can change; deploy() puts another version in place of the running one. */
async function updatable(t) {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'jsos-update-'));
    for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(ROOT, item), path.join(copy, item), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
    const file = path.join(copy, 'public', 'scripts', 'desktop.js');
    const release = (version) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/JSOS_VERSION = '[^']*'/, `JSOS_VERSION = '${version}'`));
    release('one');
    let server = await startServer({}, copy);
    t.after(async () => { await server.stop(); fs.rmSync(copy, { recursive: true, force: true }); });
    return { url: server.url, folder: path.join(copy, 'public'), deploy: async (version) => { const { port } = server; await server.stop(); release(version); server = await startServer({ port }, copy); } };
}

test('a new version is taken over whole at the splash screen, and never in the middle of something', { timeout: 40000 }, async (t) => {
    const { url, deploy } = await updatable(t);
    const visitor = await context.browser.newContext();
    t.after(() => visitor.close());
    const page = await visitor.newPage();
    await page.goto(url);
    await installed(page);
    const shells = (tab) => tab.evaluate(async () => (await caches.keys()).filter((name) => name.startsWith('jsos-shell-')).length);
    assert.equal(await page.evaluate('JSOS_VERSION'), 'one');

    await deploy('two');
    await page.goto(url);
    await page.waitForFunction(() => typeof JSOS_VERSION === 'string' && JSOS_VERSION === 'two');   // it came up as "one" and started over by itself
    await page.waitForTimeout(500);

    // Someone who has already gone in is left alone until the next start.
    await deploy('three');
    const inside = await visitor.newPage();
    await inside.addInitScript(() => addEventListener('DOMContentLoaded', () => document.getElementById('splash').click()));
    await inside.goto(url);
    await eventually(inside, async () => (await caches.keys()).filter((name) => name.startsWith('jsos-shell-')).length === 2);
    await inside.waitForTimeout(300);
    assert.equal(await inside.evaluate('JSOS_VERSION'), 'two');
    await inside.goto(url);
    assert.equal(await inside.evaluate('JSOS_VERSION'), 'three');
    assert.equal(await shells(inside), 2, 'the previous version is kept for pages still loading from it, older ones are not');
});

test('a server that lacks some of the files is no new version', { timeout: 40000 }, async (t) => {
    const { url, folder, deploy } = await updatable(t);
    const visitor = await context.browser.newContext();
    t.after(() => visitor.close());
    const page = await visitor.newPage();
    await page.goto(url);
    await installed(page);
    const icon = path.join(folder, 'images', 'icon-512.png');
    fs.renameSync(icon, icon + '.gone');
    await deploy('two');
    await page.goto(url);
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate('JSOS_VERSION'), 'one');
    assert.equal(await page.evaluate(async () => (await caches.keys()).filter((name) => name.startsWith('jsos-shell-')).length), 1);
    fs.renameSync(icon + '.gone', icon);
    await page.goto(url);
    await page.waitForFunction(() => typeof JSOS_VERSION === 'string' && JSOS_VERSION === 'two');
});

test('pieces of a sound come from the stored copy, as Safari asks for them', async (t) => {
    const network = await link();
    const { page } = await visit(t, { url: network.url, enter: false, serviceWorkers: 'allow' });
    await installed(page);
    await page.reload();
    network.cut();
    const piece = (range) => page.evaluate(async (value) => {
        const answer = await fetch('/sounds/startup.mp3', { headers: { Range: value } });
        return [answer.status, answer.headers.get('Content-Range'), (await answer.arrayBuffer()).byteLength];
    }, range);
    const { size } = fs.statSync(path.join(ROOT, 'public', 'sounds', 'startup.mp3'));
    assert.deepEqual(await piece('bytes=0-1'), [206, `bytes 0-1/${size}`, 2]);
    assert.deepEqual(await piece('bytes=100-'), [206, `bytes 100-${size - 1}/${size}`, size - 100]);
    assert.deepEqual(await piece('bytes=-10'), [206, `bytes ${size - 10}-${size - 1}/${size}`, 10]);
    assert.deepEqual((await piece(`bytes=${size}-`)).slice(0, 2), [416, `bytes */${size}`]);
});

test('a clock that was ahead when the page was stored does not keep new versions away', async (t) => {
    const { page } = await visit(t, { enter: false, serviceWorkers: 'allow' });
    await installed(page);
    await page.evaluate(async () => {   // what such a clock leaves behind: an old version stored under a time to come
        const [name] = (await caches.keys()).filter((key) => key.startsWith('jsos-shell-'));
        const ahead = await caches.open('jsos-shell-' + (Date.now() + 30 * 86400_000));
        const shell = await caches.open(name);
        for (const request of await shell.keys()) await ahead.put(request, await shell.match(request));
        const versions = await (await ahead.match('/__versions')).json();
        await ahead.put('/__versions', new Response(JSON.stringify({ ...versions, '/scripts/desktop.js': 'old' })));
        await ahead.put('/scripts/desktop.js', new Response((await (await ahead.match('/scripts/desktop.js')).text()).replace(/JSOS_VERSION = '[^']*'/, "JSOS_VERSION = 'old'"), { headers: { 'Content-Type': 'text/javascript' } }));
        await caches.delete(name);
    });
    await page.reload();
    await page.waitForFunction(() => typeof JSOS_VERSION === 'string' && JSOS_VERSION !== 'old');   // it came up as "old" and started over
});

test('with no room left for it, the video player library is used all the same', async (t) => {
    const { page, visitor } = await visit(t, { enter: false, serviceWorkers: 'allow' });
    await installed(page);
    const cdp = await visitor.newCDPSession(page);
    const { usage } = await page.evaluate(() => navigator.storage.estimate());
    await cdp.send('Storage.overrideQuotaForOrigin', { origin: new URL(page.url()).origin, quotaSize: usage + 100_000 });
    assert.deepEqual(await page.evaluate(async () => { const answer = await fetch('/scripts/vendor/hls.min.js'); return [answer.status, (await answer.text()).length > 400_000]; }), [200, true]);
});
