'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { setup, open } = require('./harness');
const { enterRoom, say, log, until, hears } = require('./chat-page');

const { visit } = setup();

const png = (() => {   // a real picture of any size: one bit per pixel, all the same, so it stays small
    const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
    const crc = (data) => { let c = 0xffffffff; for (const byte of data) c = table[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const part = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const head = Buffer.alloc(4); head.writeUInt32BE(data.length); const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(body)); return Buffer.concat([head, body, tail]); };
    return (size) => {
        const header = Buffer.alloc(13);
        header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 1;
        return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), part('IHDR', header), part('IDAT', zlib.deflateSync(Buffer.alloc((size / 8 + 1) * size), { level: 9 })), part('IEND', Buffer.alloc(0))]);
    };
})();

test('two people talk and share a picture', async (t) => {
    const [{ page: ann, problems }, { page: ben, problems: benProblems }, { page: cat }] = await Promise.all([visit(t), visit(t), visit(t)]);
    const code = await enterRoom(ann, 'Ann');
    await enterRoom(ben, 'Ben', code);
    await say(ann, 'hello <b>Ben</b>');
    await hears(ben, 'Ann: hello <b>Ben</b>');
    await ben.setInputFiles('#image-file', { name: 'x.png', mimeType: 'image/png', buffer: png(640) });
    await ben.waitForSelector('#image-preview:not([hidden])');
    await say(ben, 'look');
    for (const page of [ann, ben]) await page.waitForSelector('#messages .chat-image');
    assert.equal(await ann.getAttribute('#messages .chat-image', 'alt'), 'Image from Ben');
    await ann.focus('#messages .chat-image');
    await ann.keyboard.press('Enter');
    await ann.waitForSelector('.lightbox img');
    await ann.keyboard.press('Tab');
    assert.equal(await ann.evaluate(() => document.activeElement.className), 'lightbox', 'the viewer has the keyboard');
    await ann.keyboard.press('Enter');
    await ann.waitForSelector('.lightbox', { state: 'detached' });
    assert.equal(await ann.evaluate(() => document.activeElement.className), 'chat-image');
    assert.deepEqual(await log(ann), ['Ann: hello <b>Ben</b>', 'Ben: look']);
    assert.deepEqual(await log(ben), await log(ann));

    await enterRoom(cat, 'Cat', code);
    await cat.waitForSelector('#messages .chat-image');
    assert.deepEqual(await log(cat), await log(ann), 'a newcomer sees what was said before');
    assert.deepEqual([...problems, ...benProblems], []);
});

test('a picture that would unpack into gigabytes is not shown', async (t) => {
    const [{ page: ann }, { page: eve }] = await Promise.all([visit(t), visit(t)]);
    const code = await enterRoom(ann, 'Ann');
    await enterRoom(eve, 'Eve', code);
    const bomb = 'data:image/png;base64,' + png(20000).toString('base64');   // 1.6 GB of pixels in 60 KB
    await eve.evaluate((image) => desktop.apps.get('chat').client.send('boo', image), bomb);
    for (const page of [ann, eve]) await until(page, () => /too large to show/.test(document.getElementById('messages').textContent));
    assert.equal(await ann.$('#messages .chat-image'), null);
    await say(ann, 'nice try');
    await hears(eve, 'Ann: nice try');
});

test('a room that has seen many pictures has every word still, and says which pictures are gone', async (t) => {
    const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t)]);
    const code = await enterRoom(ann, 'Ann');
    const heavy = 'data:image/png;base64,' + Buffer.concat([png(64), Buffer.alloc(580_000)]).toString('base64');
    await ann.evaluate((image) => { for (let i = 1; i <= 6; i++) desktop.apps.get('chat').client.send('picture ' + i, image); }, heavy);
    await hears(ann, 'Ann: picture 6');
    await enterRoom(ben, 'Ben', code);
    await until(ben, () => document.querySelectorAll('#messages .chat-image').length === 5);
    assert.deepEqual(await log(ben), [1, 2, 3, 4, 5, 6].map((i) => 'Ann: picture ' + i));
    assert.equal(await ben.textContent('#messages > div:first-child .system-msg'), 'This picture is no longer available.');
});

test('mistakes in the lobby are explained where they are made', async (t) => {
    const { page } = await visit(t);
    await open(page, 'chat');
    await page.click('#btn-create');
    assert.equal(await page.textContent('#lobby-error'), 'Enter a username first');
    await page.fill('#lobby-username', 'Ann!');
    await page.click('#btn-create');
    assert.match(await page.textContent('#lobby-error'), /letters, numbers/);
    await page.fill('#lobby-username', 'Ann');
    await page.fill('#lobby-code', 'ab');
    await page.click('#btn-join');
    assert.match(await page.textContent('#lobby-error'), /Room codes are 6 characters/);
    await page.fill('#lobby-code', 'ABCDEF');
    await page.click('#btn-join');
    assert.equal(await (await page.waitForSelector('.error-dialog-text')).textContent(), 'Room not found');
    assert.equal(await page.isEnabled('#btn-join'), true);
});

