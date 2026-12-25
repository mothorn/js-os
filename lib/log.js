'use strict';

// ─── Logger (pretty for terminals, JSON for hosted logs) ───
// log(category, message) writes an info line; log.debug, log.warn and log.error write at the other
// levels. LOG_LEVEL hides everything below it: per-message and per-connection chatter is debug.
// Room codes and chat text never reach the log; a room code is all it takes to join a room.

const config = require('./config');

const ANSI = {
    reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
    yellow: '\x1b[33m', green: '\x1b[32m', cyan: '\x1b[36m',
    red: '\x1b[31m', magenta: '\x1b[35m', white: '\x1b[37m', gray: '\x1b[90m',
};

const COLORS = {
    SERVER: ANSI.green, HTTP: ANSI.gray, WS: ANSI.cyan, CHAT: ANSI.yellow,
    CALL: ANSI.magenta, JSTUBE: ANSI.cyan, AI: ANSI.cyan,
};

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[config.logLevel];

// User-supplied text never gets to inject newlines or escape codes into the log.
function clean(text) {
    return String(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0')).slice(0, 1000);
}

function write(level, category, msg) {
    if (LEVELS[level] < threshold) return;
    const safeMsg = clean(msg);
    if (config.logFormat === 'json') {
        console.log(JSON.stringify({ time: new Date().toISOString(), level, category, msg: safeMsg }));
        return;
    }
    const time = new Date().toLocaleTimeString('en-US', { hour12: false });
    const label = level === 'error' ? 'ERROR' : level === 'warn' ? 'WARN' : category;
    const color = level === 'error' ? ANSI.red : level === 'warn' ? ANSI.yellow : COLORS[category] || ANSI.white;
    const prefix = `${ANSI.dim}${time}${ANSI.reset} ${color}${ANSI.bold}${label.padEnd(6)}${ANSI.reset} ${ANSI.dim}│${ANSI.reset}`;
    console.log(`${prefix} ${safeMsg}`);
}

function log(category, msg) { write('info', category, msg); }
log.debug = (category, msg) => write('debug', category, msg);
log.warn = (category, msg) => write('warn', category, msg);
log.error = (category, msg) => write('error', category, msg);

// For what a stranger can make happen thousands of times a second: one line per `key` and minute, so that
// nobody can fill the disk through the log.
const recent = new Map();
log.sparing = (key, level, category, msg) => {
    const now = Date.now();
    if (Math.abs(now - (recent.get(key) ?? -Infinity)) < 60000) return;
    recent.delete(key);
    recent.set(key, now);
    if (recent.size > 500) recent.delete(recent.keys().next().value);
    write(level, category, msg);
};

module.exports = { log, ANSI };
