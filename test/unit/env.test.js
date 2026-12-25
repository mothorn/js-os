'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, ConfigError, ROOT } = require('../../lib/env');

const problemsOf = (source) => {
    try { loadConfig(source); } catch (err) { assert.ok(err instanceof ConfigError); return err.problems; }
    return [];
};

test('an empty environment gives a working development setup', () => {
    const config = loadConfig({});
    assert.equal(config.port, 8080);
    assert.equal(config.logFormat, 'pretty');
    assert.equal(config.trustProxy, false);
    assert.equal(config.gemini.apiKey, '');
    assert.equal(config.gemini.model, 'gemini-3.6-flash');
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0], /GEMINI_API_KEY is not set/);
});

test('the configuration cannot be changed once it is loaded', () => {
    const config = loadConfig({});
    assert.throws(() => { config.port = 1; }, TypeError);
    assert.throws(() => { config.limits.rate.ai.max = 1e9; }, TypeError);
});

test('every malformed value is reported at once, by name', () => {
    const problems = problemsOf({
        PORT: '80a', NODE_ENV: 'prod', TRUST_PROXY: 'maybe', LOG_LEVEL: 'loud', LOG_FORMAT: 'xml', MAX_PER_IP: '-3', ALLOWED_ORIGINS: 'example.com',
        ALLOWED_HOSTS: 'https://example.com', TUBE_PLAYER: 'vhs', TURN_URLS: 'turn.example.com', TURN_RELAY_PORTS: '50010-50000', TURN_PORT: '70000',
        GEMINI_MODEL: 'a b', GEMINI_THINKING_LEVEL: 'extreme', PUBLIC_IP: '300.1.1.1',
    });
    for (const name of ['PORT', 'NODE_ENV', 'TRUST_PROXY', 'LOG_LEVEL', 'LOG_FORMAT', 'MAX_PER_IP', 'ALLOWED_ORIGINS', 'ALLOWED_HOSTS', 'TUBE_PLAYER',
        'TURN_URLS', 'TURN_RELAY_PORTS', 'TURN_PORT', 'GEMINI_MODEL', 'GEMINI_THINKING_LEVEL', 'PUBLIC_IP']) {
        assert.ok(problems.some((problem) => problem.startsWith(name + ' ')), `${name} is not mentioned in:\n${problems.join('\n')}`);
    }
});

test('a malformed key is reported without printing it', () => {
    for (const key of ['AIza secret with spaces', 'AIzaSy-secret\u200b', 'AIzaSy-secret…']) {
        const problems = problemsOf({ GEMINI_API_KEY: key });
        assert.equal(problems.length, 1, key);
        assert.doesNotMatch(problems[0], /secret/);
    }
});

test('only addresses that browsers accept go into the list for calls', () => {
    // One of these is enough for RTCPeerConnection to refuse the whole list.
    const bad = { STUN_URLS: ['stun:host:99999', 'stun:host:0', 'stun:host:abc', 'stun:host:1:2', 'stun:user@host', 'stun:host?transport=udp', 'stun:', 'stun:2001:db8::1', 'turn:host'],
        TURN_URLS: ['turn:host:3478?transport=tls', 'turn:host?foo=bar', 'turn:host:3478?', 'turn:host:3478&transport=udp', 'turn:user@host', 'stun:host'] };
    for (const [name, urls] of Object.entries(bad)) for (const url of urls) assert.equal(problemsOf({ [name]: url }).length, 1, url);
    const good = { STUN_URLS: 'stun:stun.example.com, stun:192.0.2.1:3478, stuns:[2001:db8::1]:5349', TURN_URLS: 'turn:turn.example.com:3478?transport=udp,turns:turn.example.com:443?transport=tcp,turn:[2001:db8::1]' };
    assert.equal(problemsOf({ ...good, TURN_SECRET: 'x' }).length, 0);
});

test('the relay and the website cannot share a port', () => {
    assert.match(problemsOf({ PORT: '3478', TURN_PORT: '3478' })[0], /TURN_PORT and PORT must differ/);
});

