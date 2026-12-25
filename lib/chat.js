'use strict';

// ─── JS Chat: room-based chat over WebSocket (/ws/chat) ───
// Client → server: create {username, v} · join {username, code, session?, v, after?} · message {message, image, id?}
//                  · get-image {ts} · ping
// Server → client: joined {code, username, session, history, users, protocol} · message · image {ts, image | later} · system · users
//                  · duplicate {id} · pong · error {code?, id?, message}
// Error codes a client acts on: name-taken · not-found (no such room) · slow-down (not refused; send it again later)
//
// The session token lets a client that lost its socket take its own name back when it rejoins.
// A message may carry an id chosen by its sender. Everyone receives it back, the sender included, so a
// client that was cut off mid-send can resend the same id after rejoining and the room still gets it once.
//
// Images travel apart from the messages they belong to. A message only says how large its image is
// (imageBytes; 0 when there was one that the room no longer keeps); each client then asks for the pictures
// it wants, one at a time, by the message's timestamp.
// Joining a room is instant however many pictures it holds, text never waits behind more than one of
// them, a slow client is sent only what it has asked for, and nobody downloads the picture they just sent.
// A rejoining client names the last message it has (after), so a reconnect costs what was missed
// instead of the whole history.
// Pages cached from before this protocol (no "v" in create/join) still get images inside the messages.

const config = require('./config');
const { log } = require('./log');
const { RoomRegistry, validateUsername, newSession } = require('./rooms');
const { MAX_BACKLOG_BYTES, sendRaw, send, fail, broadcast } = require('./wire');

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;
const PROTOCOL = 2;
const HOLD_MS = 1000;

// What a current client is sent for a message with a picture: everything but the picture.
function withoutImage(message) {
    if (!message.image) return message;
    const { image, ...rest } = message;
    return { ...rest, imageBytes: image.length };
}

// An older page gets its pictures inside one single frame, so only as many of the newest as leave it
// well under the backlog limit; the others arrive as text.
function fittingImages(history) {
    let budget = MAX_BACKLOG_BYTES * 0.75;
    return [...history].reverse().map((message) => {
        if (message.image) budget -= message.image.length;
        return message.image && budget < 0 ? { ...message, image: null } : message;
    }).reverse();
}