test('a conversation is at its end after being minimised, turned or resized, but stays where a reader has scrolled to', async (t) => {
    const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t)]);
    const code = await enterRoom(ann, 'Ann');
    await enterRoom(ben, 'Ben', code);
    const lines = async (what, count) => { for (let i = 0; i < count; i++) await say(ben, `${what} ${i}`); await hears(ann, `Ben: ${what} ${count - 1}`); };
    const distance = () => ann.evaluate(() => { const el = document.getElementById('messages'); return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight); });
    await lines('before', 20);
    await ann.click('#chat-window [data-action="minimize"]');
    await ann.waitForSelector('#explorer-window:not([hidden])');
    await lines('meanwhile', 12);
    await open(ann, 'chat');
    await until(ann, () => { const el = document.getElementById('messages'); return el.clientHeight && el.scrollHeight - el.scrollTop - el.clientHeight < 2; });
    await ann.setViewportSize({ width: 640, height: 360 });
    await until(ann, () => { const el = document.getElementById('messages'); return el.scrollHeight - el.scrollTop - el.clientHeight < 2; });
    await ann.evaluate(() => { document.getElementById('messages').scrollTop = 40; });
    await ann.waitForTimeout(100);
    await lines('later', 3);
    assert.ok(await distance() > 200);
});

test('someone who has read back to the start follows again where there is nothing to scroll', async (t) => {
    const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t)]);
    const chatter = async (count) => { for (let i = 0; i < count; i++) await say(ben, `line ${i}`); await hears(ann, `Ben: line ${count - 1}`); };
    const atEnd = () => until(ann, () => { const el = document.getElementById('messages'); return el.scrollHeight > el.clientHeight && el.scrollHeight - el.scrollTop - el.clientHeight < 2; });
    await enterRoom(ben, 'Ben', await enterRoom(ann, 'Ann'));
    await chatter(20);
    await ann.evaluate(() => { document.getElementById('messages').scrollTop = 0; });
    await ann.waitForTimeout(100);
    await ann.click('#chat-window [data-action="maximize"]');   // now all of it fits
    await until(ann, () => { const el = document.getElementById('messages'); return el.scrollHeight <= el.clientHeight; });
    await chatter(25);
    await atEnd();

    await ann.evaluate(() => { document.getElementById('messages').scrollTop = 0; });
    await ann.waitForTimeout(100);
    for (const page of [ann, ben]) {
        await page.click('#chat-window [data-action="close"]');
        await page.waitForSelector('#explorer-window:not([hidden])');
    }
    await enterRoom(ben, 'Ben', await enterRoom(ann, 'Ann'));
    await chatter(60);
    await atEnd();
});

test('someone reading further up stays there when the window grows and shrinks, and when it is away for a while', async (t) => {
    const [{ page: ann }, { page: ben }] = await Promise.all([visit(t), visit(t)]);
    await enterRoom(ben, 'Ben', await enterRoom(ann, 'Ann'));
    for (let i = 0; i < 40; i++) await say(ben, `line ${i}`);
    await hears(ann, 'Ben: line 39');
    const place = () => ann.evaluate(() => { const el = document.getElementById('messages'); return { top: Math.round(el.scrollTop), left: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) }; });
    await ann.evaluate(() => { const el = document.getElementById('messages'); el.scrollTop = el.scrollHeight - el.clientHeight - 150; });
    await ann.waitForTimeout(100);
    await ann.click('#chat-window [data-action="maximize"]');   // the end comes into view
    await until(ann, () => { const el = document.getElementById('messages'); return el.scrollHeight - el.scrollTop - el.clientHeight < 80; });
    await ann.waitForTimeout(100);
    await ann.click('#chat-window [data-action="maximize"]');
    await until(ann, () => { const el = document.getElementById('messages'); return el.scrollHeight - el.scrollTop - el.clientHeight > 80; });
    const before = await place();
    await say(ben, 'one more');
    await hears(ann, 'Ben: one more');
    assert.equal((await place()).top, before.top);
    await ann.click('#chat-window [data-action="minimize"]');
    await ann.waitForSelector('#explorer-window:not([hidden])');
    await say(ben, 'and another');
    await open(ann, 'chat');
    await hears(ann, 'Ben: and another');
    assert.equal((await place()).top, before.top);

    await ann.evaluate(() => { document.getElementById('messages').scrollTop = 0; });   // in one go, as with the Home key
    await ann.waitForTimeout(100);
    await say(ben, 'the last one');
    await hears(ann, 'Ben: the last one');
    assert.equal((await place()).top, 0);
});

test('waiting messages stay faded when another one joins them, also with reduced motion', async (t) => {
    const { page } = await visit(t, { reducedMotion: 'reduce' });
    await enterRoom(page, 'Ann');
    await page.evaluate(() => { desktop.apps.get('chat').client._link.send = () => true; });   // sent, and never confirmed
    const look = () => page.$$eval('.unsent-messages > div', (list) => list.map((el) => Number(getComputedStyle(el).opacity).toFixed(2)));
    await say(page, 'one');
    assert.deepEqual(await look(), ['1.00'], 'not at once: most messages are confirmed in a moment');
    await page.waitForTimeout(600);
    assert.deepEqual(await look(), ['0.55']);
    await say(page, 'two');
    assert.deepEqual(await look(), ['0.55', '1.00']);
});
