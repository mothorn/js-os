'use strict';

// The rooms of a server with little memory: everything they keep counts, and running out is not an option,
// because it would end the process and every room with it.

const v8 = require('node:v8');
const vm = require('node:vm');
v8.getHeapStatistics = () => ({ heap_size_limit: 16 * 1024 * 1024 });
const { startApp, connect, until, jpeg } = require('../helpers');
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../lib/config');
const { RoomRegistry, historyBytes } = require('../../lib/rooms');

let app;
before(async (t) => { app = await startApp(t); });

const LINE = 'ж'.repeat(config.limits.maxMsgChars);   // two bytes each
const roomOf = (code) => app.app.chat.rooms.rooms.get(code);
async function createRoom(username) {
    const client = await connect(app.ws + '/ws/chat');
    client.send({ type: 'create', username, v: 2 });
    const { code } = await client.next('joined');
    return { client, code, room: roomOf(code) };
}
async function say({ client }, message, image) {
    app.app.limiter.buckets.clear();
    client.send({ type: 'message', message, image });
    return client.next('message');
}

test('blanks around a message do not stay in memory with it', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc');
    const rooms = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(createRoom));
    gc();
    const before = process.memoryUsage().heapUsed;
    for (const room of rooms) for (let i = 0; i < 100; i++) await say(room, ' '.repeat(5000) + 'тринадцать букв'.padEnd(4000));
    gc();
    const each = (process.memoryUsage().heapUsed - before) / 500;
    assert.ok(each < 4000, `${Math.round(each)} bytes for a message of 15 letters`);   // 18,000 with them
    for (const { client } of rooms) client.close();
});

test('when all rooms together hold too much, rooms nobody is in make way, then the fullest', async () => {
    const cap = config.limits.totalHistoryBytesCap;
    assert.equal(cap, 4 * 1024 * 1024);
    await until(() => [...app.app.chat.rooms.rooms.values()].every((room) => room.clients.size === 0), 'the earlier rooms are empty');
    const ann = await createRoom('Ann');
    for (let i = 1; i <= 20; i++) await say(ann, 'hello ' + i);
    const crowd = [];
    for (let i = 0; i < 8; i++) {
        crowd.push(await createRoom('Eve'));
        for (let j = 0; j < 40; j++) await say(crowd[i], LINE);
    }
    assert.ok(historyBytes() > cap * 0.9 && historyBytes() <= cap, String(historyBytes()));
    const sizes = crowd.map(({ room }) => room.historyBytes);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) < 3 * 2 * LINE.length, 'the crowd shares what there is: ' + sizes);
    assert.equal(ann.room.messages.length, 20, 'and does not cost anybody else a word');

    const image = jpeg(300_000);
    const { ts } = await say(ann, 'look', image);
    await say(crowd[0], LINE);
    ann.client.send({ type: 'get-image', ts });
    assert.equal((await ann.client.next('image')).image, image, 'nor their pictures');

    crowd[7].client.close();
    await until(() => crowd[7].room.clients.size === 0, 'the last of the crowd has gone');
    const others = crowd.slice(0, 7).map(({ room }) => room.messages.length);
    for (let i = 0; i < 5; i++) await say(ann, LINE);
    assert.deepEqual(crowd.slice(0, 7).map(({ room }) => room.messages.length), others);
    assert.ok(historyBytes() <= cap);
    for (const { client } of [ann, ...crowd]) client.close();
});

