'use strict';

// The built-in relay as an attacker with a valid credential would see it: anyone in a call gets one.
// The client below speaks STUN/TURN (RFC 8489, 8656) by itself, so it does not share the library's mistakes.

process.env.TURN_PORT = '34799';
process.env.TURN_RELAY_PORTS = '49300-49331';
process.env.PUBLIC_IP = '203.0.113.10';   // behind a router, as at home: what callers see is not an address of this machine
process.env.TURN_SECRET = 'a-secret-for-the-tests';
process.env.NODE_ENV = 'test';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');
const { once } = require('node:events');
const ice = require('../../lib/ice');
const config = require('../../lib/config');

const PORT = config.ice.turnPort;
const supported = Number(process.versions.node.split('.')[0]) >= 24;   // npm leaves out a part of turn-server on older versions
before(async () => { if (supported) await ice.start(); });
after(() => ice.stop());
const relayTest = (name, run) => test(name, { skip: !supported && 'the built-in relay needs Node.js 24' }, run);

// ─── A minimal client ───
const COOKIE = Buffer.from('2112a442', 'hex');
const TYPE = { allocate: 0x003, allocateIndication: 0x013, permission: 0x008, permissionIndication: 0x018, bind: 0x009, send: 0x016, connect: 0x00a };
const ATTR = { username: 0x0006, integrity: 0x0008, error: 0x0009, channel: 0x000c, peer: 0x0012, data: 0x0013, realm: 0x0014, nonce: 0x0015, relayed: 0x0016, transport: 0x0019 };
const pad = (length) => (4 - length % 4) % 4;
const attribute = (type, value) => { const head = Buffer.alloc(4); head.writeUInt16BE(type, 0); head.writeUInt16BE(value.length, 2); return Buffer.concat([head, value, Buffer.alloc(pad(value.length))]); };
const text = (type, value) => attribute(type, Buffer.from(value));
const UDP = attribute(ATTR.transport, Buffer.from([17, 0, 0, 0]));
function address(type, ip, port) {
    const value = Buffer.alloc(8);
    value[1] = 1;
    value.writeUInt16BE(port ^ 0x2112, 2);
    ip.split('.').forEach((part, i) => { value[4 + i] = Number(part) ^ COOKIE[i]; });
    return attribute(type, value);
}
const readAddress = (value) => ({ port: value.readUInt16BE(2) ^ 0x2112, ip: [...value.subarray(4, 8)].map((byte, i) => byte ^ COOKIE[i]).join('.') });
function parse(packet) {
    if (packet[0] >= 0x40) return { channel: packet.readUInt16BE(0), data: packet.subarray(4, 4 + packet.readUInt16BE(2)) };
    const attributes = {};
    for (let at = 20; at + 4 <= packet.length;) { const length = packet.readUInt16BE(at + 2); attributes[packet.readUInt16BE(at)] = packet.subarray(at + 4, at + 4 + length); at += 4 + length + pad(length); }
    const error = attributes[ATTR.error];
    return { type: packet.readUInt16BE(0), id: packet.subarray(8, 20).toString('hex'), attributes, code: error ? error[2] * 100 + error[3] : 0 };
}

class Client {
    constructor(send) { this.send = send; this.waiting = new Map(); this.received = []; }

    static async udp(t) {
        const socket = dgram.createSocket('udp4');
        const client = new Client((packet) => socket.send(packet, PORT, '127.0.0.1'));
        socket.on('message', (packet) => client.take(parse(packet)));
        socket.bind(0, '127.0.0.1');
        await once(socket, 'listening');
        t.after(() => socket.close());
        return client;
    }

