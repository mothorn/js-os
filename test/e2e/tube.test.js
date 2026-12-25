'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ROOT, setup, open } = require('./harness');

const skip = process.platform === 'win32' ? 'the fake yt-dlp is a script, which Windows cannot start as a program' : false;
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsos-e2e-'));
const native = setup({ TUBE_PLAYER: 'native', YTDLP_PATH: path.join(ROOT, 'test', 'fixtures', 'fake-ytdlp.js'), JSOS_CACHE_DIR: cacheDir });

async function search(page) {
    await open(page, 'tube');
    await page.fill('#jstube-search', 'cats');
    await page.press('#jstube-search', 'Enter');
    await page.waitForSelector('.jstube-card');
}
const play = (page, title) => page.locator('.jstube-card', { hasText: title }).click();
const status = (page) => page.textContent('#jstube-status');

test('a video is found and plays in the built-in player, all of it from this server', { skip }, async (t) => {
    const { page, problems } = await native.visit(t);
    const elsewhere = [];
    page.on('request', (request) => { const { hostname } = new URL(request.url()); if (hostname !== '127.0.0.1' && hostname !== '') elsewhere.push(request.url()); });
    await search(page);
    assert.deepEqual(await page.$$eval('.jstube-card-title', (list) => list.map((el) => el.textContent)), ['First <b>video</b>', 'Second video', 'Third video']);
    assert.equal(await status(page), '3 results');
    await play(page, 'First');
    await page.waitForFunction(() => { const video = document.querySelector('.jstube-video'); return video && video.currentTime > 0.5; });
    assert.equal(await status(page), 'Playing: First <b>video</b>');
    assert.deepEqual(elsewhere.filter((url) => !url.startsWith('https://i.ytimg.com/')), []);
    await page.click('#jstube-back-btn');
    assert.equal(await page.$('.jstube-video'), null);
    assert.equal(await status(page), '3 results');
    assert.ok(await page.isVisible('.jstube-card'));
    assert.deepEqual(problems, []);
});

test('when the built-in player cannot, the YouTube player takes over', { skip }, async (t) => {
    const { page } = await native.visit(t);
    await search(page);
    await play(page, 'Second');
    assert.match(await (await page.waitForSelector('#jstube-player-container iframe')).getAttribute('src'), /^https:\/\/www\.youtube\.com\/embed\/GONEVIDEO01\?autoplay=1/);
    await page.click('#jstube-back-btn');
    assert.equal(await page.$('#jstube-player-container iframe'), null);

    // One that starts and then breaks down.
    await page.evaluate(async () => { await desktop.apps.get('jstube')._loadHls(); Hls.DefaultConfig.fragLoadPolicy.default.errorRetry.maxNumRetry = 0; });   // hls.js would keep trying for half a minute
    await play(page, 'Third');
    assert.match(await (await page.waitForSelector('#jstube-player-container iframe')).getAttribute('src'), /\/embed\/DEADVIDEO01/);
    assert.equal(await page.textContent('#copy-toast'), 'Switched to the YouTube player');
});

test('leaving while a video is still being looked up leaves nothing behind', { skip }, async (t) => {
    const { page } = await native.visit(t);
    await search(page);
    await page.route('**/api/tube/hls/**', async (route) => { await new Promise((resolve) => setTimeout(resolve, 500)); await route.continue().catch(() => {}); });
    await play(page, 'First');
    await page.click('#jstube-back-btn');
    await page.waitForTimeout(900);
    assert.equal(await page.$('.jstube-video, #jstube-player-container iframe'), null);
    await page.click('#jstube-window [data-action="close"]');
    await page.waitForSelector('#explorer-window:not([hidden])');
    assert.equal(await page.textContent('#explorer-status-right'), 'Ready');
});

