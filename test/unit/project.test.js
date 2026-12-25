'use strict';

// Things that live in two places and must not drift apart, and files nobody is meant to edit by hand.

process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('the version is the same everywhere it is written', () => {
    const { version } = JSON.parse(read('package.json'));
    assert.match(read('public/scripts/desktop.js'), new RegExp(`JSOS_VERSION = '${version.replaceAll('.', '\\.')}'`));
    assert.equal(JSON.parse(read('package-lock.json')).version, version);
});

test('vercel.json sends the same security headers as the server', () => {
    const { SECURITY_HEADERS } = require('../../lib/http');
    const rule = JSON.parse(read('vercel.json')).headers.find((entry) => entry.source === '/(.*)');
    assert.deepEqual(Object.fromEntries(rule.headers.map(({ key, value }) => [key, value])), { ...SECURITY_HEADERS });
});

test('the service worker caches exactly what index.html loads', () => {
    const html = read('public/index.html');
    const used = new Set(['/index.html']);
    for (const [, file] of html.matchAll(/(?:src|href)="([^"#:]+)"/g)) used.add('/' + file);
    for (const icon of JSON.parse(read('public/manifest.json')).icons) used.add('/' + icon.src);
    const list = /const SHELL_FILES = \[([^\]]*)\]/.exec(read('public/sw.js'))[1];
    const cached = new Set([...list.matchAll(/'([^']+)'/g)].map((match) => match[1]));
    assert.deepEqual([...cached].sort(), [...used].sort());
    for (const file of cached) assert.ok(fs.existsSync(path.join(ROOT, 'public', file)), file);
});

// The service worker of 4.1.0 asks the network for each file, waits four seconds and then takes its own copy, so on
// a slow line it made a page out of two versions. Where the scripts used to be it now gets an error, for which it
// takes its copy as well: people get either version, but whole.
test('nothing is where the scripts were up to 4.1.0', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'public', 'js')), false);
});

test('index.html needs nothing the security policy forbids', () => {
    const html = read('public/index.html');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, 'inline script');
    assert.doesNotMatch(html, /\sstyle=/, 'inline style');
    assert.doesNotMatch(html, /\son[a-z]+=/, 'inline handler');
    assert.doesNotMatch(html, /<style/, 'inline stylesheet');
});

test('the vendored hls.js is the published 1.7.3 build, unchanged', () => {
    const file = fs.readFileSync(path.join(ROOT, 'public/scripts/vendor/hls.min.js'));
    // sha256 of dist/hls.min.js in the npm package hls.js@1.7.3
    assert.equal(crypto.createHash('sha256').update(file).digest('hex'), 'a12e7ee1cd64a69dcdb314157e45dafcba705bfb0b1440b7935cb265d374423e');
});

test('source files are plain text', () => {
    const files = ['server.js', ...fs.readdirSync(path.join(ROOT, 'lib')).map((name) => 'lib/' + name),
        ...fs.readdirSync(path.join(ROOT, 'public/scripts')).filter((name) => name.endsWith('.js')).map((name) => 'public/scripts/' + name),
        ...fs.readdirSync(path.join(ROOT, 'public/scripts/apps')).map((name) => 'public/scripts/apps/' + name), 'public/sw.js'];
    for (const file of files) assert.doesNotMatch(read(file), /[\0\r]/, file);
});

test('no credentials are committed', { skip: !fs.existsSync(path.join(ROOT, '.git')) && 'not a git checkout' }, () => {
    const shapes = {
        'Google API key': /\bAIza[0-9A-Za-z_-]{35}\b|\bAQ\.[0-9A-Za-z_-]{30,}/,
        'private key': /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
        'GitHub token': /\bgh[pousr]_[0-9A-Za-z]{36,}|\bgithub_pat_[0-9A-Za-z_]{40,}/,
        'AWS key': /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,
        'other token': /\b(sk|rk|pk)[-_](live|test|proj|ant)[-_][0-9A-Za-z_-]{16,}|\bxox[abprs]-[0-9A-Za-z-]{10,}|\beyJ[0-9A-Za-z_-]{20,}\.eyJ[0-9A-Za-z_-]{20,}/,
    };
    const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    assert.ok(tracked.length > 30);
    assert.deepEqual(tracked.filter((file) => /(^|\/)\.env(\.|$)/.test(file)), ['.env.example']);
    for (const file of tracked) {
        const text = fs.existsSync(path.join(ROOT, file)) ? fs.readFileSync(path.join(ROOT, file), 'latin1') : '';
        for (const [what, shape] of Object.entries(shapes)) assert.ok(!shape.test(text), `${file} contains something that looks like a ${what}`);
    }
});

test('nothing at the root takes the place of server.js on Vercel', () => {
    // Its builder prefers these names over server.js as the entry point.
    for (const name of ['app', 'index']) for (const ext of ['js', 'cjs', 'mjs', 'ts']) assert.equal(fs.existsSync(path.join(ROOT, `${name}.${ext}`)), false, `${name}.${ext}`);
});