    static async tcp(t) {
        const socket = net.connect(PORT, '127.0.0.1');
        const client = new Client((packet) => socket.write(packet));
        let buffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
                if (buffer.length < 4) return;
                const isChannel = buffer[0] >= 0x40;
                const length = buffer.readUInt16BE(2);
                const whole = isChannel ? 4 + length + pad(length) : 20 + length;   // RFC 8656, section 12.5
                if (buffer.length < whole) return;
                client.take(parse(buffer.subarray(0, whole)));
                buffer = buffer.subarray(whole);
            }
        });
        await once(socket, 'connect');
        t.after(() => socket.destroy());
        return client;
    }

    take(message) {
        const waiting = this.waiting.get(message.id);
        if (waiting) { this.waiting.delete(message.id); waiting(message); } else this.received.push(message);
    }

    packet(type, attributes, signed) {
        const id = crypto.randomBytes(12);
        let body = Buffer.concat(signed ? [...attributes, text(ATTR.username, this.username), text(ATTR.realm, this.realm), text(ATTR.nonce, this.nonce)] : attributes);
        const head = (length) => { const h = Buffer.alloc(20); h.writeUInt16BE(type, 0); h.writeUInt16BE(length, 2); COOKIE.copy(h, 4); id.copy(h, 8); return h; };
        if (signed) {
            const key = crypto.createHash('md5').update(`${this.username}:${this.realm}:${this.credential}`).digest();
            body = Buffer.concat([body, attribute(ATTR.integrity, crypto.createHmac('sha1', key).update(Buffer.concat([head(body.length + 24), body])).digest())]);
        }
        return { id: id.toString('hex'), data: Buffer.concat([head(body.length), body]) };
    }

    request(type, attributes, signed = true) {
        const { id, data } = this.packet(type, attributes, signed);
        return new Promise((resolve) => {
            const timer = setTimeout(() => { this.waiting.delete(id); resolve({ code: 'no answer' }); }, 1000);
            this.waiting.set(id, (message) => { clearTimeout(timer); resolve(message); });
            this.send(data);
        });
    }

    async allocate(credentials) {
        const challenge = await this.request(TYPE.allocate, [UDP], false);
        this.realm = String(challenge.attributes[ATTR.realm]);
        this.nonce = String(challenge.attributes[ATTR.nonce]);
        Object.assign(this, credentials);
        const answer = await this.request(TYPE.allocate, [UDP]);
        if (answer.attributes?.[ATTR.relayed]) this.relayed = readAddress(answer.attributes[ATTR.relayed]);
        return answer.code;
    }

    permit(ip) { return this.request(TYPE.permission, [address(ATTR.peer, ip, 0)]).then((answer) => answer.code); }
    bind(channel, ip, port) { const number = Buffer.alloc(4); number.writeUInt16BE(channel); return this.request(TYPE.bind, [attribute(ATTR.channel, number), address(ATTR.peer, ip, port)]).then((answer) => answer.code); }
    sendTo(ip, port, data) { this.send(this.packet(TYPE.send, [address(ATTR.peer, ip, port), text(ATTR.data, data)], false).data); }
    sendOn(channel, data) { const head = Buffer.alloc(4); head.writeUInt16BE(channel, 0); head.writeUInt16BE(data.length, 2); this.send(Buffer.concat([head, Buffer.from(data), Buffer.alloc(pad(data.length))])); }
}

const credentials = () => { const { username, credential } = ice.iceServersFor('someone', 'localhost:8080').find((entry) => entry.urls[0].startsWith('turn:')); return { username, credential }; };
const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
async function service(t, host) {
    const socket = dgram.createSocket('udp4');
    const heard = [];
    socket.on('message', (data) => heard.push(String(data)));
    socket.bind(0, host);
    await once(socket, 'listening');
    t.after(() => socket.close());
    return { port: socket.address().port, heard };
}

relayTest('browsers are told about the relay with a password that expires', () => {
    const entry = ice.iceServersFor('peer-1', '192.0.2.7:8080').find(({ urls }) => urls[0].startsWith('turn:'));
    assert.deepEqual(entry.urls, [`turn:192.0.2.7:${PORT}?transport=udp`, `turn:192.0.2.7:${PORT}?transport=tcp`]);
    const [expires, user] = entry.username.split(':');
    assert.equal(user, 'peer-1');
    assert.ok(Math.abs(Number(expires) - Date.now() / 1000 - config.ice.credentialTtlSec) < 5);
    assert.deepEqual(ice.iceServersFor('x', '[2001:db8::1]:8080').at(-1).urls[0], `turn:[2001:db8::1]:${PORT}?transport=udp`);
});

