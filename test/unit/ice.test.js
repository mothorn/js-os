'use strict';

// What browsers are told about an external relay, the only kind there can be on Vercel.

process.env.NODE_ENV = 'test';
process.env.TURN_URLS = 'turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp';
process.env.TURN_SECRET = 'shared with the relay';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ice = require('../../lib/ice');
const config = require('../../lib/config');

test('a relay with a shared secret gets passwords that expire, as coturn expects them', () => {
    const [stun, turn, ...more] = ice.iceServersFor('peer-1', 'js.example');
    assert.deepEqual(stun, { urls: config.ice.stunUrls });
    assert.deepEqual(more, []);
    assert.deepEqual(turn.urls, config.ice.turnUrls);
    assert.match(turn.username, /^\d+:peer-1$/);
    assert.ok(Math.abs(parseInt(turn.username, 10) - Date.now() / 1000 - config.ice.credentialTtlSec) < 5);
    assert.equal(turn.credential, crypto.createHmac('sha1', 'shared with the relay').update(turn.username).digest('base64'));
    assert.equal(ice.describe().turn, 'external');
});