function attachChat(wss, ctx) {
    const rooms = new RoomRegistry('chat');
    const usersOf = (room) => [...room.clients].map(c => c.username).filter(Boolean);

    function deliver(room, message) {
        if (!message.image) return broadcast(room, message);
        const full = JSON.stringify(message);
        const light = JSON.stringify(withoutImage(message));
        for (const client of room.clients) sendRaw(client, client.current ? light : full);
    }

    function sendJoined(ws, room, history) {
        const base = { type: 'joined', code: room.code, username: ws.username, session: ws.session, users: usersOf(room) };
        if (ws.current) send(ws, { ...base, protocol: PROTOCOL, history: history.map(withoutImage) });
        else send(ws, { ...base, history: fittingImages(history) });
    }

    function onCreate(ws, msg) {
        if (ws.room) return fail(ws, 'You are already in a room');
        const name = validateUsername(msg.username);
        if (!name.ok) return fail(ws, name.error);
        const room = rooms.create();
        if (!room) return fail(ws, 'The server is at room capacity. Try again later.');
        ws.username = name.value;
        ws.session = newSession();
        ws.current = msg.v >= PROTOCOL;
        rooms.add(room, ws);
        sendJoined(ws, room, []);
        log('CHAT', `Room ${room.id} created (${rooms.size} active rooms)`);
    }

    function onJoin(ws, msg) {
        if (ws.room) return fail(ws, 'You are already in a room');
        const name = validateUsername(msg.username);
        if (!name.ok) return fail(ws, name.error);
        const session = typeof msg.session === 'string' && msg.session.length <= 64 ? msg.session : null;
        const room = rooms.find(ws, msg.code, ctx.limiter, name.value, session);
        if (!room) return;
        const holder = room.findByName(name.value);
        const rejoining = Boolean(holder && session && holder.session === session);
        if (!rooms.reclaimName(room, name.value, session)) {
            return fail(ws, `The name "${name.value}" is already taken in this room`, 'name-taken');
        }
        ws.username = name.value;
        ws.session = session || newSession();
        ws.current = msg.v >= PROTOCOL;
        rooms.add(room, ws);
        // A client that was here a moment ago only needs what it missed.
        const after = ws.current && Number.isFinite(msg.after) ? msg.after : 0;
        const missed = after ? room.messages.filter(m => m.ts > after) : room.messages;
        sendJoined(ws, room, missed);
        if (!rejoining) {
            broadcast(room, { type: 'system', message: ws.username + ' joined the room', ts: Date.now() }, ws);
            broadcast(room, { type: 'users', users: usersOf(room) });
        }
        log('CHAT', `Room ${room.id}: a member ${rejoining ? 'rejoined' : 'joined'} (${room.clients.size} users)`);
    }

    function onMessage(ws, msg) {
        const room = ws.room;
        if (!room || !ws.username) return fail(ws, 'Join a room first');
        const id = typeof msg.id === 'string' && MESSAGE_ID_RE.test(msg.id) ? msg.id : undefined;
        // The id tells the sender which of its messages was turned down.
        const reject = (message, code) => send(ws, { type: 'error', code, id, message });
        const raw = typeof msg.message === 'string' ? msg.message : '';
        if (raw.length > config.limits.maxMsgChars) return reject(`Message too long (max ${config.limits.maxMsgChars} characters)`);
        // A copy: JavaScript keeps all of the original in memory for as long as a trimmed part of it is in
        // use, so a word among thousands of blanks would count as a word and cost thousands of characters.
        const text = JSON.parse(JSON.stringify(raw.trim()));
        const image = msg.image ?? null;
        if (image !== null) {
            if (typeof image !== 'string' || image.length > config.limits.maxImageBytes) return reject('Image too large');
            if (!IMAGE_DATA_URL_RE.test(image)) return reject('Unsupported image');
        }
        if (!text && !image) return;
        if (id && room.messageIds.has(id)) return send(ws, { type: 'duplicate', id });   // a resend of something the room already has
        // Images are a hundred times the size of text, so they draw from a smaller budget of their own.
        if (image && !ctx.limiter.consume(ws.clientIp, 'image')) {
            hold(ws);
            return reject('Slow down! Too many images at once.', 'slow-down');
        }
        const chatMsg = { type: 'message', id, username: ws.username, message: text, image, ts: room.stamp() };
        // Pictures are fetched from the room's history, so one that cannot be kept cannot be shared.
        if (!room.remember(chatMsg)) return reject('The server cannot take more pictures right now. Try again later.');
        deliver(room, chatMsg);
        log.debug('CHAT', `Room ${room.id}: ${image ? 'image' : text.length + ' chars'}`);
    }

    function leave(ws) {
        const room = ws.room;
        rooms.remove(room, ws);
        broadcast(room, { type: 'system', message: ws.username + ' left the room', ts: Date.now() });
        broadcast(room, { type: 'users', users: usersOf(room) });
        log('CHAT', `Room ${room.id}: a member left (${room.clients.size} remaining)`);
    }

    // One picture from the room's history: null when the room no longer keeps it, "later" when this address
    // has fetched a great many and should ask again in a moment.
    function onGetImage(ws, msg) {
        const room = ws.room;
        if (!room || !Number.isFinite(msg.ts)) return;
        if (!ctx.limiter.consume(ws.clientIp, 'pull')) return send(ws, { type: 'image', ts: msg.ts, later: true });
        const found = room.messages.find(m => m.ts === msg.ts);
        send(ws, { type: 'image', ts: msg.ts, image: (found && found.image) || null });
    }

    // Too fast is not refused: the client repeats it in a moment. Messages that were already on their way
    // behind the first one put off are put off as well, so that they still arrive in order. (Pages from
    // before this protocol do not repeat anything, so nothing more than necessary is turned down.)
    const isHeld = (ws) => Date.now() < ws.heldUntil;
    const hold = (ws) => { if (ws.current && !isHeld(ws)) ws.heldUntil = Date.now() + HOLD_MS; };
    function putOff(ws, msg) {
        if (msg.type === 'get-image') return Number.isFinite(msg.ts) ? send(ws, { type: 'image', ts: msg.ts, later: true }) : undefined;
        if (msg.type === 'message') hold(ws);
        const id = typeof msg.id === 'string' && MESSAGE_ID_RE.test(msg.id) ? msg.id : undefined;
        send(ws, { type: 'error', code: 'slow-down', id, message: "Slow down! You're sending messages too fast." });
    }

    // A browser cannot see the protocol-level heartbeat, so a client that doubts its socket asks. Always
    // answered: without an answer it would connect again, which costs more.
    const onPing = (ws) => send(ws, { type: 'pong' });

    // Prototype-free so a type like "__proto__" or "constructor" can never resolve to something callable.
    const handlers = Object.assign(Object.create(null), { create: onCreate, join: onJoin, message: onMessage, 'get-image': onGetImage, ping: onPing });

    wss.on('connection', (ws) => {
        ws.room = null;
        ws.username = null;
        ws.session = null;
        ws.current = false;        // speaks the current protocol (images apart from messages)
        ws.heldUntil = 0;          // messages before this are put off (see putOff)
        log.debug('CHAT', 'Client connected');
        ws.on('error', (err) => log.debug('CHAT', 'Socket error: ' + err.message));
        ws.on('close', (code) => rooms.closed(ws, code, leave));
        ws.on('message', (data) => {
            const allowed = ctx.limiter.consume(ws.clientIp, 'ws');
            let msg;
            try { msg = JSON.parse(data); } catch { msg = null; }
            if (!msg || typeof msg !== 'object') return allowed ? fail(ws, 'Invalid message') : undefined;
            if (msg.type !== 'ping' && (!allowed || (msg.type === 'message' && isHeld(ws)))) return putOff(ws, msg);
            const handler = typeof msg.type === 'string' ? handlers[msg.type] : undefined;
            if (typeof handler !== 'function') return fail(ws, 'Unknown message type');
            try { handler(ws, msg); }
            catch (err) { log.error('CHAT', 'Handler failed: ' + (err.stack || err.message)); }
        });
    });

    return { rooms };
}

module.exports = { attachChat };