test('a picture there is no memory for is refused, and costs nobody anything', async () => {
    const cap = config.limits.totalHistoryBytesCap;
    const [ann, pat] = [await createRoom('Ann'), await createRoom('Pat')];
    const older = jpeg(50_000);
    const { ts } = await say(ann, 'an older one', older);
    for (let i = 1; i <= 20; i++) for (const room of [ann, pat]) await say(room, 'hello ' + i);
    const others = [];
    for (let i = 0; i < 40; i++) {
        others.push(await createRoom('Eve'));
        for (let j = 0; j < 6; j++) await say(others[i], LINE);
    }
    pat.client.close();   // back in a moment
    await until(() => pat.room.clients.size === 0, 'Pat has gone');
    const held = historyBytes();
    assert.ok(held > cap * 0.9);
    app.app.limiter.buckets.clear();
    ann.client.send({ type: 'message', id: 'a-picture', message: 'look', image: jpeg(300_000) });
    const refusal = await ann.client.next('error');
    assert.deepEqual([refusal.id, refusal.message], ['a-picture', 'The server cannot take more pictures right now. Try again later.']);
    assert.equal(historyBytes(), held);
    assert.deepEqual([ann, pat].map(({ room }) => room.messages.length), [21, 20]);
    ann.client.send({ type: 'get-image', ts });
    assert.equal((await ann.client.next('image')).image, older);

    await say(ann, 'one that is no larger than the older one', jpeg(50_000));
    assert.equal(ann.room.messages.length, 22);
    assert.ok(historyBytes() <= cap);
    for (const { client } of [ann, ...others]) client.close();
});

test('pictures never take more than there is, not even if each is a little larger than the one before', async () => {
    const rooms = [];
    const answers = { message: 0, error: 0 };
    await until(() => [...app.app.chat.rooms.rooms.values()].every((room) => room.clients.size === 0), 'the earlier rooms are empty');
    for (let i = 0; i < 30; i++) {
        rooms.push(await createRoom('Eve'));
        app.app.limiter.buckets.clear();
        rooms[i].client.send({ type: 'message', id: 'growing-' + i, message: '', image: jpeg(400_000 + i) });
        answers[(await rooms[i].client.next()).type] += 1;
        assert.ok(historyBytes() <= config.limits.totalHistoryBytesCap, String(historyBytes()));
    }
    assert.deepEqual(answers, { message: 10, error: 20 });
    for (const { client } of rooms) client.close();
});

test('somebody who fills the memory alone is not cut off from the last thing they said', async () => {
    const eve = await createRoom('Eve');
    for (let i = 0; i < 12; i++) {
        const { ts } = await say(eve, '', jpeg(750_000));
        eve.client.send({ type: 'get-image', ts });
        assert.ok((await eve.client.next('image')).image);
    }
    assert.ok(historyBytes() <= config.limits.totalHistoryBytesCap);
    eve.client.close();
});

test('the limit holds and the count is right, whatever people do', () => {
    const cap = config.limits.totalHistoryBytesCap;
    const already = historyBytes();   // what the tests above have left behind
    const registry = new RoomRegistry('chat');
    let seed = 7;
    const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const rooms = [];
    let refused = 0;
    for (let i = 0; i < 6000; i++) {
        const what = random(12);
        const at = rooms.length ? rooms[random(rooms.length)] : null;
        if (!at || what === 0) {
            const member = { held: null, room: null };
            const room = registry.create();
            registry.add(room, member);
            rooms.push({ room, member });
        } else if (what === 1) { if (at.member.room) registry.remove(at.room, at.member); else registry.add(at.room, at.member); }
        else if (what === 2 && !at.member.room) { registry._delete(at.room); rooms.splice(rooms.indexOf(at), 1); }
        else if (at.member.room) {
            const image = what < 5 ? 'x'.repeat(1 + random(4) * 200_000 + i) : null;   // many of them a little larger than the last
            const message = (what % 2 ? 'ж' : 'a').repeat(what < 8 ? random(50) : 3000 + i);
            const before = historyBytes();
            if (!at.room.remember({ message, image, ts: i })) { refused += 1; assert.equal(historyBytes(), before, 'a refusal changes nothing'); }
        }
        assert.ok(historyBytes() <= cap, `${historyBytes()} after ${i} steps`);
    }
    const size = ({ message, image }) => 300 + message.length * (message.includes('ж') ? 2 : 1) + (image ? image.length : 0);
    let total = 0;
    for (const room of registry.rooms.values()) {
        const counted = room.messages.reduce((sum, message) => sum + size(message), 0);
        assert.equal(room.historyBytes, counted);
        total += counted;
    }
    const others = [...app.app.chat.rooms.rooms.values()].reduce((sum, room) => sum + room.historyBytes, 0);
    assert.equal(historyBytes(), total + others);
    assert.ok(refused > 50 && already >= others, String(refused));
    for (const { room, member } of rooms) { if (member.room) registry.remove(room, member); registry._delete(room); }
});
