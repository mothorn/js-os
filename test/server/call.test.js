'use strict';

const { startApp, connect } = require('../helpers');
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../lib/config');

let app;
before(async (t) => { app = await startApp(t); });
beforeEach(() => app.app.limiter.buckets.clear());   // every client here has the same address, so the tests would share one budget
const open = () => connect(app.ws + '/ws/call');

async function createCall(username = 'Ann') {
    const client = await open();
    client.send({ type: 'create-call', username });
    return { client, joined: await client.next('call-joined') };
}
async function joinCall(code, username, session) {
    const client = await open();
    client.send({ type: 'join-call', username, code, session });
    return { client, joined: await client.next('call-joined') };
}
const types = (messages) => messages.map((msg) => msg.type);
const offer = (sdp = 'v=0') => ({ sdp: { type: 'offer', sdp } });

test('a newcomer learns who is there, and they learn about the newcomer', async () => {
    const { client: ann, joined } = await createCall();
    assert.equal(joined.peers.length, 0);
    assert.equal(joined.resumed, false);
    assert.equal(joined.protocol, 2);
    assert.ok(joined.iceServers[0].urls[0].startsWith('stun:'));
    const { client: ben, joined: benJoined } = await joinCall(joined.code, 'Ben');
    assert.deepEqual(benJoined.peers, [{ peerId: joined.peerId, username: 'Ann', muted: false, away: false }]);
    assert.equal((await ann.next('peer-joined')).peerId, benJoined.peerId);

    ben.send({ type: 'mute', muted: true });
    await ann.next('call-users');
    assert.deepEqual((await ann.next('call-users')).users.map((user) => [user.username, user.muted]), [['Ann', false], ['Ben', true]]);

    ben.close();
    assert.equal((await ann.next('peer-left')).peerId, benJoined.peerId);
    ann.close();
});

test('signals reach the peer they are for, stripped to what a signal is', async () => {
    const { client: ann, joined } = await createCall();
    const { client: ben, joined: benJoined } = await joinCall(joined.code, 'Ben');
    const { client: cat } = await joinCall(joined.code, 'Cat');
    await Promise.all([ann.settle(), ben.settle(), cat.settle()]);
    const to = joined.peerId;
    ben.send({ type: 'signal', to, signal: { ...offer(), fresh: true, extra: 'x', __proto__: { a: 1 } } });
    assert.deepEqual(await ann.next('signal'), { type: 'signal', from: benJoined.peerId, signal: { sdp: { type: 'offer', sdp: 'v=0' }, fresh: true } });
    ben.send({ type: 'signal', to, signal: { candidate: { candidate: 'candidate:1', sdpMid: '0' } } });
    assert.deepEqual((await ann.next('signal')).signal, { candidate: { candidate: 'candidate:1', sdpMid: '0' } });
    for (const signal of [null, 5, {}, { sdp: 'text' }, { sdp: { type: 'rollback', sdp: '' } }, { sdp: { type: 'offer' } }, { candidate: 'text' },
        offer('x'.repeat(config.limits.maxSdpBytes + 1)), { candidate: { candidate: 'x'.repeat(config.limits.maxCandidateBytes) } }]) {
        ben.send({ type: 'signal', to, signal });
    }
    ben.send({ type: 'signal', to: 'someone-else', signal: offer() });
    assert.deepEqual(await ben.settle(), []);
    assert.deepEqual(await ann.settle(), []);
    assert.deepEqual(await cat.settle(), [], 'nobody else hears any of it');
    for (const client of [ann, ben, cat]) client.close();
});

test('nobody can bury another browser in new connections', async () => {
    const { client: ann, joined } = await createCall();
    const { client: eve } = await joinCall(joined.code, 'Eve');
    await ann.settle();
    const { max } = config.limits.rate.offer;
    for (let i = 0; i < max + 50; i++) eve.send({ type: 'signal', to: joined.peerId, signal: { ...offer(), fresh: true } });
    await eve.settle();
    const received = (await ann.settle()).filter((msg) => msg.type === 'signal').length;
    assert.ok(received >= max && received <= max + 5, String(received));

    // Everybody at a school has the same address. What one of them does to another is not the others' business.
    const { client: cat, joined: other } = await createCall('Cat');
    const { client: dan } = await joinCall(other.code, 'Dan');
    await cat.settle();
    dan.send({ type: 'signal', to: other.peerId, signal: { ...offer(), fresh: true } });
    assert.equal((await cat.next('signal')).signal.sdp.type, 'offer');
    for (const client of [ann, eve, cat, dan]) client.close();
});

