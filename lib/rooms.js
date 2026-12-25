'use strict';

// ─── Rooms and usernames (in memory, single process) ───
// Chat rooms and call rooms share one code space so a code always means one thing.
// Usernames only need to be unique inside a room.

const crypto = require('crypto');
const config = require('./config');
const { log } = require('./log');
const { fail } = require('./wire');

const allRooms = new Map();     // code → room, chats and calls alike
const emptyRooms = new Map();   // room → its registry, the one that has been empty longest first
let totalHistoryBytes = 0;      // chat history held across every room
const GIVEN_UP = 4000;          // the close code SocketLink uses (public/scripts/clients.js)
const REMEMBERED_IDS = 300;     // per room, which is more than its history holds

function generateCode() {
    const chars = config.roomCodeChars;
    for (let attempt = 0; attempt < 100; attempt++) {
        let code = '';
        for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(chars.length)];
        if (!allRooms.has(code)) return code;
    }
    return null;
}

function validateUsername(name) {
    if (typeof name !== 'string' || !name.trim()) return { ok: false, error: 'Username is required' };
    // Measured before it is trimmed: JavaScript keeps the whole original in memory for as long as a trimmed
    // part of it is in use. Several spaces in a row look like one on the page, so they count as one.
    const trimmed = name.length > 200 ? name : name.trim().replace(/ +/g, ' ');
    if (!config.usernameRe.test(trimmed)) {
        return { ok: false, error: 'Username must be 1-20 characters: letters, numbers, spaces, _ or -' };
    }
    return { ok: true, value: trimmed };
}

function parseRoomCode(code) {
    if (typeof code !== 'string') return null;
    const upper = code.trim().toUpperCase();
    return config.roomCodeRe.test(upper) ? upper : null;
}

// Bytes in memory: text with any character beyond Latin-1 takes two per character, and every message takes
// some however short it is.
function messageSize({ message, image }) {
    return 300 + (/[^\0-\xff]/.test(message) ? 2 : 1) * message.length + (image ? image.length : 0);
}

// Whose history makes way when all rooms together hold too much: first that of rooms nobody is in, the longest
// empty one first, then that of the room with the most, counting what is to be added to `writing`. A crowd of
// full rooms does not cost the others theirs.
function roomToShrink(writing, size) {
    for (const room of emptyRooms.keys()) if (room.historyBytes) return room;
    let fullest = writing.messages.length ? writing : null;
    let most = fullest ? writing.historyBytes + size - 1 : 0;   // among equals, one that is not being written to
    for (const room of allRooms.values()) {
        if (room !== writing && room.historyBytes > most) { fullest = room; most = room.historyBytes; }
    }
    return fullest;
}

/**
 * Whether there is memory for a picture in `writing`, found out before anything is given up for it: what is
 * free, what roomToShrink() can take from the others until none of them has more than this room, and the older
 * pictures here. Not the words here, which are worth more than a picture.
 */
function hasRoomForPicture(writing, size) {
    const pictures = writing.messages.reduce((sum, { image }) => sum + (image ? image.length : 0), 0);
    const share = writing.historyBytes - pictures + size;
    let free = config.limits.totalHistoryBytesCap - totalHistoryBytes + pictures;
    for (const room of allRooms.values()) {
        if (free >= size) break;
        if (room !== writing) free += emptyRooms.has(room) ? room.historyBytes : Math.max(0, room.historyBytes - share);
    }
    return free >= size;
}

class Room {
    constructor(code) {
        this.code = code;
        this.id = crypto.randomBytes(3).toString('hex');   // names the room in logs; the code would let a reader join
        this.clients = new Set();
        this.messages = [];          // chat history, capped by count and bytes
        this.messageIds = new Set(); // ids of recent messages, to recognise a resend
        this.historyBytes = 0;
        this.lastStamp = 0;
        this._deleteTimer = null;
    }

    /** The client currently holding a username, if any. */
    findByName(name) {
        const lower = name.toLowerCase();
        for (const client of this.clients) {
            if (client.username && client.username.toLowerCase() === lower) return client;
        }
        return null;
    }

    /** A timestamp no other message in this room has, so it also names the message and orders the history. */
    stamp() {
        this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
        return this.lastStamp;
    }

    /** Keeps a message. Returns false, and keeps nothing, when there is no memory for the picture in it. */
    remember(message) {
        const size = messageSize(message);
        if (message.image && !hasRoomForPicture(this, size)) return false;
        while (totalHistoryBytes + size > config.limits.totalHistoryBytesCap) roomToShrink(this, size)._shrink();
        while (this.historyBytes + size > config.limits.historyBytesCap) this._shrink();
        if (this.messages.length >= config.limits.historyCap) this._account(-messageSize(this.messages.shift()));
        this.messages.push(message);
        this._account(size);
        if (message.id) this.messageIds.add(message.id);
        if (this.messageIds.size > REMEMBERED_IDS) this.messageIds.delete(this.messageIds.values().next().value);
        return true;
    }

