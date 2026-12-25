'use strict';

process.env.GEMINI_API_KEY = 'not-a-real-key';
process.env.TRUST_PROXY = 'true';   // so that the tests can be several visitors
const { startApp, fakeUpstream, until } = require('../helpers');
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../lib/config');
const { toContents } = require('../../lib/gemini');

let app;
before(async (t) => { app = await startApp(t); });
beforeEach(() => app.app.limiter.buckets.clear());

const chunk = (text, finishReason) => ({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason }] });
const stream = (...events) => new Response(events.map((event) => (typeof event === 'string' ? event : `data: ${JSON.stringify(event)}\r\n\r\n`)).join(''));
const failure = (code, status, message, details) => new Response(JSON.stringify({ error: { code, status, message, details } }), { status: code });

async function ask(content = 'hi', { signal, visitor = '203.0.113.1' } = {}) {
    const res = await fetch(app.base + '/api/ai/chat', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': visitor }, signal,
        body: JSON.stringify({ messages: [{ role: 'user', content }] }),
    });
    const text = await res.text();
    const events = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
    return { res, text, events: events.filter((event) => event !== '[DONE]').map((event) => JSON.parse(event)), done: events.includes('[DONE]') };
}
const status = async () => (await fetch(app.base + '/api/ai/status')).json();

test('an answer is relayed as it comes, thoughts left out', async (t) => {
    const calls = fakeUpstream(t, app.base, () => stream(
        { candidates: [{ content: { parts: [{ text: 'let me think', thought: true }, { text: 'Hel' }] } }] }, chunk('lo ✨', 'STOP')));
    const { res, events, done } = await ask();
    assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.deepEqual(events, [{ content: 'Hel' }, { content: 'lo ✨' }]);
    assert.ok(done);
    assert.match(calls[0].url, /models\/gemini-3\.6-flash:streamGenerateContent\?alt=sse$/);
    assert.equal(calls[0].init.headers['x-goog-api-key'], 'not-a-real-key');
    const sent = JSON.parse(calls[0].init.body);
    assert.deepEqual(sent.generationConfig, { maxOutputTokens: config.gemini.maxOutputTokens, thinkingConfig: { thinkingLevel: 'low' } });
    assert.deepEqual(sent.contents, [{ role: 'user', parts: [{ text: 'hi' }] }]);
    assert.match(sent.systemInstruction.parts[0].text, /JS OS/);
});

test('an answer that stops early says so', async (t) => {
    let reply;
    fakeUpstream(t, app.base, () => reply);
    for (const [reason, notice] of [['MAX_TOKENS', /maximum length/], ['SAFETY', /safety/], ['A_NEW_REASON', /stopped by Gemini/]]) {
        reply = stream(chunk('part'), chunk('', reason));
        const { events } = await ask();
        assert.match(events.at(-1).notice, notice, reason);
    }
    reply = stream(chunk('part'));
    assert.match((await ask()).events.at(-1).notice, /may be incomplete/);
    reply = stream(chunk('part'), '{\n "error": {\n  "code": 503, "status": "UNAVAILABLE", "message": "overloaded"\n }\n}\n');
    assert.match((await ask()).events.at(-1).error, /ended the answer early/);
    reply = stream();
    assert.match((await ask()).events.at(-1).error, /ended the answer early/);
    reply = stream({ promptFeedback: { blockReason: 'SAFETY' } });
    assert.match((await ask()).events.at(-1).error, /safety filters/);
});

test('overload is retried; the reader only sees the answer', async (t) => {
    t.mock.method(Math, 'random', () => 0);
    const calls = fakeUpstream(t, app.base, (url, init, n) => (n < 3 ? failure(503, 'UNAVAILABLE', 'overloaded') : stream(chunk('ok', 'STOP'))));
    assert.deepEqual((await ask()).events, [{ content: 'ok' }]);
    assert.equal(calls.length, 3);
});

