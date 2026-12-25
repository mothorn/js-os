'use strict';

// JS Call as its users handle it, and what has to work whichever way the voices take: directly from browser
// to browser (call.test.js) or through the relay (call-relay.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { open, eventually } = require('./harness');

async function enterCall(page, name, code) {
    await open(page, 'call');
    await page.fill('#call-username', name);
    if (code) { await page.fill('#call-code', code); await page.click('#btn-join-call'); } else await page.click('#btn-create-call');
    await page.waitForSelector('#call-view:not([hidden])');
    return page.textContent('#call-code-display');
}
const status = (page, text) => page.waitForFunction((wanted) => document.getElementById('call-status-right').textContent.startsWith(wanted), text, { timeout: 20000 });   // the waits between attempts grow
const cards = (page) => page.$$eval('.call-user-card', (list) => list.map((card) => [card.querySelector('.call-user-name').textContent, card.querySelector('.call-user-status').textContent]));
const cardSays = (page, name, wanted) => page.waitForFunction(([who, text]) => [...document.querySelectorAll('.call-user-card')]
    .some((card) => card.querySelector('.call-user-name').textContent === who && card.querySelector('.call-user-status').textContent === text), [name, wanted]);
/** What a page knows about its connections; for the error when they do not come about. */
const connections = async () => (await Promise.all([...desktop.apps.get('call').client.peers.values()].map(async ({ pc }) => {
    const seen = [];
    (await pc.getStats()).forEach((report) => {
        if (/^(local|remote)-candidate$/.test(report.type)) seen.push(`${report.type.split('-')[0]} ${report.candidateType} ${report.protocol} ${report.address}:${report.port}`);
        if (report.type === 'candidate-pair') seen.push(`pair ${report.state}, asked ${report.requestsSent} (${report.responsesReceived} answers), was asked ${report.requestsReceived} (${report.responsesSent} answers)`);
    });
    const password = (description) => (/a=ice-ufrag:(\S+)/.exec((description || {}).sdp) || [])[1];
    return [pc.signalingState, pc.iceConnectionState, pc.connectionState, `ice ${password(pc.localDescription)}/${password(pc.remoteDescription)}`, ...seen].join('; ');
}))).join(' | ');
/** Packets of sound received from the other side; 0 as long as all of them were silence. */
const heard = () => {
    const [peer] = desktop.apps.get('call').client.peers.values();
    return !peer ? 0 : peer.pc.getStats().then((stats) => {
        let packets = 0;
        stats.forEach((report) => { if (report.type === 'inbound-rtp' && report.totalAudioEnergy > 0) packets = report.packetsReceived; });
        return packets;
    });
};
/** Waits until there is sound, and more of it than before. */
async function hears(page, before = 0) {
    await page.evaluate(`window.heard = ${heard}`);
    await eventually(page, async (packets) => await window.heard() > packets, before, 20000);
}

/** The tests both ways share. `path` is what the status bar says once people are connected. */
function callTests({ visit, link }, path) {
    /** Waits until these pages are connected, the way they are meant to be. */
    async function connected(...pages) {
        try { await Promise.all(pages.map((page) => status(page, path))); }
        catch (cause) {
            const states = await Promise.all(pages.map((page) => page.evaluate(connections)));
            throw new Error(`not connected:\n${states.join('\n')}`, { cause });
        }
    }

    test('two people hear each other; muting, leaving and coming back show', async (t) => {
        const [{ page: ann, problems }, { page: ben, problems: benProblems }] = await Promise.all([visit(t), visit(t)]);
        const code = await enterCall(ann, 'Ann');
        await enterCall(ben, 'Ben', code);
        await connected(ann, ben);
        await Promise.all([ann, ben].map((page) => hears(page)));
        assert.deepEqual((await cards(ann)).map(([name]) => name), ['Ann (you)', 'Ben']);

        const microphone = await ben.evaluateHandle(() => desktop.apps.get('call').client.localStream.getAudioTracks()[0]);
        await ben.click('#call-mute-btn');
        assert.equal(await microphone.evaluate((track) => track.enabled), false, 'muted is muted');
        await cardSays(ann, 'Ben', 'Muted');
        assert.equal(await ben.getAttribute('#call-mute-btn', 'aria-pressed'), 'true');
        await ben.click('#call-leave-btn');
        await ann.waitForFunction(() => document.querySelectorAll('.call-user-card').length === 1);
        assert.equal(await ann.$$eval('#remote-audio audio', (list) => list.length), 0);
        assert.equal(await microphone.evaluate((track) => track.readyState), 'ended', 'the microphone is off');
        assert.equal(await ben.inputValue('#call-code'), code, 'ready to rejoin');
        await ben.click('#btn-join-call');
        await connected(ann, ben);
        await cardSays(ann, 'Ben', 'In call').catch(() => cardSays(ann, 'Ben', 'Speaking'));
        assert.deepEqual([...problems, ...benProblems], []);
    });

    test('the voices carry on while the line to the server is replaced', async (t) => {
        const network = await link();
        const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t, { url: network.url })]);
        const code = await enterCall(ann, 'Ann');
        await enterCall(ben, 'Ben', code);
        await connected(ann, ben);
        await Promise.all([ann, ben].map((page) => hears(page)));
        for (const page of [ann, ben]) await page.evaluate(() => { [window.peerBefore] = desktop.apps.get('call').client.peers.values(); });
        const idBefore = await ben.evaluate(() => desktop.apps.get('call').client.peerId);

        network.cut();
        await status(ben, 'Reconnecting (2/10)');
        const before = await ben.evaluate(heard);
        await ben.click('#call-mute-btn');
        await hears(ben, before + 20);
        assert.ok((await cards(ann)).some(([name]) => name === 'Ben'));
        network.mend();
        await connected(ben);
        await cardSays(ann, 'Ben', 'Muted');   // muted while nobody could be told
        assert.equal(await ben.evaluate(() => desktop.apps.get('call').client.peerId), idBefore);
        for (const page of [ann, ben]) {
            assert.ok(await page.evaluate(() => { const [peer] = desktop.apps.get('call').client.peers.values(); return peer === window.peerBefore && peer.pc.connectionState === 'connected'; }), 'the same connection as before');
        }
    });

    test('someone gone for too long comes back as a newcomer and is heard again', async (t) => {
        const network = await link();
        const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t, { url: network.url })]);
        const code = await enterCall(ann, 'Ann');
        await enterCall(ben, 'Ben', code);
        await Promise.all([ann, ben].map((page) => hears(page)));
        await ben.evaluate(() => { desktop.apps.get('call').client.session = 'the server has let go of it'; });
        network.cut();
        await status(ben, 'Reconnecting (3/10)');
        await ann.waitForFunction(() => document.querySelectorAll('.call-user-card').length === 1, null, { timeout: 25000 });   // the seat was held for 15 seconds
        network.mend();
        await ben.evaluate(() => window.dispatchEvent(new Event('online')));
        await connected(ben);
        await Promise.all([ann, ben].map((page) => hears(page, 5)));
    });
}

module.exports = { callTests, enterCall };
