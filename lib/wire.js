'use strict';

// ─── Sending to WebSocket clients (chat and call signalling) ───

// A client that reads more slowly than it is written to is dropped once this much is waiting for it.
// It reconnects and catches up, instead of its backlog piling up in the server's memory.
const MAX_BACKLOG_BYTES = 1024 * 1024;

/** Sends text that is already JSON, so one message to a whole room is only serialised once. */
function sendRaw(ws, data) {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > MAX_BACKLOG_BYTES) { ws.terminate(); return; }
    try { ws.send(data); } catch { /* socket went away */ }
}

const send = (ws, payload) => sendRaw(ws, JSON.stringify(payload));

/** An error the client shows as it is; `code` marks the ones it acts on. */
const fail = (ws, message, code) => send(ws, { type: 'error', code, message });

function broadcast(room, payload, except) {
    const data = JSON.stringify(payload);
    for (const client of room.clients) if (client !== except) sendRaw(client, data);
}

module.exports = { MAX_BACKLOG_BYTES, sendRaw, send, fail, broadcast };