relayTest('no credentials, wrong or expired ones, and names from the prototype get nothing', async (t) => {
    const good = credentials();
    const signed = (username) => ({ username, credential: crypto.createHmac('sha1', config.ice.turnSecret).update(username).digest('base64') });
    for (const [what, bad] of [
        ['wrong password', { ...good, credential: 'wrong' }],
        ['expired', signed(Math.floor(Date.now() / 1000 - 60) + ':someone')],
        ['constructor', { username: 'constructor', credential: String({}.constructor) }],
        ['__proto__', { username: '__proto__', credential: '[object Object]' }],
    ]) assert.equal(await (await Client.udp(t)).allocate(bad), 401, what);
    assert.equal(await (await Client.udp(t)).allocate(good), 0);
});

relayTest('an allocation cannot be sneaked in without credentials as an indication', async (t) => {
    const target = await service(t, '127.0.0.1');
    const client = await Client.udp(t);
    client.send(client.packet(TYPE.allocateIndication, [UDP], false).data);
    client.send(client.packet(TYPE.permissionIndication, [address(ATTR.peer, '127.0.0.1', 0)], false).data);
    client.sendTo('127.0.0.1', target.port, 'sneaked in');
    await pause();
    assert.deepEqual(target.heard, []);
});

relayTest('the relay is no way into this machine or its network, nor out to the internet', async (t) => {
    const client = await Client.udp(t);
    assert.equal(await client.allocate(credentials()), 0);
    for (const ip of ['127.0.0.1', '127.8.8.8', '10.0.0.1', '172.16.5.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.51.100.7', '1.1.1.1', '8.8.8.8']) {
        assert.equal(await client.permit(ip), 403, ip);
    }
    const local = await service(t, '127.0.0.1');
    assert.equal(await client.bind(0x4001, '127.0.0.1', local.port), 403);
    client.sendOn(0x4001, 'over a channel');
    client.sendTo('127.0.0.1', local.port, 'directly');

    // This machine under its own network address: relays may talk to each other there, services are off limits.
    const own = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal);
    if (own) {
        const exposed = await service(t, own.address);
        await client.permit(own.address);
        await client.bind(0x4002, own.address, exposed.port);
        client.sendTo(own.address, exposed.port, 'directly');
        client.sendOn(0x4002, 'over a channel');
        await pause();
        assert.deepEqual(exposed.heard, []);

        const tcp = net.createServer((socket) => socket.destroy());
        tcp.listen(0, own.address);
        await once(tcp, 'listening');
        let reached = false;
        tcp.on('connection', () => { reached = true; });
        assert.notEqual((await client.request(TYPE.connect, [address(ATTR.peer, own.address, tcp.address().port)])).code, 0);
        assert.equal(reached, false);
        tcp.close();
    }
    await pause();
    assert.deepEqual(local.heard, []);
});

relayTest('two callers reach each other through the relay, one of them over TCP', async (t) => {
    const ann = await Client.udp(t);
    const ben = await Client.tcp(t);
    assert.equal(await ann.allocate(credentials()), 0);
    assert.equal(await ben.allocate(credentials()), 0);
    assert.equal(await ann.bind(0x4000, ben.relayed.ip, ben.relayed.port), 0);
    assert.equal(await ben.bind(0x4000, ann.relayed.ip, ann.relayed.port), 0);
    // Lengths that are not multiples of four are where the framing over TCP goes wrong.
    const messages = ['a', 'bc', 'def', 'ghij', 'klmno', 'pqrstu'];
    for (const message of messages) { ann.sendOn(0x4000, message); ben.sendOn(0x4000, message.toUpperCase()); }
    await pause(300);
    assert.deepEqual(ben.received.map((packet) => String(packet.data)), messages);
    assert.deepEqual(ann.received.map((packet) => String(packet.data)), messages.map((message) => message.toUpperCase()));
});
