'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsos-tube-'));
process.env.JSOS_CACHE_DIR = cacheDir;
process.env.YTDLP_PATH = path.join(__dirname, '..', 'fixtures', 'fake-ytdlp.js');
process.env.TUBE_PLAYER = 'native';
process.env.GEMINI_API_KEY = 'must-not-reach-yt-dlp';
process.env.TURN_SECRET = 'must-not-reach-yt-dlp-either';

const { startApp, fakeUpstream, until } = require('../helpers');
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../lib/config');
const tube = require('../../lib/tube');
const ytdlp = require('../../lib/ytdlp');

const skip = process.platform === 'win32' ? 'the fake yt-dlp is a script, which Windows cannot start as a program' : false;

let app;
before(async (t) => { app = await startApp(t); await ytdlp.prepare(); await ytdlp.ensure(); });
beforeEach(() => app.app.limiter.buckets.clear());
after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Default",URI="https://manifest.googlevideo.com/audio.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="vtt",NAME="English",URI="https://manifest.googlevideo.com/subs.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a",SUBTITLES="vtt"
hd.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1280x720,CODECS="vp09.00.31.08",AUDIO="a"
https://manifest.googlevideo.com/vp9.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4000,RESOLUTION=1920x1080,CODECS="avc1.640028",AUDIO="a"
https://manifest.googlevideo.com/fullhd.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=500,RESOLUTION=640x360,CODECS="avc1.4d401e",AUDIO="a"
https://evil.example/steal.m3u8
`;
const VARIANT = '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nhttps://rr1.googlevideo.com/seg0.ts\n#EXTINF:5,\nhttps://rr1.googlevideo.com/seg1.ts\n#EXT-X-ENDLIST\n';
const get = (file, headers = {}) => fetch(`${app.base}/api/tube/hls/${file}`, { headers: { 'x-jsos': '1', ...headers } });
const lastRun = () => JSON.parse(fs.readFileSync(path.join(cacheDir, 'tmp', 'last-run.json'), 'utf8'));

function youtube(t, override = () => undefined) {
    return fakeUpstream(t, app.base, (url, init) => override(url, init) || (
        /master\.m3u8$/.test(url) ? new Response(MASTER)
            : /\.m3u8$/.test(url) ? new Response(VARIANT)
                : new Response('segment bytes', { headers: { 'content-length': '13' } })));
}

test('a video plays through this server only: every address is ours, every request goes to googlevideo.com', { skip }, async (t) => {
    const calls = youtube(t);
    const master = await get('HLSVIDEO001/master.m3u8');
    assert.equal(master.status, 200);
    assert.equal(master.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    assert.equal(await master.text(), `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Default",URI="v0.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"
