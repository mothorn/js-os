'use strict';

// ═══════════════════════════════════════════════════════════
//  JS OS server — the process around the app in lib/app.js
//  Runs locally with `npm start` and unchanged on Vercel, which captures
//  the server through the listen() call below.
// ═══════════════════════════════════════════════════════════

const fs = require('fs');
const os = require('os');
const util = require('util');
const { engines } = require('./package.json');

// For what the person starting the server has to put right. Written synchronously: on Windows, what goes to
// a pipe is otherwise lost when the process ends right after.
function giveUp(text) {
    fs.writeSync(2, `\n  ${text}\n\n`);
    process.exit(1);
}

const [nodeRequired] = /\d[\d.]*/.exec(engines.node) || [''];
const nodeTooOld = process.versions.node.localeCompare(nodeRequired, 'en', { numeric: true }) < 0;
if (nodeTooOld && !util.parseEnv) giveUp(`JS OS needs Node.js ${nodeRequired} or newer; this is ${process.version}. Current versions: https://nodejs.org`);

let config;
try { config = require('./lib/config'); }
catch (err) {
    if (err.name !== 'ConfigError') throw err;
    giveUp('JS OS cannot start because of its configuration:\n\n' + err.problems.map((problem) => '    • ' + problem + '\n').join('') +
        '\n  Fix the values in .env (or the host\'s environment settings) and start again. .env.example explains each one.');
}

const { log, ANSI } = require('./lib/log');
let createApp;
try { ({ createApp } = require('./lib/app')); }
catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND' || !/module '[^./]/.test(err.message)) throw err;
    giveUp('The packages JS OS uses are not installed. Run "npm ci" in this folder, then start again.');
}
const tube = require('./lib/tube');
const ice = require('./lib/ice');

const app = createApp();
const { server } = app;

// A bug in one request must never take every room and call down with it.
process.on('uncaughtException', (err) => log.error('SERVER', 'Uncaught exception: ' + (err.stack || err.message)));
process.on('unhandledRejection', (err) => log.error('SERVER', 'Unhandled rejection: ' + (err instanceof Error && err.stack || err)));

// ─── Shutdown ───
// Answers and video segments on their way get a few seconds to finish (see app.close), which fits inside
// the ten that Docker and most process managers allow. A second Ctrl+C does not wait.
const SHUTDOWN_LIMIT_MS = 8000;
let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    log('SERVER', `${signal} received — shutting down`);
    tube.stop();
    // Drain the relay and release router mappings alongside; the backstop still bounds the whole shutdown.
    Promise.all([app.close(), ice.stop().catch(() => {})]).then(() => { log('SERVER', 'Shutdown complete'); process.exit(0); });
    setTimeout(() => process.exit(0), SHUTDOWN_LIMIT_MS).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
    if (err.code === 'EADDRINUSE') giveUp(`ERROR: port ${config.port} is already in use. Stop the other process or set PORT in .env.`);
    if (!server.listening) giveUp(`ERROR: cannot listen on ${config.host || 'this machine'}, port ${config.port} (${err.code || err.message}). Check HOST and PORT in .env; ports below 1024 need extra privileges.`);
    throw err;
});

// ─── Start ───
function printBanner() {
    const { yellow: Y, green: G, red: RED, dim: D, bold: B, reset: R } = ANSI;
    const width = 39;
    const row = (label, value, color = '') =>
        `  ${Y}║${R}  ${D}${label.padEnd(9)}${R}${color}${value.padEnd(width - 11)}${R}${Y}║${R}`;
    const title = '{ }  JS OS Server';
    const left = Math.floor((width - title.length) / 2);
    console.log('');
    console.log(`  ${Y}╔${'═'.repeat(width)}╗${R}`);
    console.log(`  ${Y}║${R}${' '.repeat(left)}${Y}${B}{ }${R}  ${B}JS OS Server${R}${' '.repeat(width - left - title.length)}${Y}║${R}`);
    console.log(`  ${Y}╠${'═'.repeat(width)}╣${R}`);
    console.log(row('URL', `http://localhost:${config.port}`, G));
    console.log(row('Node', process.version));
    console.log(row('OS', os.platform() + ' ' + os.arch()));
    console.log(row('Instance', app.instanceId));
    console.log(row('Gemini', config.gemini.apiKey ? config.gemini.model : 'missing API key', config.gemini.apiKey ? '' : RED));
    console.log(row('JS Tube', tube.playerMode() === 'native' ? 'built-in player (yt-dlp)' : 'YouTube embed'));
    console.log(row('Calls', ice.summary()));
    console.log(`  ${Y}╚${'═'.repeat(width)}╝${R}`);
    console.log('');
}

// The TURN relay comes up before the first caller can join, so nobody is handed a STUN-only list by accident.
ice.start().catch((err) => log.error('CALL', 'Call connectivity setup failed: ' + (err.stack || err.message))).then(() => {
    server.listen(config.port, config.host || undefined, () => {
        if (config.logFormat === 'pretty') printBanner();
        if (nodeTooOld) log.warn('SERVER', `Node.js ${process.version} is older than ${nodeRequired}, the oldest version JS OS is tested with`);
        for (const warning of config.warnings) log.warn('SERVER', warning);
        log('SERVER', `Ready on http://${config.host || 'localhost'}:${config.port}`);
        tube.prepare();
    });
});
