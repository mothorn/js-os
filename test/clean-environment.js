'use strict';

// Loaded before every test file (node --require, see package.json): JS OS settings that happen to be set in
// the shell of whoever runs the tests must not change what they test.

const fs = require('node:fs');
const path = require('node:path');

const example = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
const names = [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map(([, name]) => name);
for (const name of names) if (name !== 'NODE_ENV') delete process.env[name];
delete process.env.VERCEL;

/** The same for a server started in this folder, which would read the .env there: a variable that is set, if only to nothing, wins over it. */
exports.noSettings = Object.fromEntries(names.map((name) => [name, '']));
