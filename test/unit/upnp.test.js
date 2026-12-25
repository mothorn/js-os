'use strict';

process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { portsFor, mapPorts } = require('../../lib/upnp');

const router = (map, start = (done) => done()) => () => ({ on() {}, start, map, close(done) { this.closed = true; done(); } });
const ice = { turnPort: 3478, turnRelayPorts: [50000, 50004] };

test('the website and the relay control ports come before the relay ports', () => {
    assert.deepEqual(portsFor(ice, 8080).slice(0, 4).map(({ port, protocol }) => port + '/' + protocol), ['8080/tcp', '3478/udp', '3478/tcp', '50000/udp']);
    assert.equal(portsFor(ice, 8080).length, 8);
    assert.equal(portsFor({ turnPort: 0 }, 8080).length, 1);
});

test('the public address is reported as soon as the first port is mapped', async () => {
    const order = [];
    const createMapper = router((request, done) => { order.push(request.internalPort); done(null, { externalIp: '203.0.113.5' }); });
    let addressAfter = 0;
    const result = await mapPorts(portsFor(ice, 8080), { createMapper, onAddress: () => { addressAfter = order.length; } });
    assert.equal(addressAfter, 1);
    assert.equal(result.mapped, 8);
    assert.deepEqual(result.failures, []);
});

test('a router that never answers is given up on, and its mapper is handed over for closing', async () => {
    let mapper;
    const result = await mapPorts(portsFor(ice, 8080), { createMapper: router(() => {}), onMapper: (m) => { mapper = m; }, timeoutMs: 50 });
    assert.ok(mapper);
    assert.equal(result.mapped, 0);
    assert.match(result.failures[0].error, /too long/);
    assert.equal(result.failures.length, 2, 'two failures are enough to stop asking');
});

test('no router at all: the mapper is closed and the reason passed on', async () => {
    let mapper;
    await assert.rejects(mapPorts(portsFor(ice, 8080), { createMapper: router(() => {}, (done) => done(new Error('no gateway'))), onMapper: (m) => { mapper = m; } }), /no gateway/);
    assert.equal(mapper.closed, true);
});

test('some ports refused: the others are still mapped', async () => {
    const createMapper = router((request, done) => (request.internalPort === 3478 ? done(new Error('in use')) : done(null, {})));
    const result = await mapPorts(portsFor(ice, 8080), { createMapper });
    assert.equal(result.mapped, 6);
    assert.deepEqual(result.failures.map(({ port, protocol }) => port + '/' + protocol), ['3478/udp', '3478/tcp']);
});
