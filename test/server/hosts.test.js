'use strict';

process.env.ALLOWED_HOSTS = 'jsos.example';
process.env.TRUST_PROXY = 'true';
const { startApp, connect } = require('../helpers');
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

let app;
before(async (t) => { app = await startApp(t); });

const statusFor = (path, headers) => new Promise((resolve, reject) => {
    http.get(app.base + path, { headers, agent: false }, (res) => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); }).on('error', reject);
});

test('with ALLOWED_HOSTS, a name pointed at this machine by someone else gets nowhere', async () => {
    for (const host of ['jsos.example', 'jsos.example:8080', 'localhost:' + app.port, '127.0.0.1:' + app.port, '[::1]:8080', '192.168.1.5']) {
        assert.equal((await statusFor('/health', { host })).status, 200, host);
    }
    for (const host of ['attacker.example', 'jsos.example.attacker.example']) {
        assert.equal((await statusFor('/health', { host })).status, 421, host);
        await assert.rejects(connect(app.ws + '/ws/chat', { headers: { host, origin: 'http://' + host } }), /refused with 403/, host);
    }
    const allowed = await connect(app.ws + '/ws/chat', { headers: { host: 'jsos.example', origin: 'https://jsos.example' } });
    allowed.close();
});

test('behind a trusted proxy, visitors are told apart and HTTPS is remembered', async () => {
    const as = (address) => statusFor('/api/tube/player', { host: 'jsos.example', 'x-forwarded-for': 'forged, ' + address, 'x-forwarded-proto': 'https' });
    const first = await as('198.51.100.1');
    assert.equal(first.headers['strict-transport-security'], 'max-age=31536000');
    let status = first.status;
    for (let i = 0; i < 120 && status === 200; i++) ({ status } = await as('198.51.100.1'));
    assert.equal(status, 429);
    assert.equal((await as('198.51.100.2')).status, 200);
});
