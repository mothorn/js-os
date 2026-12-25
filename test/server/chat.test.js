'use strict';

const { startApp, connect, jpeg } = require('../helpers');
const { test, describe, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../lib/config');
const wire = require('../../lib/wire');

let app;
before(async (t) => { app = await startApp(t); });
beforeEach(() => app.app.limiter.buckets.clear());   // every client here has the same address, so the tests would share one budget
const open = () => connect(app.ws + '/ws/chat');
let nextId = 0;
const id = () => 'message-id-' + String(nextId++).padStart(4, '0');

async function createRoom(username = 'Alice') {
    const client = await open();
    client.send({ type: 'create', username, v: 2 });
    const joined = await client.next('joined');
    return { client, joined, code: joined.code };
}
async function joinRoom(code, username = 'Bob', extra = { v: 2 }) {
    const client = await open();
    client.send({ type: 'join', username, code, ...extra });
    return { client, joined: await client.next('joined') };
}
const resetLimits = () => app.app.limiter.buckets.clear();

describe('rooms', () => {
    test('create, join, talk', async () => {
        const { client: alice, joined, code } = await createRoom();
        assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
        assert.equal(joined.username, 'Alice');
        assert.equal(joined.protocol, 2);
        assert.deepEqual(joined.history, []);
        assert.deepEqual(joined.users, ['Alice']);

        const { client: bob, joined: bobJoined } = await joinRoom(code.toLowerCase());
        assert.deepEqual(bobJoined.users, ['Alice', 'Bob']);
        assert.equal((await alice.next('system')).message, 'Bob joined the room');
        assert.deepEqual((await alice.next('users')).users, ['Alice', 'Bob']);

        const messageId = id();
        bob.send({ type: 'message', id: messageId, message: '  hello <b>there</b>  ' });
        for (const client of [alice, bob]) {
            const message = await client.next('message');
            assert.equal(message.id, messageId);
            assert.equal(message.username, 'Bob');
            assert.equal(message.message, 'hello <b>there</b>', 'trimmed, otherwise left alone: the page escapes it');
        }
        bob.close();
        assert.equal((await alice.next('system')).message, 'Bob left the room');
        assert.deepEqual((await alice.next('users')).users, ['Alice']);
        alice.close();
    });

    test('bad names, bad codes and strange messages are refused without harm', async () => {
        const client = await open();
        for (const username of ['', '   ', 'x'.repeat(21), '<script>', 'a\nb', null, 7, { toString: 'x' }]) {
            client.send({ type: 'create', username });
            assert.match((await client.next('error')).message, /Username/);
        }
        for (const code of ['IIIIII', 'ABC-23', 'ABC', '', null, 123456]) {
            client.send({ type: 'join', username: 'Eve', code });
            assert.match((await client.next('error')).message, /Room codes are/);
        }
        for (const type of ['nope', '__proto__', 'constructor', 'toString', 5, null]) {
            client.send({ type });
            assert.equal((await client.next('error')).message, 'Unknown message type');
        }
        for (const text of ['not json', '[]', 'null', '"text"', '5']) {
            client.ws.send(text);
            await client.next('error');
        }
        resetLimits();
        client.send({ type: 'message', message: 'hi' });
        assert.equal((await client.next('error')).message, 'Join a room first');
        client.send({ type: 'create', username: 'Fine', v: 2 });
        await client.next('joined');
        client.send({ type: 'create', username: 'Fine', v: 2 });
        assert.match((await client.next('error')).message, /already in a room/);
        client.close();
    });

    test('spaces neither make two names of one nor fill the memory', async () => {
        const { client: alice, code } = await createRoom('John Smith');
        const other = await open();
        other.send({ type: 'join', username: ' John   Smith ', code, v: 2 });
        assert.equal((await other.next('error')).code, 'name-taken');
        const padding = ' '.repeat(500_000);   // JavaScript would keep all of it for as long as the word is in use
        other.send({ type: 'join', username: 'Eve' + padding, code, v: 2 });
        assert.match((await other.next('error')).message, /1-20 characters/);
        alice.send({ type: 'message', id: id(), message: 'hello' + padding });
        assert.match((await alice.next('error')).message, /too long/);
        for (const client of [alice, other]) client.close();
    });

    test('room codes cannot be guessed at speed, not even over many connections', async () => {
        const client = await open();
        for (let i = 0; i < config.limits.maxFailedJoins; i++) {
            client.send({ type: 'join', username: 'Eve', code: 'ABCDE' + (2 + i), v: 2 });
            const error = await client.next('error');
            assert.equal(error.message, 'Room not found');
            assert.equal(error.code, 'not-found');
        }
        assert.equal(await client.closed, 1008);

        const { client: alice, joined, code } = await createRoom();
        app.app.limiter.buckets.get('127.0.0.1:guess').tokens = 12;
        let tried = 0;
        const another = async () => {
            const eve = await open();
            const answers = [];
            for (let i = 0; i < 7; i++) { eve.send({ type: 'join', username: 'Eve', code: 'ABCDE' + 'FGHJKLMNPQRSTU'[tried++], v: 2 }); answers.push((await eve.next('error')).message); }
            eve.close();
            return answers;
        };
        const answers = [...await another(), ...await another()];
        assert.equal(answers.filter((text) => text === 'Room not found').length, 12);
        assert.match(answers.at(-1), /Too many wrong room codes/);
        const eve = await open();
        for (const session of [undefined, 'not-the-right-one']) {
            eve.send({ type: 'join', username: 'Alice', code, session, v: 2 });
            const answer = await eve.next('error');
            assert.match(answer.message, /Too many wrong room codes/, 'then even a right one tells the guesser nothing');
            assert.equal(answer.code, 'slow-down');
        }
        eve.close();
        alice.ws.terminate();
        const back = await open();
        back.send({ type: 'join', username: 'Alice', code, session: joined.session, v: 2 });
        assert.equal((await back.next('joined')).code, code, 'but someone with a seat in the room gets back to it');
        back.close();
        resetLimits();
    });

    test('asking for the same room again and again, as everybody does after a restart, costs nobody anything', async () => {
        for (let i = 0; i < 12; i++) {
            const client = await open();
            for (let j = 0; j < 7; j++) { client.send({ type: 'join', username: 'Ann', code: 'ZZZZZZ', v: 2 }); assert.equal((await client.next('error')).code, 'not-found'); }
            client.close();
            for (const other of ['conn', 'ws']) app.app.limiter.buckets.delete('127.0.0.1:' + other);
        }
        assert.ok(app.app.limiter.buckets.get('127.0.0.1:guess').tokens >= config.limits.rate.guess.max - 1);
    });
});

describe('messages', () => {
    test('a message sent twice appears once', async () => {
        const { client: alice, code } = await createRoom();
        const { client: bob } = await joinRoom(code);
        const messageId = id();
        alice.send({ type: 'message', id: messageId, message: 'once' });
        alice.send({ type: 'message', id: messageId, message: 'once' });
        await alice.next('message');
        assert.equal((await alice.next()).type, 'duplicate');
        const seen = await bob.settle();
        assert.equal(seen.filter((msg) => msg.type === 'message').length, 1);
        alice.close(); bob.close();
    });

    test('a resend is recognised even after the message has left the history', async () => {
        const { client: alice } = await createRoom();
        const first = id();
        alice.send({ type: 'message', id: first, message: 'first' });
        await alice.next('message');
        for (let i = 0; i < config.limits.historyCap + 5; i++) {
            alice.send({ type: 'message', id: id(), message: 'filler ' + i });
            await alice.next('message');
            if (i % 25 === 0) resetLimits();
        }
        alice.send({ type: 'message', id: first, message: 'first' });
        assert.deepEqual(await alice.next(), { type: 'duplicate', id: first });
        alice.close();
    });

    test('a refused message is named in the refusal', async () => {
        const { client: alice } = await createRoom();
        const long = id();
        alice.send({ type: 'message', id: long, message: 'x'.repeat(config.limits.maxMsgChars + 1) });
        assert.deepEqual(await alice.next('error'), { type: 'error', id: long, message: `Message too long (max ${config.limits.maxMsgChars} characters)` });
        for (const image of ['data:image/svg+xml;base64,PHN2Zz4=', 'https://example.com/x.png', 'data:image/png;base64,"onerror="x', 5, {}, jpeg(config.limits.maxImageBytes + 1)]) {
            const messageId = id();
            alice.send({ type: 'message', id: messageId, message: '', image });
            const error = await alice.next('error');
            assert.equal(error.id, messageId);
            assert.match(error.message, /image/i);
        }
        alice.close();
    });

    test('messages sent too fast are put off together, so that they stay in order', async () => {
        const { client: alice, code } = await createRoom();
        const { client: bob } = await joinRoom(code, 'Bob');
        const bucket = () => { app.app.limiter.available('127.0.0.1', 'ws'); return app.app.limiter.buckets.get('127.0.0.1:ws'); };
        const [a, b] = ['aaaaaaaa', 'bbbbbbbb'].map((id) => ({ type: 'message', id, message: id }));
        bucket().tokens = -1;
        alice.send(a);
        assert.deepEqual(await alice.next('error'), { type: 'error', code: 'slow-down', id: a.id, message: "Slow down! You're sending messages too fast." });
        bucket().tokens = 10;   // there is room again by the time the second one arrives
        alice.send(b);
        assert.equal((await alice.next('error')).id, b.id);
        await alice.settle();   // everything else is served meanwhile
        await new Promise((resolve) => setTimeout(resolve, 1050));
        alice.send(a);
        alice.send(b);
        assert.equal((await bob.next('message')).id, a.id);
        assert.equal((await bob.next('message')).id, b.id);
        bucket().tokens = -1;
        bob.send({ type: 'get-image', ts: 1 });
        assert.deepEqual(await bob.next('image'), { type: 'image', ts: 1, later: true });
        alice.close(); bob.close();
    });

    test('too many pictures at once are put off, not refused', async () => {
        const { client: alice } = await createRoom();
        const burst = config.limits.rate.image.max;
        for (let i = 0; i <= burst; i++) alice.send({ type: 'message', id: id(), message: '', image: jpeg(200) });
        const remark = id();
        alice.send({ type: 'message', id: remark, message: 'about the last one' });
        for (let i = 0; i < burst; i++) await alice.next('message');
        assert.equal((await alice.next('error')).code, 'slow-down');
        const after = await alice.next('error');
        assert.deepEqual([after.code, after.id], ['slow-down', remark], 'what was written under it stays under it');
        alice.close();
    });

    test('the history is bounded by count and size', async () => {
        const { client: alice, code } = await createRoom();
        for (let i = 0; i < 6; i++) alice.send({ type: 'message', id: id(), message: 'picture ' + i, image: jpeg(790 * 1024) });
        for (let i = 0; i < 6; i++) await alice.next('message', 10000);
        const { client: bob, joined } = await joinRoom(code);
        assert.deepEqual(joined.history.map((message) => message.message), ['picture 0', 'picture 1', 'picture 2', 'picture 3', 'picture 4', 'picture 5']);
        assert.deepEqual(joined.history.map((message) => message.imageBytes > 0), [false, true, true, true, true, true], 'the oldest picture made way, not what was written with it');
        assert.equal(joined.history[0].imageBytes, 0, 'and that there was one can still be seen');
        alice.close(); bob.close();
    });
});

describe('pictures travel apart from messages', () => {
    test('a message announces its picture; whoever wants it asks', async () => {
        const { client: alice, code } = await createRoom();
        const { client: bob } = await joinRoom(code);
        const image = jpeg(5000);
        alice.send({ type: 'message', id: id(), message: 'look', image });
        const announced = await bob.next('message');
        assert.equal(announced.image, undefined);
        assert.equal(announced.imageBytes, image.length);
        bob.send({ type: 'get-image', ts: announced.ts });
        assert.deepEqual(await bob.next('image'), { type: 'image', ts: announced.ts, image });
        bob.send({ type: 'get-image', ts: 12345 });
        assert.deepEqual(await bob.next('image'), { type: 'image', ts: 12345, image: null });
        const { client: carol, joined } = await joinRoom(code, 'Carol');
        assert.equal(joined.history[0].imageBytes, image.length);
        assert.ok(JSON.stringify(joined).length < 1000, 'joining costs next to nothing');
        for (const client of [alice, bob, carol]) client.close();
    });

    test('pictures cannot be fetched from outside the room', async () => {
        const { client: alice } = await createRoom();
        alice.send({ type: 'message', id: id(), message: '', image: jpeg(300) });
        const { ts } = await alice.next('message');
        const eve = await open();
        eve.send({ type: 'get-image', ts });
        assert.deepEqual(await eve.settle(), []);
        const { client: other } = await createRoom('Mallory');
        other.send({ type: 'get-image', ts });
        assert.equal((await other.next('image')).image, null);
        for (const client of [alice, eve, other]) client.close();
    });

    test('a page from before this protocol still gets them inside the messages', async () => {
        const { client: alice, code } = await createRoom();
        const { client: old, joined } = await joinRoom(code, 'Oldie', {});
        assert.equal(joined.protocol, undefined);
        const image = jpeg(5000);
        alice.send({ type: 'message', id: id(), message: 'look', image });
        assert.equal((await old.next('message')).image, image);
        const big = jpeg(700 * 1024);
        for (let i = 0; i < 3; i++) {   // one after the other: with two of them still on their way, it would be let go as too slow
            alice.send({ type: 'message', id: id(), message: 'big', image: big });
            await old.next('message', 10000);
        }
        const { client: older, joined: replay } = await joinRoom(code, 'Older', {});
        assert.equal(replay.history.length, 4);
        assert.ok(JSON.stringify(replay).length < wire.MAX_BACKLOG_BYTES, 'or the next broadcast would throw it out again');
        assert.equal(replay.history.at(-1).image, big, 'the newest one is there');
        for (const client of [alice, old, older]) client.close();
    });
});

describe('coming back', () => {
    test('a lost connection is not announced, and the member catches up on what it missed', async () => {
        const { client: alice, code } = await createRoom();
        const { client: bob, joined } = await joinRoom(code);
        alice.send({ type: 'message', id: id(), message: 'before' });
        const { ts } = await bob.next('message');
        await alice.settle();
        bob.ws.terminate();
        await bob.closed;
        alice.send({ type: 'message', id: id(), message: 'meanwhile' });
        await alice.next('message');
        const { client: back, joined: again } = await joinRoom(code, 'Bob', { v: 2, session: joined.session, after: ts });
        assert.deepEqual(again.history.map((message) => message.message), ['meanwhile']);
        assert.deepEqual(again.users.sort(), ['Alice', 'Bob']);
        assert.deepEqual(await alice.settle(), [], 'nobody left, nobody joined');
        alice.close(); back.close();
    });

    test('a name in use cannot be taken by someone else, not even while its owner is reconnecting', async () => {
        const { client: alice, code, joined } = await createRoom();
        const eve = await open();
        const take = async (extra) => { eve.send({ type: 'join', username: 'alice', code, v: 2, ...extra }); return eve.next('error'); };
        assert.equal((await take({})).code, 'name-taken');
        alice.ws.terminate();
        await alice.closed;
        assert.equal((await take({})).code, 'name-taken');
        assert.equal((await take({ session: 'guessed' })).code, 'name-taken');
        const { client: back } = await joinRoom(code, 'Alice', { v: 2, session: joined.session });
        eve.close(); back.close();
    });

    test('the owner can take its own seat back from a connection the server still thinks is alive', async () => {
        const { client: alice, code, joined } = await createRoom();
        const { client: again } = await joinRoom(code, 'Alice', { v: 2, session: joined.session });
        assert.equal(await alice.closed, 1006);
        assert.deepEqual((await again.settle()).filter((msg) => msg.type === 'system'), []);
        again.close();
    });
});

test('someone who stops reading is let go before their backlog fills the memory', async () => {
    const { client: alice, code } = await createRoom();
    const { client: slow } = await joinRoom(code, 'Slow', {});
    slow.ws._socket.pause();
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) {
        if (i % 5 === 0) resetLimits();
        alice.send({ type: 'message', id: id(), message: '', image: jpeg(790 * 1024) });
        const seen = await alice.next('message', 10000);
        assert.ok(seen);
        gone = [...app.app.chat.rooms.rooms.get(code).clients].some((client) => client.username === 'Slow' && client.readyState !== 1);
    }
    assert.ok(gone);
    slow.ws._socket.resume();
    alice.close();
});
