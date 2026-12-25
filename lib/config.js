'use strict';

// ─── Configuration ───
// One frozen object for the whole server, built from the environment by env.js. A .env file next to
// package.json is read when present; variables already set in the real environment win over it, and
// on a host such as Vercel the values simply come from the project settings. Tests (NODE_ENV=test)
// never read .env, so a developer's own settings cannot leak into them.

const fs = require('fs');
const path = require('path');
const { parseEnv } = require('util');
const { loadConfig, ConfigError, ROOT } = require('./env');

function readEnvFile() {
    const file = path.join(ROOT, '.env');
    let bytes;
    try { bytes = fs.readFileSync(file); }
    catch (err) {
        if (err.code === 'ENOENT') return '';
        throw new ConfigError([`${file} is there but could not be read (${err.code})`]);
    }
    // Windows editors may mark the file with an invisible first character, and ">" in Windows PowerShell writes UTF-16.
    return bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8').replace(/^\ufeff/, '');
}

let envFileKeys = [];
if (process.env.NODE_ENV !== 'test') {
    const values = parseEnv(readEnvFile());
    envFileKeys = Object.keys(values);
    for (const [name, value] of Object.entries(values)) {
        if (process.env[name] === undefined) process.env[name] = value;
    }
}

module.exports = loadConfig(process.env, envFileKeys);
