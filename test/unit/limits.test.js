'use strict';

process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RateLimiter, Places, ConnectionTracker, EVERYONE } = require('../../lib/limits');
const config = require('../../lib/config');

function clock(t) {
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    return (ms) => { now += ms; };
}

test('a bucket allows its burst, then refills at its rate', (t) => {
    const advance = clock(t);
    const limiter = new RateLimiter({ api: { max: 3, refillPerSec: 0.5 } });
    t.after(() => limiter.destroy());
    assert.deepEqual([1, 2, 3, 4].map(() => limiter.consume('ip', 'api')), [true, true, true, false]);
    assert.equal(limiter.retryAfterSec('ip', 'api'), 2);
    advance(1000);
    assert.equal(limiter.consume('ip', 'api'), false, 'half a token is not enough');
    advance(1000);
    assert.equal(limiter.consume('ip', 'api'), true);
    advance(3600_000);
    assert.deepEqual([1, 2, 3, 4].map(() => limiter.consume('ip', 'api')), [true, true, true, false], 'never more than the burst');
});

test('what came to nothing can be given back, but never more than there was', (t) => {
    clock(t);
    const limiter = new RateLimiter({ day: { max: 2, refillPerSec: 0.001 } });
    t.after(() => limiter.destroy());
    assert.deepEqual([1, 2, 3].map(() => limiter.consume('ip', 'day')), [true, true, false]);
    limiter.giveBack('ip', 'day');
    assert.deepEqual([1, 2].map(() => limiter.consume('ip', 'day')), [true, false]);
    for (let i = 0; i < 5; i++) limiter.giveBack('ip', 'day');
    assert.deepEqual([1, 2, 3].map(() => limiter.consume('ip', 'day')), [true, true, false]);
    limiter.giveBack('someone new', 'day');
});

test('buckets are separate per address and per kind, and looking takes nothing', (t) => {
    clock(t);
    const limiter = new RateLimiter({ a: { max: 1, refillPerSec: 1 }, b: { max: 1, refillPerSec: 1 } });
    t.after(() => limiter.destroy());
    assert.equal(limiter.available('x', 'a'), true);
    assert.equal(limiter.available('x', 'a'), true);
    assert.equal(limiter.consume('x', 'a'), true);
    assert.equal(limiter.available('x', 'a'), false);
    assert.equal(limiter.consume('x', 'b'), true);
    assert.equal(limiter.consume('y', 'a'), true);
    assert.equal(limiter.consume('x', 'unlimited-kind'), true);
});

test('a flood of made-up addresses neither grows the table without bound nor lets newcomers through', (t) => {
    clock(t);
    const limiter = new RateLimiter({ api: { max: 2, refillPerSec: 1 }, day: { max: 1, refillPerSec: 1 / 86400 } });
    t.after(() => limiter.destroy());
    assert.equal(limiter.consume(EVERYONE, 'day'), true);
    for (let i = 0; i < 50_100; i++) limiter.consume('forged-' + i, 'api');
    assert.ok(limiter.buckets.size <= 50_000);
    assert.deepEqual([1, 2, 3].map(() => limiter.consume('newcomer', 'api')), [true, true, false]);
    assert.equal(limiter.consume(EVERYONE, 'day'), false, 'what all share is still used up');
});

test('connections are counted per address and in total', () => {
    const tracker = new ConnectionTracker();
    for (let i = 0; i < config.limits.maxPerIp; i++) { assert.equal(tracker.canConnect('a').ok, true); tracker.add('a'); }
    assert.equal(tracker.canConnect('a').ok, false);
    assert.equal(tracker.canConnect('b').ok, true);
    tracker.remove('a');
    assert.equal(tracker.canConnect('a').ok, true);
    assert.equal(tracker.total, config.limits.maxPerIp - 1);
});

test('a clock that is set back locks nobody out', (t) => {
    const advance = clock(t);
    const limiter = new RateLimiter({ api: { max: 2, refillPerSec: 1 } });
    t.after(() => limiter.destroy());
    limiter.consume('ip', 'api');
    advance(-3600_000);
    assert.equal(limiter.consume('ip', 'api'), true);
    assert.ok(limiter.retryAfterSec('ip', 'api') <= 1);
});

test('budgets are forgotten when they are full again, not before', (t) => {
    const advance = clock(t);
    const limiter = new RateLimiter({ minute: { max: 2, refillPerSec: 1 }, day: { max: 10, refillPerSec: 10 / 86400 } });
    t.after(() => limiter.destroy());
    limiter.consume('ip', 'minute');
    limiter.consume('ip', 'day');
    limiter._forgetFull();
    assert.equal(limiter.buckets.size, 2);
    advance(3600_000);
    limiter._forgetFull();
    assert.deepEqual([...limiter.buckets.keys()], ['ip:day']);
    advance(3 * 3600_000);
    limiter._forgetFull();
    assert.equal(limiter.buckets.size, 0);
});

test('places are limited in total and per visitor, and come back once', () => {
    const places = new Places(3, 2);
    const [first, second] = [places.take('a'), places.take('a')];
    assert.equal(places.take('a'), null);
    assert.ok(places.take('b'));
    assert.equal(places.take('c'), null);
    first();
    first();
    assert.equal(places.taken, 2);
    assert.ok(places.take('a'));
    second();
    assert.deepEqual([...places.byVisitor], [['a', 1], ['b', 1]]);
});