    /**
     * Gives up the oldest picture, or with none left the oldest message. A picture leaves behind that there
     * was one.
     */
    _shrink() {
        const message = this.messages.find((m) => m.image) || this.messages[0];
        this._account(-messageSize(message));
        if (message.image) {
            message.image = null;
            message.imageBytes = 0;
            this._account(messageSize(message));
        } else this.messages.shift();
    }

    forget() {
        this._account(-this.historyBytes);
        this.messages = [];
        this.messageIds.clear();
    }

    _account(bytes) {
        this.historyBytes += bytes;
        totalHistoryBytes += bytes;
    }
}

class RoomRegistry {
    constructor(kind) {
        this.kind = kind;
        this.rooms = new Map();
        this._logCategory = kind === 'chat' ? 'CHAT' : 'CALL';
    }

    get size() { return this.rooms.size; }

    /**
     * The room a joining socket names, or null after telling it why not. Codes that lead nowhere are
     * counted per socket and draw from a small budget per address, so they cannot be guessed at speed.
     * Once that is used up even right codes are turned down, or the difference would give them away.
     * Only someone with the session of a seat in that room gets through, whatever others at their address do.
     */
    find(ws, rawCode, limiter, name, session) {
        const code = parseRoomCode(rawCode);
        if (!code) { fail(ws, 'Room codes are 6 characters: letters A-Z (no I or O) and digits 2-9'); return null; }
        const room = this.rooms.get(code);
        const returning = Boolean(room && session && room.findByName(name)?.session === session);
        if (!returning && !limiter.available(ws.clientIp, 'guess')) {
            fail(ws, 'Too many wrong room codes from your network. Try again in a few minutes.', 'slow-down');
            return null;
        }
        if (room) { ws.failedJoins = 0; return room; }
        // Asking for the same missing room again tells a guesser nothing new, but many people do it at once
        // when a server has restarted, so it only counts the first time.
        if (limiter.consume(ws.clientIp + '#' + code, 'miss')) limiter.consume(ws.clientIp, 'guess');
        ws.failedJoins = (ws.failedJoins || 0) + 1;
        fail(ws, this.kind === 'chat' ? 'Room not found' : 'Call not found', 'not-found');
        if (ws.failedJoins >= config.limits.maxFailedJoins) ws.close(1008, 'Too many failed attempts');
        return null;
    }

    /**
     * Creates a room, or returns null when the server is full of rooms with people in them. One that is only
     * kept in case somebody comes back makes way for a new one.
     */
    create() {
        if (allRooms.size >= config.limits.maxRooms) {
            const [[room, registry] = []] = emptyRooms;
            if (!room) return null;
            registry._delete(room);
        }
        const code = generateCode();
        if (!code) return null;
        const room = new Room(code);
        allRooms.set(code, room);
        this.rooms.set(code, room);
        return room;
    }

    add(room, ws) {
        clearTimeout(room._deleteTimer);
        emptyRooms.delete(room);
        room.clients.add(ws);
        ws.room = room;
    }

    remove(room, ws) {
        clearTimeout(ws.held);
        ws.held = null;
        room.clients.delete(ws);
        ws.room = null;
        if (room.clients.size === 0 && !emptyRooms.has(room)) {
            // Keep an empty room briefly so a client whose socket dropped can rejoin it.
            emptyRooms.set(room, this);
            room._deleteTimer = setTimeout(() => this._delete(room), config.limits.emptyRoomGraceMs);
            room._deleteTimer.unref();
        }
    }

    /**
     * What to do when a member's socket closes. A page that leaves says so in its close frame; one that
     * merely lost its connection (1006: no goodbye) or gave up on it and is about to make a new one
     * (GIVEN_UP) gets a moment to come back before the others hear anything. On Vercel that is routine:
     * every connection is cut after five minutes. `leave` runs once they are gone for good.
     */
    closed(ws, code, leave) {
        if (!ws.room) return;
        const lost = (code === 1006 || code === GIVEN_UP) && !ws.givenUp;   // given up: the heartbeat has waited long enough already
        if (!lost) { leave(ws); return; }
        ws.held = setTimeout(() => leave(ws), config.limits.seatHoldMs);
        ws.held.unref();
    }

    /**
     * Frees a username so a joining client can have it: only for the person who holds it, who proves it with
     * the session token of the seat. Returns false when the name stays taken.
     */
    reclaimName(room, name, session) {
        const holder = room.findByName(name);
        if (!holder) return true;
        if (!session || holder.session !== session) return false;
        this.remove(room, holder);
        try { holder.terminate(); } catch { /* already gone */ }
        log.debug(this._logCategory, `Room ${room.id}: replaced the previous socket of a returning member`);
        return true;
    }

    _delete(room) {
        if (room.clients.size > 0) return;
        clearTimeout(room._deleteTimer);
        emptyRooms.delete(room);
        this.rooms.delete(room.code);
        allRooms.delete(room.code);
        room.forget();
        log(this._logCategory, `Room ${room.id} deleted (empty) — ${this.rooms.size} active`);
    }
}

function newSession() { return crypto.randomUUID(); }

module.exports = { RoomRegistry, validateUsername, newSession, historyBytes: () => totalHistoryBytes };
