'use strict';

// What is different on Vercel, where the server runs as a function behind Vercel's own proxy.

process.env.NODE_ENV = 'test';
process.env.VERCEL = '1';
process.env.TURN_PORT = '3478';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../lib/config');
const { getClientIp } = require('../../lib/http');
const tube = require('../../lib/tube');
const ice = require('../../lib/ice');

test('visitors are told apart by the address Vercel gives, not by what they claim', () => {
    const request = (headers) => ({ headers, socket: { remoteAddress: '127.0.0.1' } });
    assert.equal(getClientIp(request({ 'x-real-ip': '203.0.113.5', 'x-forwarded-for': '198.51.100.1, 203.0.113.5' })), '203.0.113.5');
    assert.equal(getClientIp(request({ 'x-forwarded-for': '198.51.100.1, 203.0.113.5' })), '203.0.113.5');
});

test('what cannot work there is off, and said to be', async () => {
    assert.equal(tube.playerMode(), 'embed');
    await ice.start();
    assert.equal(ice.describe().turn, 'off');
    assert.match(config.warnings.join('\n'), /TURN_PORT and UPNP do nothing on Vercel/);
});