v1.m3u8
`);
    assert.equal(await (await get('HLSVIDEO001/v1.m3u8')).text(), '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\ns1-0.ts\n#EXTINF:5,\ns1-1.ts\n#EXT-X-ENDLIST\n');
    const segment = await get('HLSVIDEO001/s1-1.ts', { range: 'bytes=0-4' });
    assert.equal(await segment.text(), 'segment bytes');
    assert.equal(calls.at(-1).url, 'https://rr1.googlevideo.com/seg1.ts');
    assert.equal(calls.at(-1).init.headers.Range, 'bytes=0-4');
    for (const { url } of calls) assert.match(url, /^https:\/\/[a-z0-9]+\.googlevideo\.com\//);
    assert.equal((await get('HLSVIDEO001/s1-9.ts')).status, 404);
    assert.equal((await get('HLSVIDEO001/v7.m3u8')).status, 404);
    assert.equal((await get('../../../etc/passwd')).status, 404);
});

test('yt-dlp is started with nothing it could give away and nothing that could change what it does', { skip }, async (t) => {
    youtube(t);
    await get('NOHLSVIDEO1/master.m3u8');
    const { args, env } = lastRun();
    assert.ok(!JSON.stringify(env).includes('must-not-reach'));
    assert.equal(env.GEMINI_API_KEY, undefined);
    assert.ok(env.PATH);
    assert.equal(env.TMPDIR, path.join(cacheDir, 'tmp'));
    assert.ok(args.includes('--ignore-config') && args.includes('--no-plugin-dirs'));
    assert.deepEqual(args.slice(-2), ['--', 'https://www.youtube.com/watch?v=NOHLSVIDEO1']);
});

test('videos the relay cannot play are turned down so the page can use the YouTube player', { skip }, async (t) => {
    youtube(t);
    for (const [id, status] of [['NOHLSVIDEO1', 422], ['LIVEVIDEO01', 422], ['EVILVIDEO01', 422], ['WARNVIDEO01', 422], ['GONEVIDEO01', 502], ['JUNKVIDEO01', 502]]) {
        const answer = await get(id + '/master.m3u8');
        assert.equal(answer.status, status, id);
        assert.doesNotMatch((await answer.json()).error, /yt-dlp|\/|Error:/, 'no internals');
    }
});

test('an upstream that misbehaves gets a 502, never a 500', { skip }, async (t) => {
    let answer;
    youtube(t, (url) => (/hd\.m3u8$/.test(url) ? answer() : undefined));
    await get('HLSVIDEO002/master.m3u8');
    answer = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('#EXTM3U\n')); setTimeout(() => controller.error(new TypeError('terminated')), 10); } }));
    assert.equal((await get('HLSVIDEO002/v1.m3u8')).status, 502);
    answer = () => new Response('<html>');
    assert.equal((await get('HLSVIDEO002/v1.m3u8')).status, 502);
    answer = () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
    assert.equal((await get('HLSVIDEO002/v1.m3u8')).status, 502, 'a redirect off googlevideo.com is not followed');
    answer = () => new Response('#EXTM3U\n#EXTINF:5,\nhttp://127.0.0.1/admin\n');
    assert.equal((await get('HLSVIDEO002/v1.m3u8')).status, 502);
});

test('someone watching is not interrupted when the video is resolved anew or its old addresses fail late', { skip }, async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let releaseStraggler;
    let dead = false;
    youtube(t, (url) => (dead && /seg0/.test(url) ? new Promise((resolve) => { releaseStraggler = () => resolve(new Response('gone', { status: 404 })); }) : undefined));
    await get('HLSVIDEO001/master.m3u8');
    await get('HLSVIDEO001/v1.m3u8');
    dead = true;
    const straggler = get('HLSVIDEO001/s1-0.ts');
    await until(() => releaseStraggler, 'the segment is asked for');
    now += 3 * 60 * 60 * 1000;   // someone else presses play three hours later
    assert.equal((await get('HLSVIDEO001/master.m3u8')).status, 200);
    releaseStraggler();
    assert.equal((await straggler).status, 502);
    const next = await get('HLSVIDEO001/s1-1.ts');   // the first viewer, still on the old playlist
    assert.equal(next.status, 200);
    now += 6 * 60 * 60 * 1000;
    assert.equal((await get('HLSVIDEO001/s1-1.ts')).status, 404, 'past the life of the addresses');
});

test('while a video is resolved for someone new, and if that fails, the one watching it keeps going', { skip }, async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let answer = null;
    youtube(t, (url) => (answer && /master/.test(url) ? answer : undefined));
    await get('HLSVIDEO002/master.m3u8');
    await get('HLSVIDEO002/v1.m3u8');
    now += 3 * 60 * 60 * 1000;
    let release;
    answer = new Promise((resolve) => { release = resolve; });
    const opening = get('HLSVIDEO002/master.m3u8');
    await new Promise((resolve) => setTimeout(resolve, 200));   // yt-dlp has run, the playlist is on its way
    assert.equal((await get('HLSVIDEO002/s1-0.ts')).status, 200);
    release(new Response('no', { status: 403 }));
    assert.equal((await opening).status, 502);
    assert.equal((await get('HLSVIDEO002/s1-1.ts')).status, 200);
    answer = null;
    assert.equal((await get('HLSVIDEO002/master.m3u8')).status, 200, 'and the next one to open it gets it');
});

test('a run that hangs ends with the server', { skip }, async (t) => {
    youtube(t);
    const hanging = get('HANGVIDEO01/master.m3u8');
    const marker = path.join(cacheDir, 'tmp', 'hanging');
    await until(() => fs.existsSync(marker), 'yt-dlp runs');
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    assert.doesNotThrow(() => process.kill(pid, 0));
    tube.stop();
    assert.equal((await hanging).status, 502);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('opening videos is limited, watching an open one is not', { skip }, async (t) => {
    youtube(t);
    await get('HLSVIDEO001/master.m3u8');
    let limited = null;
    for (let i = 0; i < 40 && !limited; i++) { const answer = await get('NOHLSVIDEO1/master.m3u8'); if (answer.status === 429) limited = answer; }
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal((await get('HLSVIDEO001/master.m3u8')).status, 200);
});

test('one visitor cannot take all the places for videos on their way', { skip }, async (t) => {
    const { maxSegmentsPerVisitor } = config.tube;
    const hold = [];
    youtube(t, (url) => (/seg0/.test(url) ? new Promise((resolve) => hold.push(() => resolve(new Response('x')))) : undefined));
    await get('HLSVIDEO001/master.m3u8');
    await get('HLSVIDEO001/v1.m3u8');
    const asked = Array.from({ length: maxSegmentsPerVisitor }, () => get('HLSVIDEO001/s1-0.ts'));
    await until(() => hold.length === maxSegmentsPerVisitor, 'all of them are on their way');
    const refused = await get('HLSVIDEO001/s1-1.ts');
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('retry-after'), '2');
    for (const release of hold) release();
    for (const answer of await Promise.all(asked)) await answer.text();
    assert.equal((await get('HLSVIDEO001/s1-1.ts')).status, 200);
});

test('a video is only looked up for our own pages', { skip }, async (t) => {
    youtube(t);
    const elsewhere = () => fetch(`${app.base}/api/tube/hls/WARNVIDEO01/master.m3u8`);
    assert.equal((await elsewhere()).status, 403);
    await get('HLSVIDEO001/master.m3u8');
    assert.equal((await fetch(`${app.base}/api/tube/hls/HLSVIDEO001/master.m3u8`)).status, 200, 'players read an open one again without the header');
});
