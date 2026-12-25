'use strict';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'info';
process.env.LOG_FORMAT = 'json';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { log } = require('../../lib/log');

test('what visitors send cannot forge a line or move the cursor', (t) => {
    const lines = [];
    t.mock.method(console, 'log', (line) => lines.push(line));
    log('CHAT', 'a\nb\x1b[2J\x9b2J\u2028c');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).msg, 'a\\x0ab\\x1b[2J\\x9b2J\\x2028c');
    log.debug('CHAT', 'hidden');
    assert.equal(lines.length, 1);
});

test('what can happen thousands of times is written once a minute', (t) => {
    let now = 1e12;
    t.mock.method(Date, 'now', () => now);
    const lines = [];
    t.mock.method(console, 'log', (line) => lines.push(line));
    for (let i = 0; i < 100; i++) log.sparing('a', 'warn', 'WS', 'again');
    log.sparing('b', 'warn', 'WS', 'something else');
    assert.equal(lines.length, 2);
    now += 61_000;
    log.sparing('a', 'warn', 'WS', 'again');
    assert.equal(lines.length, 3);
});