test('Gemini decides when to come back; if that is long, the reader is told instead of kept waiting', async (t) => {
    let answer = () => failure(429, 'RESOURCE_EXHAUSTED', 'quota', [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '56s' }]);
    const calls = fakeUpstream(t, app.base, (...args) => answer(...args));
    const began = Date.now();
    assert.match((await ask()).events[0].error, /in about 56 seconds/);
    assert.equal(calls.length, 1);
    assert.ok(Date.now() - began < 1000);
    answer = (url, init, n) => (n === 2 ? failure(429, 'RESOURCE_EXHAUSTED', 'slow down', [{ retryDelay: '0.3s' }]) : stream(chunk('ok', 'STOP')));
    assert.deepEqual((await ask()).events, [{ content: 'ok' }]);
});

test('a problem only the owner can fix is named, not retried, and shows in the status until it is gone', async (t) => {
    const cases = [
        [failure(400, 'INVALID_ARGUMENT', 'API key not valid', [{ reason: 'API_KEY_INVALID' }]), /API key was rejected/],
        [failure(401, 'UNAUTHENTICATED', 'nope'), /API key was rejected/],
        [failure(402, 'FAILED_PRECONDITION', 'pay up'), /out of credit/],
        [failure(404, 'NOT_FOUND', 'no such model'), /model "gemini-3\.6-flash" is not available/],
    ];
    let answer;
    const calls = fakeUpstream(t, app.base, () => answer);
    for (const [reply, expected] of cases) {
        const before = calls.length;
        answer = reply;
        assert.match((await ask()).events[0].error, expected);
        assert.equal(calls.length, before + 1);
        assert.match((await status()).reason, expected);
    }
    answer = stream(chunk('ok', 'STOP'));
    await ask();
    assert.equal((await status()).status, 'ok');
});

test('low-level failures are put into words, and the key never reaches the reader', async (t) => {
    t.mock.method(Math, 'random', () => 0);
    let answer = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
    fakeUpstream(t, app.base, (...args) => answer(...args));
    assert.deepEqual((await ask()).events, [{ error: 'Could not reach Gemini. Try again in a moment.' }]);
    answer = () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk('half'))}\n\n`)); setTimeout(() => controller.error(new TypeError('terminated')), 20); },
    }));
    const { events, text } = await ask();
    assert.deepEqual(events, [{ content: 'half' }, { error: 'The connection to Gemini was lost mid-answer. Try again.' }]);
    assert.ok(!text.includes('not-a-real-key'));
});

test('when the reader leaves, the request to Gemini is dropped', async (t) => {
    let upstreamSignal;
    fakeUpstream(t, app.base, (url, init) => {
        upstreamSignal = init.signal;
        return new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk('a'))}\n\n`));
                init.signal.addEventListener('abort', () => controller.error(init.signal.reason));   // as a real fetch does
            },
        }));
    });
    const leaving = new AbortController();
    const asked = ask('hi', { signal: leaving.signal }).catch((err) => err.name);
    await until(() => upstreamSignal, 'Gemini is asked');
    leaving.abort();
    assert.equal(await asked, 'AbortError');
    await until(() => upstreamSignal.aborted, 'the request to Gemini is dropped');
});

test('nobody gets more than a share of the answers in progress, and everybody together no more than there are', async (t) => {
    const hold = [];
    fakeUpstream(t, app.base, () => new Promise((resolve) => hold.push(() => resolve(stream(chunk('ok', 'STOP'))))));
    const { maxInFlight, maxPerVisitor } = config.gemini;
    const asked = Array.from({ length: maxPerVisitor }, () => ask());
    await until(() => hold.length === maxPerVisitor, 'all of them have reached Gemini');
    const { res } = await ask();
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    for (let i = 0; asked.length < maxInFlight; i++) asked.push(ask('hi', { visitor: '203.0.113.' + (2 + Math.floor(i / maxPerVisitor)) }));
    await until(() => hold.length === maxInFlight, 'the server is full');
    assert.equal((await ask('hi', { visitor: '203.0.113.200' })).res.status, 503);
    for (const release of hold) release();
    for (const { events } of await Promise.all(asked)) assert.deepEqual(events, [{ content: 'ok' }]);
    const after = ask();
    await until(() => hold.length > maxInFlight, 'one more is let through');
    hold.at(-1)();
    assert.equal((await after).res.status, 200, 'finished answers make room again');
});

