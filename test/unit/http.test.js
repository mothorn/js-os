'use strict';

process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeIp, hostnameOf, isAllowedOrigin, isFromOurPages } = require('../../lib/http');
const { publicAddress, parseRange, pickEncoding } = require('../../lib/static');

test('one rate-limit key per subscriber, however an address is written', () => {
    const cases = {
        '203.0.113.9': '203.0.113.9',
        '::ffff:203.0.113.9': '203.0.113.9',
        '::FFFF:203.0.113.9': '203.0.113.9',
        '::ffff:cb00:7109': '203.0.113.9',
        '203.0.113.9:51234': '203.0.113.9',
        '[2001:db8::1]:443': '2001:db8:0:0::/56',
        '2001:db8::1': '2001:db8:0:0::/56',
        '2001:db8::a:b:c:d': '2001:db8:0:0::/56',
        '2001:db8::ffff:1:2:3': '2001:db8:0:0::/56',
        '2001:0DB8:0:0:9:9:9:9': '2001:db8:0:0::/56',
        '2001:db8:0:ff::1': '2001:db8:0:0::/56',
        '2001:db8:0:1ff::1': '2001:db8:0:100::/56',
        'fe80::1%eth0': 'fe80:0:0:0::/56',
        '::1': '0:0:0:0::/56',
        '': 'unknown',
        'unknown': 'unknown',
        '<script>': 'unknown',
    };
    for (const [raw, key] of Object.entries(cases)) assert.equal(normalizeIp(raw), key, raw);
    assert.equal(normalizeIp(undefined), 'unknown');
});

test('host names come out of the Host header bare', () => {
    assert.equal(hostnameOf('example.com:8080'), 'example.com');
    assert.equal(hostnameOf('[::1]:8080'), '::1');
    assert.equal(hostnameOf('EXAMPLE.com'), 'example.com');
    assert.equal(hostnameOf(''), null);
    assert.equal(hostnameOf('a b'), null);
});

test('only our own pages may use the API', () => {
    const req = (headers) => ({ headers: { host: 'js.example', ...headers } });
    assert.equal(isAllowedOrigin(req({ origin: 'https://js.example' })), true);
    assert.equal(isAllowedOrigin(req({ origin: 'https://evil.example' })), false);
    assert.equal(isAllowedOrigin(req({ origin: 'https://js.example.evil.example' })), false);
    assert.equal(isAllowedOrigin(req({ origin: 'null' })), false);
    assert.equal(isFromOurPages(req({ 'sec-fetch-site': 'cross-site' })), false);
    assert.equal(isFromOurPages(req({ 'sec-fetch-site': 'same-origin' })), true);
    assert.equal(isFromOurPages(req({})), true, 'curl and monitoring send neither header');
});

test('addresses are tidied up before a file is looked for', () => {
    const cases = {
        '/': '/index.html', '/scripts/': '/scripts/index.html', '/scripts//core.js': '/scripts/core.js', '/scripts/../css/style.css': '/css/style.css', '/%73cripts/core.js': '/scripts/core.js',
        '/../../etc/passwd': '/etc/passwd', '/a\\b': null, '/%00': null, '/%zz': null, '/..%5c..%5cserver.js': null,
    };
    for (const [asked, address] of Object.entries(cases)) assert.equal(publicAddress(asked), address, asked);
});

test('byte ranges', () => {
    assert.deepEqual(parseRange('bytes=0-1', 100), { start: 0, end: 1 });
    assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=-5', 100), { start: 95, end: 99 });
    assert.deepEqual(parseRange('bytes=0-9999', 100), { start: 0, end: 99 });
    assert.equal(parseRange('bytes=100-', 100), null, 'outside the file');
    assert.equal(parseRange('bytes=-0', 100), null, 'nothing');
    for (const ignored of [undefined, 'bytes=5-2', 'bytes=a-b', 'bytes=0-1,5-6', 'lines=1-2', 'bytes=-']) assert.equal(parseRange(ignored, 100), undefined, String(ignored));
});

test('the best encoding the client accepts', () => {
    assert.equal(pickEncoding('gzip, deflate, br, zstd'), 'br');
    assert.equal(pickEncoding('gzip'), 'gzip');
    assert.equal(pickEncoding('br;q=0, gzip;q=0.5'), 'gzip');
    assert.equal(pickEncoding('identity'), null);
    assert.equal(pickEncoding(undefined), null);
});
