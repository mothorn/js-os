'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./harness');
const { enterRoom, say, log, waiting, notes, hears, status } = require('./chat-page');

const { visit, link } = setup();

test('what is written while the connection is down arrives once, in order, when it is back', async (t) => {
    const network = await link();
    const [{ page: ann }, { page: ben, problems }] = await Promise.all([visit(t), visit(t, { url: network.url })]);
    const code = await enterRoom(ann, 'Ann');
    await enterRoom(ben, 'Ben', code);
    await say(ben, 'before');
    await hears(ann, 'Ben: before');

    network.cut();
    await status(ben, 'Reconnecting (1/10)');
    for (const text of ['one', 'two', 'three']) await say(ben, text);
    await say(ann, 'are you there?');
    assert.deepEqual(await waiting(ben), ['Ben: one', 'Ben: two', 'Ben: three']);
    await status(ben, 'Reconnecting (2/10)');
    assert.deepEqual(await notes(ben), ['Connection lost — reconnecting…']);
    network.mend();
    await status(ben, 'Connected');
    for (const page of [ann, ben]) await hears(page, 'Ben: three');
    assert.deepEqual(await log(ben), ['Ben: before', 'Ann: are you there?', 'Ben: one', 'Ben: two', 'Ben: three']);
    assert.deepEqual(await log(ann), await log(ben));
    assert.deepEqual(await waiting(ben), []);
    assert.equal((await notes(ben)).at(-1), 'Reconnected to the room.');
    assert.deepEqual((await notes(ann)).filter((note) => /Ben/.test(note)), ['Ben joined the room'], 'Ann never noticed');
    assert.deepEqual(problems, []);
});

test('a connection that dies without a word is found out, and nothing sent into it is lost', async (t) => {
    const network = await link();
    const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t, { url: network.url })]);
    const code = await enterRoom(ann, 'Ann');
    await ben.evaluate('SocketLink.QUIET_MS = 400; SocketLink.ANSWER_MS = 600; SocketLink.CONNECT_MS = 1500');   // the real values are half a minute
    await enterRoom(ben, 'Ben', code);
    network.stall();
    await say(ben, 'into the void');
    await ben.waitForTimeout(100);
    assert.deepEqual(await waiting(ben), ['Ben: into the void']);
    await status(ben, 'Reconnecting');
    network.mend();
    await hears(ann, 'Ben: into the void');
    await hears(ben, 'Ben: into the void');
    assert.equal((await log(ann)).length, 1);
    assert.deepEqual(await waiting(ben), []);
});

test('an interruption of a moment leaves no trace', async (t) => {
    const network = await link();
    const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t, { url: network.url })]);
    const code = await enterRoom(ann, 'Ann');
    await enterRoom(ben, 'Ben', code);
    network.blink();
    await status(ben, 'Reconnecting');
    await status(ben, 'Connected');
    await say(ben, 'still here');
    await hears(ann, 'Ben: still here');
    assert.deepEqual(await notes(ben), []);
    assert.deepEqual(await notes(ann), ['Ben joined the room']);
});

test('a room that is gone for good says so, and what was not sent', async (t) => {
    const network = await link();
    const { page } = await visit(t, { url: network.url });
    await enterRoom(page, 'Ann');
    network.cut();
    await status(page, 'Reconnecting');
    await say(page, 'anyone?');
    await page.evaluate(() => { desktop.apps.get('chat').client.roomCode = 'ZZZZZZ'; });   // as if the server had restarted
    network.mend();
    const dialog = await page.waitForSelector('.error-dialog-text', { timeout: 15000 });
    assert.equal(await dialog.textContent(), 'The connection was lost, and the room has closed since. 1 message was not sent.');
    assert.ok(await page.isVisible('#lobby'));
});
