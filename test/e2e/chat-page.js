'use strict';

// JS Chat as its users handle it, and what they can see of it.

const { open } = require('./harness');

async function enterRoom(page, name, code) {
    await open(page, 'chat');
    await page.fill('#lobby-username', name);
    if (code) { await page.fill('#lobby-code', code); await page.click('#btn-join'); } else await page.click('#btn-create');
    await page.waitForSelector('#chat-view:not([hidden])');
    return page.textContent('#room-code-display');
}
async function say(page, text) { await page.fill('#message', text); await page.press('#message', 'Enter'); }
/** The conversation as a reader sees it: what the room has, then what is still waiting. */
const log = (page) => page.$$eval('#messages > div:not(.unsent-messages) > p:first-child', (lines) => lines.map((line) => line.textContent));
const waiting = (page) => page.$$eval('#messages .unsent-messages > div > p:first-child', (lines) => lines.map((line) => line.textContent));
const notes = (page) => page.$$eval('#messages > p.system-msg', (lines) => lines.map((line) => line.textContent));
const until = (page, condition, arg) => page.waitForFunction(condition, arg);
const hears = (page, text) => until(page, (wanted) => [...document.querySelectorAll('#messages > div:not(.unsent-messages) > p:first-child')].some((line) => line.textContent === wanted), text);
const status = (page, text) => page.waitForFunction((wanted) => document.getElementById('chat-status-right').textContent.startsWith(wanted), text, { timeout: 20000 });   // the waits between attempts grow

module.exports = { enterRoom, say, log, waiting, notes, until, hears, status };