test('questions are limited per minute for each visitor and per day for all of them', async (t) => {
    const calls = fakeUpstream(t, app.base, () => stream(chunk('ok', 'STOP')));
    const { max } = config.limits.rate.ai;
    for (let i = 0; i < max; i++) assert.equal((await ask()).res.status, 200);
    const tooMany = await ask();
    assert.equal(tooMany.res.status, 429);
    assert.ok(Number(tooMany.res.headers.get('retry-after')) >= 1);
    assert.equal((await ask('hi', { visitor: '203.0.113.7' })).res.status, 200);

    const day = app.app.limiter.buckets.get('everyone:aiAll');
    assert.ok(Math.abs(config.limits.rate.aiAll.max - max - 1 - day.tokens) < 1, 'only questions that went to Gemini count');
    day.tokens = 0;
    const calledBefore = calls.length;
    const { res, text } = await ask('hi', { visitor: '203.0.113.8' });
    assert.equal(res.status, 429);
    assert.match(text, /all the questions its owner allows for today/);
    assert.equal(calls.length, calledBefore);
    app.app.limiter._forgetFull();
    assert.ok(app.app.limiter.buckets.has('everyone:aiAll'), 'a budget for a day is not forgotten after a quiet moment');

    app.app.limiter.buckets.clear();
    assert.equal((await ask()).res.status, 200);
    app.app.limiter.buckets.get('203.0.113.1:aiDay').tokens = 0;
    assert.equal((await ask()).res.status, 429, 'one visitor gets no more than a share of the day');
    assert.equal((await ask('hi', { visitor: '203.0.113.7' })).res.status, 200);
});

test('only questions that Gemini has taken count towards the day', async (t) => {
    let reply;
    fakeUpstream(t, app.base, () => { if (reply instanceof Error) throw reply; return reply; });
    const { max } = config.limits.rate.aiDay;
    const used = () => Math.round(max - app.app.limiter.buckets.get('203.0.113.1:aiDay').tokens);
    for (const [what, answer] of [['turned down', failure(400, 'INVALID_ARGUMENT', 'no')], ['a wait too long', failure(429, 'RESOURCE_EXHAUSTED', 'busy', [{ retryDelay: '60s' }])]]) {
        reply = answer;
        assert.ok((await ask()).events[0].error, what);
        assert.equal(used(), 0, what);
    }
    reply = stream({ promptFeedback: { blockReason: 'SAFETY' } });   // it had to read it first
    assert.ok((await ask()).events[0].error);
    assert.equal(used(), 1);
    reply = stream(chunk('ok', 'STOP'));
    await ask();
    assert.equal(used(), 2);
});

test('a conversation is checked and cut to size before it is sent', () => {
    for (const bad of [null, {}, [], [{ role: 'user' }], [{ role: 'user', content: '  ' }], [{ role: 'assistant', content: 'x' }], [{ role: 'user', content: 5 }]]) {
        assert.throws(() => toContents(bad), { status: 400 }, JSON.stringify(bad));
    }
    const long = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(5000) }));
    long.push({ role: 'user', content: 'the question' });
    const contents = toContents(long);
    const total = contents.reduce((sum, { parts }) => sum + parts[0].text.length, 0);
    assert.ok(total <= config.gemini.maxTotalChars, String(total));
    assert.ok(contents.length <= config.gemini.maxMessages);
    assert.equal(contents[0].role, 'user', 'Gemini requires the first turn to be the user\'s');
    assert.equal(contents.at(-1).parts[0].text, 'the question');
    for (let i = 1; i < contents.length; i++) assert.notEqual(contents[i].role, contents[i - 1].role, 'turns alternate');
    const sameRole = toContents(Array.from({ length: 50 }, () => ({ role: 'user', content: 'y'.repeat(24000) })));
    assert.ok(sameRole.reduce((sum, { parts }) => sum + parts[0].text.length, 0) <= config.gemini.maxTotalChars);
});
