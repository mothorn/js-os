'use strict';

process.env.MAX_PER_IP = '4';
process.env.MAX_CONNECTIONS = '6';
process.env.TRUST_PROXY = 'true';
const { startApp, connect, until } = require('../helpers');
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../lib/config');

let app;
before(async (t) => { app = await startApp(t); });
beforeEach(() => app.app.limiter.buckets.clear());
const visit = (visitor) => connect(app.ws + '/ws/chat', { headers: { 'x-forwarded-for': visitor } });
async function closed(...clients) {
    const left = app.app.tracker.total - clients.length;
    for (const client of clients) client.close();
    await until(() => app.app.tracker.total === left, 'the server has noticed');
}

test('connections are limited per visitor and in all, and closed ones make room', async () => {
    const mine = await Promise.all(Array.from({ length: 4 }, () => visit('203.0.113.1')));
    await assert.rejects(visit('203.0.113.1'), /503/);
    const others = [await visit('203.0.113.2'), await visit('203.0.113.3')];
    await assert.rejects(visit('203.0.113.4'), /503/);
    await closed(...mine, ...others);
    for (let i = 0; i < 10; i++) await closed(await visit('203.0.113.1'));
    assert.equal(app.app.tracker.perIp.size, 0);
});

test('new connections have a budget, and refusing them fills no log', async (t) => {
    const lines = [];
    t.mock.method(console, 'log', (line) => lines.push(line));
    const { max } = config.limits.rate.conn;
    for (let i = 0; i < max; i++) await closed(await visit('203.0.113.9'));
    for (let i = 0; i < 20; i++) await assert.rejects(visit('203.0.113.9'), /429/);
    assert.ok(lines.length <= 1, String(lines.length));
});
