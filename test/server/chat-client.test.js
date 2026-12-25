'use strict';

// The page's ChatClient against the real server, without a page: what happens when the server is asked
// for more than it gives at once, and how the client decides when to give up.

const { startApp, until, jpeg } = require('../helpers');
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let app;
let clients;   // the classes of public/scripts/clients.js, as the page has them
before(async (t) => {
    app = await startApp(t);
    const quiet = { info() {}, debug() {}, warn() {}, error() {} };
    const context = vm.createContext({
        window: { addEventListener() {}, removeEventListener() {} }, document: { hidden: false, addEventListener() {}, removeEventListener() {} },
        navigator: { onLine: true }, location: { protocol: 'http:', host: '127.0.0.1:' + app.port }, log: quiet, crypto, WebSocket, setTimeout, clearTimeout,
    });
    clients = vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'scripts', 'clients.js'), 'utf8') + '\n({ ChatClient, Date });', context);
    clients.ChatClient.SLOW_DOWN_MS = 1100;   // more than the second for which the server holds messages back
    vm.runInContext('Math.random = () => 0', context);   // the shortest waits
});
beforeEach(() => app.app.limiter.buckets.clear());

function person(t) {
    const client = new clients.ChatClient({ play() {} }, { chatMessage() {} });
    const seen = { joined: [], messages: [], images: [], errors: [], over: null };
    client.onJoined = (info) => { seen.joined.push(info); seen.messages.push(...info.history); };
    client.onMessage = (message) => seen.messages.push(message);
    client.onImage = (ts, image) => seen.images.push(image);
    client.onError = (message) => seen.errors.push(message);
    client.onDisconnect = (reason) => { seen.over = reason; };
    t.after(() => client.disconnect());
    return { client, seen, texts: () => seen.messages.map(({ message }) => message) };
}
async function pair(t) {
    const ann = person(t);
    ann.client.connect('create', 'Ann');
    await until(() => ann.seen.joined.length, 'Ann is in');
    const ben = person(t);
    ben.client.connect('join', 'Ben', ann.client.roomCode);
    await until(() => ben.seen.joined.length, 'Ben is in');
    return { ann, ben, code: ann.client.roomCode };
}
const empty = (kind) => { app.app.limiter.available('127.0.0.1', kind); app.app.limiter.buckets.get('127.0.0.1:' + kind).tokens = 0; };

test('told to slow down, it sends the rest a little later: everything arrives, once and in order', async (t) => {
    const { ann, ben } = await pair(t);
    empty('ws');
    const lines = Array.from({ length: 20 }, (_, i) => 'line ' + i);
    for (const line of lines) assert.equal(ann.client.send(line), true);
    assert.equal(ann.client.send('one too many'), false, 'the page keeps it in the input');
    await until(() => ben.seen.messages.length >= lines.length, 'all have arrived');
    assert.deepEqual(ben.texts(), lines);
    assert.deepEqual(ann.texts(), lines);
    assert.deepEqual(ann.seen.errors, []);
});

test('pictures it may not have yet are asked for again', async (t) => {
    const { ann, ben } = await pair(t);
    empty('pull');
    ann.client.send('look', jpeg(5000));
    await until(() => ben.seen.messages.length, 'the message is there');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(ben.seen.images, []);
    await until(() => ben.seen.images.length, 'the picture is there');
    assert.equal(ben.seen.images[0], jpeg(5000));
});

test('what the server refuses for good is reported once and does not block what follows', async (t) => {
    const { ann, ben } = await pair(t);
    ann.client.send('bad picture', 'data:image/svg+xml;base64,AAAA');
    ann.client.send('fine');
    await until(() => ben.seen.messages.length, 'the good one arrives');
    assert.deepEqual(ben.texts(), ['fine']);
    assert.deepEqual(ann.seen.errors, ['Unsupported image']);
});

test('a room that is gone is looked for a few times, then given up', async (t) => {
    const { ann, ben, code } = await pair(t);
    ann.client.disconnect();
    await until(() => ben.seen.messages.length === 0 && app.app.chat.rooms.rooms.get(code).clients.size === 1, 'Ann has left');
    const room = app.app.chat.rooms.rooms.get(code);
    app.app.chat.rooms.rooms.delete(code);   // as after a restart of the server
    for (const seat of room.clients) seat.terminate();
    ben.client.send('hello?');
    await until(() => ben.seen.over, 'it gives up');
    assert.equal(ben.seen.over, 'The connection was lost, and the room has closed since. 1 message was not sent.');
    assert.equal(ben.client.active, false);
});

test('a name someone else is using meanwhile is waited for', async (t) => {
    const { ann, ben, code } = await pair(t);
    const room = app.app.chat.rooms.rooms.get(code);
    const seat = [...room.clients].find(({ username }) => username === 'Ben');
    seat.givenUp = true;   // by the heartbeat, so the seat is not held
    seat.terminate();
    const impostor = person(t);
    impostor.client.connect('join', 'Ben', code);
    await until(() => impostor.seen.joined.length, 'someone else is Ben now');
    ben.client.send('it is me');
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(ben.seen.over, null);
    impostor.client.disconnect();
    await until(() => ann.texts().includes('it is me'), 'Ben is back');
    assert.equal(ben.seen.joined.length, 2);
});