test('relative paths mean the project folder, wherever the server is started from', () => {
    const { tube } = loadConfig({ YTDLP_PATH: './tools/yt-dlp', JSOS_CACHE_DIR: './elsewhere' });
    assert.equal(tube.ytdlpPath, path.join(ROOT, 'tools', 'yt-dlp'));
    assert.equal(tube.cacheDir, path.join(ROOT, 'elsewhere'));
    assert.equal(loadConfig({}).tube.ytdlpPath, '');
});

test('common spellings of the same value are accepted', () => {
    for (const yes of ['true', 'TRUE', '1', 'yes', 'on', ' true ']) assert.equal(loadConfig({ TRUST_PROXY: yes }).trustProxy, true, yes);
    for (const no of ['false', '0', 'no', 'off', '']) assert.equal(loadConfig({ TRUST_PROXY: no }).trustProxy, false, no);
    assert.equal(loadConfig({ TUBE_PLAYER: 'Embed' }).tube.player, 'embed');
    assert.deepEqual([...loadConfig({ ALLOWED_ORIGINS: 'https://Example.com/, http://localhost:3000' }).allowedOrigins], ['https://example.com', 'http://localhost:3000']);
    assert.equal(loadConfig({ GEMINI_MODEL: 'models/gemini-3.6-flash' }).gemini.model, 'gemini-3.6-flash');
});

test('the placeholder key from .env.example counts as no key', () => {
    const config = loadConfig({ GEMINI_API_KEY: 'YOUR-KEY-HERE' });
    assert.equal(config.gemini.apiKey, '');
    assert.match(config.warnings.join('\n'), /placeholder/);
});

test('names in .env that have no effect are pointed out', () => {
    const about = (...names) => loadConfig({ GEMINI_API_KEY: 'x' }, names).warnings.join('\n');
    assert.match(about('GEMINI_KEY'), /GEMINI_KEY, which JS OS does not read/);
    assert.match(about('NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS'), /NODE_USE_ENV_PROXY, NODE_EXTRA_CA_CERTS, which Node\.js reads before it reads \.env/);
    assert.equal(about('HTTPS_PROXY', 'SSL_CERT_FILE', 'TZ', 'PORT', 'NODE_ENV'), '');
});

test('PUBLIC_HOST is one of the allowed hosts, but does not turn the check on by itself', () => {
    assert.deepEqual([...loadConfig({ ALLOWED_HOSTS: 'a.example', PUBLIC_HOST: 'Home.example' }).allowedHosts], ['a.example', 'home.example']);
    assert.deepEqual([...loadConfig({ PUBLIC_HOST: 'home.example' }).allowedHosts], []);
});

test('Vercel gets production settings by itself', () => {
    const config = loadConfig({ VERCEL: '1' });
    assert.equal(config.logFormat, 'json');
    assert.equal(config.trustProxy, true);
    assert.ok(!config.tube.cacheDir.startsWith(ROOT), 'only the temp directory is writable there');
});

test('.env.example documents every variable, and only variables that exist', () => {
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    const documented = new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]));
    const known = new Set(loadConfig({}).variables.filter((name) => name !== 'VERCEL'));   // set by the platform
    assert.deepEqual([...known].filter((name) => !documented.has(name)), [], 'missing from .env.example');
    assert.deepEqual([...documented].filter((name) => !known.has(name)), [], 'in .env.example but not read by the server');
});

test('.env.example works as it is, and with every example value switched on', () => {
    const { parseEnv } = require('node:util');
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.deepEqual(problemsOf(parseEnv(example)), []);
    assert.deepEqual(problemsOf(parseEnv(example.replace(/^#\s*([A-Z][A-Z0-9_]+=)/gm, '$1'))), []);
});

test('an answer has a maximum length, unless the model is told to think hard: thinking counts towards it', () => {
    const longest = (level) => loadConfig({ GEMINI_THINKING_LEVEL: level }).gemini.maxOutputTokens;
    assert.deepEqual(['', 'minimal', 'low'].map(longest), [16384, 16384, 16384]);
    assert.deepEqual(['medium', 'high', 'default'].map(longest), [0, 0, 0]);
});
