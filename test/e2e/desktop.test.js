'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, open } = require('./harness');

const { visit } = setup();
const focused = (page) => page.evaluate(() => document.activeElement.id || document.activeElement.className);

test('every window opens, fills the screen, steps aside and closes', async (t) => {
    const { page, problems } = await visit(t);
    for (const [app, id] of [['chat', 'chat'], ['ai', 'ai'], ['tube', 'jstube'], ['call', 'call']]) {
        const button = (action) => page.click(`#${id}-window [data-action="${action}"]`);
        await open(page, app);
        const before = await page.locator(`#${id}-window`).boundingBox();
        await button('maximize');
        await page.waitForFunction(([window, width]) => document.getElementById(window).getBoundingClientRect().width > width, [`${id}-window`, before.width]);
        assert.equal(await page.getAttribute(`#${id}-window [data-action="maximize"]`, 'aria-label'), 'Restore');
        await button('minimize');
        await page.waitForSelector('#explorer-window:not([hidden])');
        assert.equal(await page.textContent('#explorer-status-right'), '1 app running');
        await open(page, app);
        await button('close');
        await page.waitForSelector('#explorer-window:not([hidden])');
        assert.equal(await page.textContent('#explorer-status-right'), 'Ready');
    }
    await page.click('#explorer-window [data-action="close"]');
    await page.click('.error-dialog-btn:not(.secondary)');
    await page.waitForFunction(() => !document.getElementById('splash').classList.contains('hidden'));
    assert.deepEqual(problems, []);
});

test('everything can be reached and used with the keyboard, and one can see where one is', async (t) => {
    const { page } = await visit(t, { enter: false });
    await page.keyboard.press('Tab');
    assert.equal(await focused(page), 'splash');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#explorer-window:not([hidden])');
    const visited = [];
    for (let i = 0; i < 12 && !visited.includes('app-icon'); i++) { await page.keyboard.press('Tab'); visited.push(await focused(page)); }
    assert.ok(visited.includes('app-icon'), visited.join());
    const look = () => page.evaluate(() => { const { outlineStyle, borderColor } = getComputedStyle(document.getElementById('app-icon')); return outlineStyle + ' ' + borderColor; });
    await page.waitForFunction(() => /rgb\(247, 223, 30\)/.test(getComputedStyle(document.activeElement).borderColor));
    const here = await look();
    await page.keyboard.press('Tab');
    await page.waitForTimeout(400);
    assert.notEqual(await look(), here);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#chat-window:not([hidden])');
    assert.equal(await focused(page), 'lobby-username');

    await page.click('#chat-window [data-dialog="about"]');
    await page.waitForSelector('[role="dialog"]');
    assert.equal(await focused(page), 'error-dialog-btn');
    await page.keyboard.press('Tab');
    assert.equal(await focused(page), 'error-dialog-btn', 'focus stays in the dialog');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="dialog"]', { state: 'detached' });
});

test('on a phone: everything fits, and Back returns to the desktop', async (t) => {
    const { page } = await visit(t, { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });
    for (const app of ['chat', 'ai', 'tube', 'call']) {
        await open(page, app);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), app + ' is not wider than the screen');
        await page.goBack();
        await page.waitForSelector('#explorer-window:not([hidden])');
    }
    assert.equal(await page.textContent('#explorer-status-right'), '4 apps running');
});

test('on a phone held sideways the buttons stay in reach', async (t) => {
    const { page } = await visit(t, { viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
    const inReach = (selector) => page.waitForFunction((s) => { const box = document.querySelector(s)?.getBoundingClientRect(); return box && box.height > 0 && box.bottom <= innerHeight; }, selector);
    await inReach('.explorer-statusbar');
    await open(page, 'tube');
    await page.fill('#jstube-search', 'cats');
    await page.press('#jstube-search', 'Enter');
    await page.click('.jstube-card');
    await inReach('#jstube-player iframe');
    await page.click('#jstube-window [data-action="close"]');
    await open(page, 'call');
    await page.fill('#call-username', 'Ann');
    await page.click('#btn-create-call');
    await inReach('#call-leave-btn');
});

test('when a part of the page does not arrive, it says so and a click tries again', async (t) => {
    const { page } = await visit(t, { enter: false });
    const says = (text) => page.waitForFunction((expected) => document.querySelector('.splash-subtitle').textContent === expected, text);
    for (const [file, input] of [['core.js', () => page.click('#splash')], ['apps/call.js', () => page.press('#splash', 'Enter')], ['desktop.js', () => page.click('#splash')]]) {
        await page.route('**/scripts/' + file, (route) => route.abort(), { times: 1 });
        await page.reload();
        await says('Something did not load. Click to try again');
        await input();
        await says('Click anywhere to enter');
    }
    await page.click('#splash');
    await page.waitForSelector('#explorer-window:not([hidden])');
});

test('names from config.js are shown on the page', async (t) => {
    const { page } = await visit(t, { enter: false });
    await page.route('**/scripts/config.js', (route) => route.fulfill({ contentType: 'text/javascript', body: "window.JSOS_CONFIG = { os: 'My <i>OS</i>', chat: 'Talk' };" }));
    await page.reload();
    assert.equal(await page.title(), 'My <i>OS</i>');
    assert.equal(await page.textContent('.splash-title'), 'My <i>OS</i>');
    assert.equal(await page.textContent('#app-icon .file-icon-label'), 'Talk');
});