test('if the answer to the first join is lost, joining again gets the same seat', async (t) => {
    const { code } = await pair(t);
    const cat = person(t);
    cat.client.connect('join', 'Cat', code);
    await until(() => app.app.chat.rooms.rooms.get(code).findByName('Cat'), 'the server has let Cat in');
    app.app.chat.rooms.rooms.get(code).findByName('Cat').terminate();   // before Cat has heard of it
    await until(() => cat.seen.over || cat.seen.joined.length, 'Cat knows');
    cat.client.connect('join', 'Cat', code);
    await until(() => cat.seen.joined.length || cat.seen.errors.length, 'there is an answer');
    assert.deepEqual(cat.seen.errors, []);
});

/** A client that is in a room but whose messages go nowhere; `sent` lists them in the order they would have left. */
function unheard(t) {
    const { client, seen } = person(t);
    const sent = [];
    client._link = { recovering: false, close() {}, expect() {}, settle() {}, send: (message) => { sent.push(message.message); return true; } };
    client.username = 'Ann';
    client.roomCode = 'ABCDEF';
    client.active = client._inRoom = true;
    const reconnect = () => { client._outOfRoom(); sent.length = 0; client._handle({ type: 'joined', code: 'ABCDEF', username: 'Ann', history: [], users: [], protocol: 2 }); };
    return { client, seen, sent, reconnect };
}

test('a picture the connection breaks off under lets words go first, and in the end its own words go alone', (t) => {
    let now = 1_000_000;
    t.mock.method(clients.Date, 'now', () => now);
    const { client, seen, sent, reconnect } = unheard(t);
    client.send('a large picture', jpeg(5000));
    client.send('under it');
    assert.deepEqual(sent, ['a large picture', 'under it']);
    reconnect();
    assert.deepEqual(sent, ['a large picture', 'under it'], 'once can happen');
    reconnect();
    assert.deepEqual(sent, ['under it', 'a large picture']);
    for (let i = 0; i < 10; i++) reconnect();
    assert.deepEqual(seen.errors, [], 'a connection that breaks at once says nothing about the picture');
    const { id } = client._outbox[0];
    for (let i = 0; i < 4; i++) { now += 20_000; reconnect(); }
    assert.match(seen.errors[0], /^A picture could not be sent.* without it\.$/);
    assert.deepEqual(sent, ['a large picture', 'under it']);
    assert.equal(client._outbox[0].image, null);
    assert.notEqual(client._outbox[0].id, id, 'another message, so that the page shows it without the picture');

    client._outbox = [];
    client.send('', jpeg(5000));
    for (let i = 0; i < 5; i++) { now += 20_000; reconnect(); }
    assert.match(seen.errors[1], /before it is through\.$/);
    assert.equal(client._outbox.length, 0);
});

test('a server from before messages had ids confirms them by what they say', (t) => {
    const { client, sent, reconnect } = unheard(t);
    client.send('same');
    client.send('same');
    client._handle({ type: 'message', username: 'Ann', message: 'same', image: null, ts: 1 });
    assert.equal(client._outbox.length, 1);
    client._handle({ type: 'message', username: 'Ben', message: 'same', image: null, ts: 2 });
    assert.equal(client._outbox.length, 1);
    reconnect();
    assert.deepEqual(sent, ['same']);
});

test('a picture the room no longer keeps is not asked for', (t) => {
    const { client } = unheard(t);
    const messages = [];
    const asked = [];
    client.onMessage = (message) => messages.push(message);
    client._link.send = (message) => { if (message.type === 'get-image') asked.push(message.ts); return true; };
    client._handle({ type: 'message', username: 'Ben', message: 'old', image: null, imageBytes: 0, ts: 1 });
    client._handle({ type: 'message', username: 'Ben', message: 'new', imageBytes: 5000, ts: 2 });
    client._handle({ type: 'message', username: 'Ben', message: 'just words', image: null, ts: 3 });
    assert.deepEqual(messages.map(({ imageGone, imagePending }) => [imageGone, imagePending]), [[true, false], [false, true], [false, false]]);
    assert.deepEqual(asked, [2]);
});

test('messages that wait for a room survive joining it under another name', (t) => {
    const { client } = unheard(t);
    client.send('hello');
    const { session } = client;
    client._finish('The connection was lost.');
    client.connect('join', 'Ann2', 'ABCDEF');
    assert.equal(client._outbox.length, 1);
    assert.notEqual(client.session, session);
    client.connect('join', 'Ann2', 'GHJKLM');
    assert.equal(client._outbox.length, 0, 'but do not follow into another room');
});

test('looking often does not use up the attempts to get back', async (t) => {
    const { ben } = await pair(t);
    const link = ben.client._link;
    link.open = () => { link._waiting = false; link.retry(); };   // every attempt fails at once
    link._drop();
    link.retry();
    for (let i = 0; i < 30; i++) link._wake(i % 2 === 0);
    assert.equal(ben.seen.over, null);
    assert.equal(link._attempts, 1);
});