test('a search that fails says why and can be repeated', { skip }, async (t) => {
    const { page } = await native.visit(t);
    await open(page, 'tube');
    await page.route('**/api/search**', (route) => route.abort());
    await page.fill('#jstube-search', 'cats');
    await page.press('#jstube-search', 'Enter');
    await page.waitForFunction(() => document.getElementById('jstube-results').textContent === 'Search failed: could not reach the server');
    await page.unroute('**/api/search**');
    await page.press('#jstube-search', 'Enter');
    await page.waitForSelector('.jstube-card');
});

test('a video the browser turns down while it starts goes to the YouTube player', { skip }, async (t) => {
    const { page } = await native.visit(t);
    await search(page);
    await page.evaluate(() => {   // as in a browser without the codecs of the stream
        const supported = MediaSource.isTypeSupported.bind(MediaSource);
        MediaSource.isTypeSupported = (type) => !/vp09|opus/i.test(type) && supported(type);
    });
    await play(page, 'First');
    assert.match(await (await page.waitForSelector('#jstube-player-container iframe')).getAttribute('src'), /\/embed\/HLSVIDEO001/);
    assert.match(await status(page), /^Playing: /);
});

test('a browser that plays such streams itself, and gets nowhere with one, does not wait for ever', { skip }, async (t) => {
    const { page } = await native.visit(t);
    await search(page);
    await page.evaluate(async () => {
        await desktop.apps.get('jstube')._loadHls();
        Hls.isSupported = () => false;
        HTMLVideoElement.prototype.canPlayType = () => 'maybe';
        HTMLVideoElement.prototype.play = async () => {};
        Object.defineProperty(HTMLVideoElement.prototype, 'src', { set() {} });
        JSTubeApp.OPEN_TIMEOUT_MS = 1500;
    });
    await play(page, 'First');
    assert.match(await (await page.waitForSelector('#jstube-player-container iframe')).getAttribute('src'), /\/embed\/HLSVIDEO001/);
});

test('an interruption does not end a video: it goes on in the same player where it was', { skip }, async (t) => {
    const network = await native.link();
    const { page } = await native.visit(t, { url: network.url });
    await search(page);
    await page.evaluate(async () => {
        await desktop.apps.get('jstube')._loadHls();
        Hls.DefaultConfig.fragLoadPolicy.default.errorRetry.maxNumRetry = 0;   // hls.js would keep trying for half a minute itself
        JSTubeApp.RETRY_MS = 300;
    });
    let cut = false;
    await page.route('**/s*-2.ts', async (route) => { if (!cut) { cut = true; network.cut(); } await route.continue().catch(() => {}); });
    await play(page, 'First');
    await page.waitForFunction(() => document.getElementById('jstube-status').textContent === 'Connection lost — waiting…');
    await page.waitForTimeout(700);
    assert.ok(await page.$('.jstube-video'), 'the player is still there');
    network.mend();
    await page.waitForFunction(() => document.getElementById('jstube-status').textContent.startsWith('Playing: '));
    await page.waitForFunction(() => document.querySelector('.jstube-video').currentTime > 4.5, null, { timeout: 15000 });
    assert.equal(await page.$('#jstube-player-container iframe'), null);
});

test('when it is YouTube that does not answer the server, the YouTube player takes over', { skip }, async (t) => {
    const { page } = await native.visit(t);
    await search(page);
    let asked = 0;
    await page.route('**/s*-2.ts', () => { asked += 1; });   // and nothing more
    for (const retries of [0, 1000]) {   // hls.js gives up at once, or, as with several qualities to try, never
        await page.evaluate(async (maxNumRetry) => {
            await desktop.apps.get('jstube')._loadHls();
            Object.assign(Hls.DefaultConfig.fragLoadPolicy.default, { maxTimeToFirstByteMs: 400, timeoutRetry: { maxNumRetry, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: null });
            JSTubeApp.LAST_TRY_MS = 600;
        }, retries);
        asked = 0;
        await play(page, 'First');
        assert.match(await (await page.waitForSelector('#jstube-player-container iframe', { timeout: 15000 })).getAttribute('src'), /\/embed\/HLSVIDEO001/);
        assert.ok(asked >= 2, 'after one more try');
        await page.click('#jstube-back-btn');
    }
});