test('a member whose connection breaks resumes as the same peer, unnoticed by the others', async () => {
    const { client: ann, joined } = await createCall();
    const { client: ben, joined: benJoined } = await joinCall(joined.code, 'Ben');
    ben.send({ type: 'mute', muted: true });
    await ben.settle();
    await ann.settle();
    ben.ws.terminate();
    await ben.closed;

    // Someone who arrives meanwhile is told that Ben cannot be reached just now.
    const { client: cat, joined: catJoined } = await joinCall(joined.code, 'Cat');
    assert.deepEqual(catJoined.peers.map((peer) => [peer.username, peer.away]), [['Ann', false], ['Ben', true]]);

    const { client: back, joined: again } = await joinCall(joined.code, 'Ben', benJoined.session);
    assert.equal(again.resumed, true);
    assert.equal(again.peerId, benJoined.peerId);
    assert.deepEqual(again.peers.map((peer) => peer.username).sort(), ['Ann', 'Cat']);
    const heard = await ann.settle();
    assert.ok(!types(heard).includes('peer-left'));
    assert.equal(heard.filter((msg) => msg.type === 'peer-joined').length, 1, 'only Cat');
    assert.equal(heard.at(-1).users.find((user) => user.username === 'Ben').muted, true, 'still muted');

    cat.send({ type: 'signal', to: benJoined.peerId, signal: offer() });
    assert.equal((await back.next('signal')).from, catJoined.peerId, 'signals find the new connection');
    for (const client of [ann, cat, back]) client.close();
});

test('a page that gave up on its connection keeps its seat too; one that leaves does not', async () => {
    const { client: ann, joined } = await createCall();
    const { client: ben, joined: benJoined } = await joinCall(joined.code, 'Ben');
    await ann.settle();
    ben.close(4000);
    await ben.closed;
    const { client: back, joined: again } = await joinCall(joined.code, 'Ben', benJoined.session);
    assert.equal(again.resumed, true);
    assert.ok(!types(await ann.settle()).includes('peer-left'));
    back.close();
    assert.equal((await ann.next('peer-left')).peerId, benJoined.peerId);
    ann.close();
});

test('a seat can also be resumed before the server has noticed the old connection is dead', async () => {
    const { client: ann, joined } = await createCall();
    const { client: ben, joined: benJoined } = await joinCall(joined.code, 'Ben');
    await ann.settle();
    const { client: back, joined: again } = await joinCall(joined.code, 'Ben', benJoined.session);
    assert.equal(again.resumed, true);
    assert.equal(await ben.closed, 1006);
    assert.ok(!types(await ann.settle()).some((type) => type.startsWith('peer-')));
    ann.close(); back.close();
});

test('nobody else can take the seat, and a full call stays full', async () => {
    const { client: ann, joined } = await createCall();
    const eve = await open();
    eve.send({ type: 'join-call', username: 'Ann', code: joined.code, session: 'guess' });
    assert.equal((await eve.next('error')).code, 'name-taken');
    const others = [];
    for (let i = 1; i < config.limits.maxCallPeers; i++) others.push((await joinCall(joined.code, 'Peer ' + i)).client);
    eve.send({ type: 'join-call', username: 'Eve', code: joined.code });
    assert.match((await eve.next('error')).message, /full/);
    for (const client of [ann, eve, ...others]) client.close();
});

test('a peer that stops reading cannot be used to fill the server with signals', async () => {
    const { client: ann, joined } = await createCall();
    const { client: ben, joined: benJoined } = await joinCall(joined.code, 'Ben');
    await ann.settle();
    ben.ws._socket.pause();
    const big = offer('x'.repeat(60 * 1024));
    let left = null;
    for (let i = 0; i < 40 && !left; i++) {
        app.app.limiter.buckets.clear();
        for (let j = 0; j < 20; j++) ann.send({ type: 'signal', to: benJoined.peerId, signal: big });
        await ann.settle();
        const seat = [...app.app.call.rooms.rooms.get(joined.code).clients].find((client) => client.username === 'Ben');
        assert.ok(seat.bufferedAmount < 2 * 1024 * 1024 + 60 * 1024 * 20);
        if (seat.readyState !== 1) left = seat;
    }
    assert.ok(left, 'the connection was dropped');
    ben.ws._socket.resume();
    ann.close();
});
