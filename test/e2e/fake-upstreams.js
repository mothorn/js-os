'use strict';

// Loaded into the server process by the browser tests (node --require). Gemini and YouTube are answered
// from here; any other address is refused, so the tests never leave the machine.

const fs = require('node:fs');
const path = require('node:path');

const encoder = new TextEncoder();
const chunk = (text, finishReason) => encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason }] })}\n\n`);

// What Gemini says depends on a word in the question.
function gemini(init) {
    const { contents } = JSON.parse(init.body);
    const question = contents.at(-1).parts[0].text.split('\n\n').at(-1);   // two questions in a row arrive as one
    if (/\bfail\b/.test(question)) return new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'made to fail' } }), { status: 400 });
    const long = /\blong\b/.test(question);   // as good as endless: a test that asks for it stops it
    if (/\bponder\b/.test(question)) return new Response(new ReadableStream({ start(controller) { init.signal.addEventListener('abort', () => controller.error(init.signal.reason)); } }));   // for ever
    const words = long ? Array.from({ length: 5000 }, (_, i) => `word${i} `) : ['You ', 'asked: ', `**${question}** `, `(turn ${contents.length})`];
    return new Response(new ReadableStream({
        async start(controller) {
            let gone = false;
            init.signal.addEventListener('abort', () => { gone = true; try { controller.error(init.signal.reason); } catch { /* finished */ } });
            for (const word of words) {
                if (gone) return;
                controller.enqueue(chunk(word));
                await new Promise((resolve) => setTimeout(resolve, long ? 20 : 5));
            }
            if (!gone) { controller.enqueue(chunk('', 'STOP')); controller.close(); }
        },
    }));
}

const video = (id, title) => ({ videoRenderer: { videoId: id, title: { simpleText: title }, ownerText: { simpleText: 'A channel' }, viewCountText: { simpleText: '7 views' }, lengthText: { simpleText: '0:06' } } });
const results = () => new Response(`<script>var ytInitialData = ${JSON.stringify({ contents: [video('HLSVIDEO001', 'First <b>video</b>'), video('GONEVIDEO01', 'Second video'), video('DEADVIDEO01', 'Third video')] })};</script>`);

// A few seconds of test picture (test/fixtures/hls). Of DEADVIDEO01 there are only the playlists.
function googlevideo(url) {
    const name = path.basename(new URL(url).pathname);
    const file = path.join(__dirname, '..', 'fixtures', 'hls', name);
    if (url.includes('DEADVIDEO01') && !name.endsWith('.m3u8')) return new Response('', { status: 404 });
    return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response('', { status: 404 });
}

globalThis.fetch = async (url, init) => {
    const { hostname } = new URL(url);
    if (hostname === 'generativelanguage.googleapis.com') return gemini(init);
    if (hostname === 'www.youtube.com') return results();
    if (hostname.endsWith('.googlevideo.com')) return googlevideo(url);
    throw new TypeError('fetch failed', { cause: { code: 'EBLOCKED' } });
};
