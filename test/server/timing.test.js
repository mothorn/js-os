'use strict';

// Heartbeats, held seats and empty rooms, with the clock in the test's hands. The sockets are real.

const { mock, test, before } = require('node:test');
mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.now() });

const { connect } = require('../helpers');
const { createApp } = require('../../lib/app');
const { once } = require('node:events');
const { setImmediate: turn } = require('node:timers/promises');
const assert = require('node:assert/strict');
const config = require('../../lib/config');

const { heartbeatMs, seatHoldMs, emptyRoomGraceMs } = config.limits;
let app;
let url;
before(async (t) => {
    app = createApp();
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    url = 'ws://127.0.0.1:' + app.server.address().port;
    t.after(async () => { const closed = app.close(); await quiet(); mock.timers.tick(10_000); await closed; });
});

// Lets everything already on its way over the loopback arrive.
async function quiet() { for (let i = 0; i < 50; i++) await turn(); }
async function pass(ms, step = 1000) {
    for (let left = ms; left > 0; left -= step) { mock.timers.tick(Math.min(step, left)); await quiet(); }
}
const seats = (code) => { const room = app.chat.rooms.rooms.get(code); return room ? [...room.clients].map((client) => client.username) : null; };

async function room() {
    const alice = await connect(url + '/ws/chat');
    alice.send({ type: 'create', username: 'Alice', v: 2 });
    await quiet();
    const joined = alice.pending().find((msg) => msg.type === 'joined');
    return { alice, joined, code: joined.code };
}
async function join(code, username, options) {
    const client = await connect(url + '/ws/chat', options);
    client.send({ type: 'join', username, code, v: 2 });
    await quiet();
    return { client, joined: client.pending().find((msg) => msg.type === 'joined') };
}

test('a client that answers pings stays; one that goes silent is dropped after two misses', async () => {
    const { alice, code } = await room();
    const { client: ghost } = await join(code, 'Ghost', { autoPong: false });
    await pass(heartbeatMs * 6);
    assert.equal(alice.ws.readyState, 1);
    assert.equal(ghost.ws.readyState, 3);
    assert.deepEqual(seats(code), ['Alice'], 'and its seat is not held: it has been given up on');
    assert.ok(alice.pending().some((msg) => msg.message === 'Ghost left the room'));
    alice.close();
    await quiet();
});

test('a slow client that is still receiving gets the time its data needs', async () => {
    const { alice, code } = await room();
    const { client: slow } = await join(code, 'Slow', { autoPong: false });
    // As after 700 KB written ahead of the ping: at the slowest speed we wait for, three minutes' worth.
    const seat = [...app.chat.rooms.rooms.get(code).clients].find((client) => client.username === 'Slow');
    seat.link.delivered -= 700 * 1024;
    await pass(heartbeatMs * 8);
    assert.equal(slow.ws.readyState, 1, 'two minutes without an answer');
    const eve = await connect(url + '/ws/chat');
    eve.send({ type: 'join', username: 'Slow', code, v: 2 });
    await quiet();
    assert.equal(eve.pending().at(-1).code, 'name-taken', 'being slow is no reason to lose one\'s name to somebody else');
    eve.close();
    await pass(heartbeatMs * 8);
    assert.equal(slow.ws.readyState, 3, 'but not forever');
    alice.close();
    await quiet();
});

test('a client that is still uploading is alive', async () => {
    const { alice, code } = await room();
    const { client: busy } = await join(code, 'Busy', { autoPong: false });
    for (let i = 0; i < 8; i++) {
        busy.send({ type: 'ping' });   // stands for bytes arriving; the pings of the heartbeat stay unanswered
        await pass(heartbeatMs);
    }
    assert.equal(busy.ws.readyState, 1);
    busy.close(); alice.close();
    await quiet();
});

test('a held seat is given up in the end, and a goodbye is taken at its word', async () => {
    const { alice, code } = await room();
    const { client: bob } = await join(code, 'Bob');
    alice.pending();
    bob.ws.terminate();
    await quiet();
    assert.deepEqual(seats(code), ['Alice', 'Bob']);
    await pass(seatHoldMs - 1000);
    assert.deepEqual(alice.pending().filter((msg) => msg.type !== 'pong'), []);
    await pass(2000);
    assert.deepEqual(seats(code), ['Alice']);
    assert.ok(alice.pending().some((msg) => msg.message === 'Bob left the room'));

    const { client: cat } = await join(code, 'Cat');
    alice.pending();
    cat.close(1001);   // what a browser sends when the page is closed or left
    await quiet();
    assert.deepEqual(seats(code), ['Alice']);
    alice.close();
    await quiet();
});

test('an empty room waits for its people for a while, then its code is free again', async () => {
    const { alice, joined, code } = await room();
    alice.ws.terminate();
    await quiet();
    await pass(emptyRoomGraceMs, 5000);
    const { client: back, joined: again } = await join(code, 'Alice');
    assert.ok(again, 'the seat was given up, the room was not');
    assert.notEqual(again.session, joined.session);
    back.close();
    await quiet();
    await pass(emptyRoomGraceMs + 2000, 5000);
    assert.equal(app.chat.rooms.rooms.has(code), false);
    assert.equal((await join(code, 'Alice')).joined, undefined);
});
