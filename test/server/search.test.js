'use strict';

const { startApp, fakeUpstream } = require('../helpers');
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const youtube = require('../../lib/youtube');

let app;
before(async (t) => { app = await startApp(t); });
beforeEach(() => { app.app.limiter.buckets.clear(); youtube.clearCache(); });

const video = (id) => ({ videoRenderer: {
    videoId: id, title: { runs: [{ text: 'Title ' }, { text: id }] }, ownerText: { runs: [{ text: 'Channel' }] }, viewCountText: { simpleText: '1,234 views' },
    publishedTimeText: { simpleText: '2 years ago' }, lengthText: { simpleText: '3:21' },
} });
const page = (...videos) => new Response(`<html><script>var ytInitialData = ${JSON.stringify({ contents: { deep: [{ er: { items: videos } }] } })};</script></html>`);
const search = async (query, headers = { 'x-jsos': '1' }) => { const res = await fetch(`${app.base}/api/search?q=${encodeURIComponent(query)}`, { headers }); return { res, data: await res.json() }; };

test('results are read from the page wherever they are in it', async (t) => {
    const calls = fakeUpstream(t, app.base, () => page(video('aaaaaaaaaaa'), video('not-an-id'), { adSlotRenderer: {} }, video('bbbbbbbbbbb')));
    const { res, data } = await search('cats & dogs');
    assert.equal(res.status, 200);
    assert.deepEqual(data.map((item) => item.videoId), ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
    assert.equal(data[0].title, 'Title aaaaaaaaaaa');
    assert.equal(data[0].channel, 'Channel');
    assert.equal(data[0].duration, '3:21');
    assert.match(data[0].thumbnail, /^https:\/\/i\.ytimg\.com\//);
    assert.match(calls[0].url, /^https:\/\/www\.youtube\.com\/results\?search_query=cats%20%26%20dogs/);
});

test('the same search is fetched once, also by several people at the same moment', async (t) => {
    const calls = fakeUpstream(t, app.base, async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return page(video('aaaaaaaaaaa')); });
    await Promise.all([search('Cats'), search('cats'), search('  CATS ')]);
    await search('cats');
    assert.equal(calls.length, 1);
    await search('dogs');
    assert.equal(calls.length, 2);
});

test('nothing found is not remembered: it may have been a hiccup', async (t) => {
    const calls = fakeUpstream(t, app.base, () => page());
    assert.deepEqual((await search('zzz')).data, []);
    await search('zzz');
    assert.equal(calls.length, 2);
});

test('when YouTube fails or changes its page, the search says so', async (t) => {
    let answer;
    fakeUpstream(t, app.base, () => answer());
    for (const reply of [() => new Response('', { status: 429 }), () => new Response('<html>consent</html>'), () => new Response('<script>var ytInitialData = {broken;</script>'),
        () => { throw new TypeError('fetch failed'); }]) {
        answer = reply;
        const { res, data } = await search('x');
        assert.equal(res.status, 502);
        assert.match(data.error, /^YouTube search failed: /);
        assert.doesNotMatch(data.error, /fetch failed/);
    }
});

test('a missing or endless query is refused', async () => {
    assert.equal((await search('')).res.status, 400);
    assert.equal((await search('x'.repeat(201))).res.status, 400);
});

test('a request that does not say it is from one of our pages costs nothing', async (t) => {
    const calls = fakeUpstream(t, app.base, () => page(video('aaaaaaaaaaa')));
    assert.equal((await search('cats', {})).res.status, 403, 'what another site can cause where browsers do not label requests');
    assert.equal(calls.length, 0);
    assert.equal((await search('cats', { origin: app.base })).res.status, 200);
});
