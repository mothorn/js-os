'use strict';

process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsos-ytdlp-'));
process.env.JSOS_CACHE_DIR = cacheDir;
process.env.PATH = '';   // no yt-dlp of this machine's own

const crypto = require('node:crypto');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const ytdlp = require('../../lib/ytdlp');

after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
const installed = path.join(cacheDir, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const asset = ytdlp.releaseAsset();
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// GitHub, as far as the updater is concerned.
function github(t, release) {
    const asked = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
        asked.push(url);
        if (release.down) throw new TypeError('fetch failed');
        const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${release.tag}/`;
        if (url === 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/' + asset) return new Response(null, { status: 302, headers: { location: release.elsewhere || base + asset } });
        if (url === base + 'SHA2-256SUMS') return new Response(`${sha256('other')}  other\n${release.sum || sha256(release.binary)}  ${asset}\n`);
        if (url === base + asset) return new Response(release.binary);
        return new Response('', { status: 404 });
    });
    return asked;
}

test('the build for each platform', () => {
    const cases = [
        ['linux', 'x64', false, 'yt-dlp_linux'], ['linux', 'arm64', false, 'yt-dlp_linux_aarch64'], ['linux', 'x64', true, 'yt-dlp_musllinux'],
        ['linux', 'arm64', true, 'yt-dlp_musllinux_aarch64'], ['linux', 'arm', false, null], ['darwin', 'arm64', false, 'yt-dlp_macos'], ['darwin', 'x64', false, 'yt-dlp_macos'],
        ['win32', 'x64', false, 'yt-dlp.exe'], ['win32', 'arm64', false, 'yt-dlp_arm64.exe'], ['win32', 'ia32', false, 'yt-dlp_x86.exe'], ['freebsd', 'x64', false, null],
    ];
    for (const [platform, arch, musl, expected] of cases) assert.equal(ytdlp.releaseAsset(platform, arch, musl), expected, `${platform} ${arch} ${musl}`);
});

test('checksums are matched by exact file name', () => {
    const sums = `${'a'.repeat(64)}  yt-dlp\n${'b'.repeat(64)}  yt-dlp_linux\n${'c'.repeat(64)} *yt-dlp_macos\nnonsense\n`;
    assert.equal(ytdlp.checksumFor(sums, 'yt-dlp_linux'), 'b'.repeat(64));
    assert.equal(ytdlp.checksumFor(sums, 'yt-dlp_macos'), 'c'.repeat(64));
    assert.equal(ytdlp.checksumFor(sums, 'yt-dlp_linux_aarch64'), null);
});

test('only a listed part of the environment reaches yt-dlp', () => {
    const env = ytdlp.childEnv({ PATH: '/bin', https_proxy: 'http://proxy', LC_ALL: 'C', Path: 'C:\\', GEMINI_API_KEY: 'k', TURN_PASSWORD: 'p', NODE_OPTIONS: '--x', AWS_SECRET_ACCESS_KEY: 's' });
    assert.deepEqual(Object.keys(env).sort(), ['LC_ALL', 'PATH', 'PYTHONIOENCODING', 'Path', 'TEMP', 'TMP', 'TMPDIR', 'https_proxy']);
});

test('installing and updating', { skip: !asset && 'no yt-dlp build for this platform' }, async (t) => {
    const release = { tag: '2030.01.01', binary: 'version one' };
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);

    await t.test('a download that does not match its checksum is never installed', async (t) => {
        github(t, { ...release, sum: sha256('something else') });
        await assert.rejects(ytdlp.ensure(), /checksum/);
        assert.equal(fs.existsSync(installed), false);
        assert.deepEqual(fs.readdirSync(path.join(cacheDir, 'tmp')), []);
        assert.equal(ytdlp.status().failed, true);
    });

    await t.test('after a failure there is a pause before the next try', async (t) => {
        const asked = github(t, release);
        await assert.rejects(ytdlp.ensure(), /unavailable/);
        assert.equal(ytdlp.ready(), false);
        assert.equal(asked.length, 0);
        now += 6 * 60 * 1000;
    });

    await t.test('a release that is not where releases live is refused', async (t) => {
        github(t, { ...release, elsewhere: 'https://evil.example/yt-dlp' });
        await assert.rejects(ytdlp.ensure(), /could not find the latest/);
        now += 6 * 60 * 1000;
    });

    await t.test('the first use downloads it, once for everyone who is waiting', async (t) => {
        const asked = github(t, release);
        const [a, b] = await Promise.all([ytdlp.ensure(), ytdlp.ensure()]);
        assert.equal(a, installed);
        assert.equal(b, installed);
        assert.equal(fs.readFileSync(installed, 'utf8'), 'version one');
        assert.equal(asked.filter((url) => url.endsWith('/' + release.tag + '/' + asset)).length, 1);
        assert.equal(ytdlp.ready(), true);
        if (process.platform !== 'win32') assert.ok(fs.statSync(installed).mode & 0o100, 'executable');
    });

    const settle = async (done) => { for (let i = 0; i < 2000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5)); };
    const contents = () => { try { return fs.readFileSync(installed, 'utf8'); } catch { return ''; } };   // while it is being replaced there can be none
    const age = (days) => { const then = new Date(now - days * 86400_000); fs.utimesSync(installed, then, then); };

    await t.test('a current copy is not downloaded again', async (t) => {
        const asked = github(t, release);
        now += 2 * 60 * 60 * 1000;
        age(3);
        await ytdlp.ensure();
        await settle(() => now - fs.statSync(installed).mtimeMs < 60_000 * 60 * 3 && asked.length >= 2);
        assert.ok(asked.length === 2 && asked.every((url) => !url.endsWith('/' + release.tag + '/' + asset)), asked.join('\n'));
        await ytdlp.ensure();
        assert.equal(asked.length, 2, 'and not asked about again right away');
    });

    await t.test('a server that stays up still gets new versions, without making anyone wait', async (t) => {
        github(t, { tag: '2030.02.02', binary: 'version two' });
        now += 2 * 60 * 60 * 1000;
        age(3);
        assert.equal(await ytdlp.ensure(), installed);
        await settle(() => contents() === 'version two');
        assert.equal(contents(), 'version two');
    });

    await t.test('a running copy that cannot be replaced (Windows) is moved aside', async (t) => {
        github(t, { tag: '2030.03.03', binary: 'version three' });
        const rename = fs.promises.rename;
        let refused = false;
        t.mock.method(fs.promises, 'rename', async (from, to) => {
            if (to === installed && !refused) { refused = true; throw Object.assign(new Error('in use'), { code: 'EPERM' }); }
            return rename(from, to);
        });
        now += 2 * 60 * 60 * 1000;
        age(3);
        await ytdlp.ensure();
        await settle(() => contents() === 'version three');
        assert.equal(refused, true);
        assert.equal(contents(), 'version three');
    });

    await t.test('an update that fails leaves the working copy alone', async (t) => {
        const asked = github(t, { ...release, down: true });
        now += 2 * 60 * 60 * 1000;
        age(3);
        assert.equal(await ytdlp.ensure(), installed);
        await settle(() => asked.length > 0 && !ytdlp.status().downloading);
        assert.equal(contents(), 'version three');
        assert.equal(ytdlp.ready(), true);
    });
});

test('what killed runs left behind is cleared, what is in use is not', async () => {
    const temp = path.join(cacheDir, 'tmp');
    fs.mkdirSync(path.join(temp, '_MEIold'), { recursive: true });
    fs.writeFileSync(path.join(temp, '_MEIold', 'library'), 'x');
    fs.mkdirSync(path.join(temp, '_MEInew'));
    const hourAgo = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(temp, '_MEIold'), hourAgo, hourAgo);
    fs.writeFileSync(installed + '.old', 'x');
    await ytdlp.prepare();
    assert.deepEqual(fs.readdirSync(temp), ['_MEInew']);
    assert.equal(fs.existsSync(installed + '.old'), false);
});

test('a copy found on this machine stands in for a download that failed, until one succeeds', { skip: !asset && 'no yt-dlp build for this platform' }, async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'jsos-path-'));
    const found = path.join(folder, path.basename(installed));
    fs.writeFileSync(found, 'an old one', { mode: 0o755 });
    fs.rmSync(installed);
    process.env.PATH = folder;
    t.after(() => { process.env.PATH = ''; fs.rmSync(folder, { recursive: true, force: true }); });
    delete require.cache[require.resolve('../../lib/ytdlp')];
    const fresh = require('../../lib/ytdlp');   // as after a restart
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const release = { tag: '2031.01.01', binary: 'the real one', down: true };
    const asked = github(t, release);
    assert.equal(await fresh.ensure(), found);
    release.down = false;
    await fresh.ensure();
    assert.equal(asked.length, 1, 'not right away');
    now += 2 * 60 * 60 * 1000;
    assert.equal(await fresh.ensure(), found, 'nobody waits for it');
    for (let i = 0; i < 2000 && !fresh.status().managed; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await fresh.ensure(), installed);
});
