'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, open, stunUrl } = require('./harness');
const { callTests, enterCall } = require('./call-page');

const kit = setup();
const { visit, link } = kit;

callTests(kit, 'In call · direct');

test('an attempt that fails leaves the code that was typed, not that of an earlier call', async (t) => {
    const network = await link();
    const { page } = await visit(t, { url: network.url });
    await enterCall(page, 'Ann');
    await page.click('#call-leave-btn');
    network.cut();
    await page.fill('#call-code', 'WXYZ23');
    await page.click('#btn-join-call');
    await page.waitForSelector('.error-dialog-text');
    assert.equal(await page.inputValue('#call-code'), 'WXYZ23');
});

test('the browser uses the servers it is told to for finding a path', async (t) => {
    const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t)]);
    await enterCall(ben, 'Ben', await enterCall(ann, 'Ann'));
    await ann.waitForFunction(() => desktop.apps.get('call').client.peers.size === 1);
    const servers = await ann.evaluate(() => { const [{ pc }] = desktop.apps.get('call').client.peers.values(); return pc.getConfiguration().iceServers.flatMap(({ urls }) => urls); });
    assert.deepEqual(servers, [stunUrl()]);
});

test('without a microphone there is an explanation, not a call', async (t) => {
    const { page } = await visit(t);
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError'); }; });
    await open(page, 'call');
    await page.fill('#call-username', 'Ann');
    await page.click('#btn-create-call');
    assert.match(await (await page.waitForSelector('.error-dialog-text')).textContent(), /^Microphone access was denied/);
    assert.ok(await page.isEnabled('#btn-create-call'));
    assert.equal(await page.isVisible('#call-lobby'), true);
});
