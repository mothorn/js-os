'use strict';

// ─── JS Call: WebRTC signaling over WebSocket (/ws/call) ───
// Client → server: create-call {username} · join-call {username, code, session?} · signal {to, signal} · mute {muted} · ping
// Server → client: call-joined {code, peerId, username, session, resumed, peers, iceServers, protocol} · peer-joined · peer-left
//                  · call-users · signal {from, signal} · pong · error {code?, message}
// Error codes a client acts on: name-taken · not-found (no such call) · slow-down (not refused; try again later)
//
// The audio does not come through here. This only passes on offers, answers and ICE candidates, and tells
// each browser which STUN/TURN servers to use (see ice.js).
//
// The audio does not need this socket once it flows, so losing it need not be heard. A member whose
// connection breaks keeps its seat for a moment (see rooms.js); returning with its session token it
// resumes as the same peer, and the connections it already has to the others stay as they are. While it
// is away its entry in "peers" says so: signals would be lost, and it will call on its return.

const config = require('./config');
const { log } = require('./log');
const ice = require('./ice');
const { RoomRegistry, validateUsername, newSession } = require('./rooms');
const { send, fail, broadcast } = require('./wire');

const PROTOCOL = 2;   // 2: answers ping, resumes a lost connection

// What is passed on of a signal: an offer or answer, or one ICE candidate, and nothing else.
// `fresh` marks an offer that starts a new connection instead of renegotiating the current one.
function cleanSignal(signal) {
    if (!signal || typeof signal !== 'object') return null;
    const { sdp, candidate } = signal;
    if (sdp && typeof sdp === 'object') {
        const valid = (sdp.type === 'offer' || sdp.type === 'answer') && typeof sdp.sdp === 'string' && sdp.sdp.length <= config.limits.maxSdpBytes;
        return valid ? { sdp: { type: sdp.type, sdp: sdp.sdp }, fresh: signal.fresh === true || undefined } : null;
    }
    const valid = candidate && typeof candidate === 'object' && JSON.stringify(candidate).length <= config.limits.maxCandidateBytes;
    return valid ? { candidate } : null;
}

function attachCall(wss, ctx) {
    const rooms = new RoomRegistry('call');
    let nextPeer = 1;

    const peerInfo = (client) => ({ peerId: client.peerId, username: client.username, muted: client.muted });
    const usersOf = (room) => [...room.clients].filter(c => c.username).map(peerInfo);

    function sendJoined(ws, room, resumed) {
        send(ws, {
            type: 'call-joined',
            code: room.code,
            peerId: ws.peerId,
            username: ws.username,
            session: ws.session,
            resumed,
            peers: [...room.clients].filter(c => c !== ws).map(c => ({ ...peerInfo(c), away: Boolean(c.held) })),
            iceServers: ice.iceServersFor(ws.peerId, ws.host),
            protocol: PROTOCOL,
        });
        broadcast(room, { type: 'call-users', users: usersOf(room) });
    }

    function onCreate(ws, msg) {
        if (ws.room) return fail(ws, 'You are already in a call');
        const name = validateUsername(msg.username);
        if (!name.ok) return fail(ws, name.error);
        const room = rooms.create();
        if (!room) return fail(ws, 'The server is at room capacity. Try again later.');
        ws.username = name.value;
        ws.session = newSession();
        rooms.add(room, ws);
        sendJoined(ws, room, false);
        log('CALL', `Call ${room.id} created (${rooms.size} active calls)`);
    }

    function onJoin(ws, msg) {
        if (ws.room) return fail(ws, 'You are already in a call');
        const name = validateUsername(msg.username);
        if (!name.ok) return fail(ws, name.error);
        const session = typeof msg.session === 'string' && msg.session.length <= 64 ? msg.session : null;
        const room = rooms.find(ws, msg.code, ctx.limiter, name.value, session);
        if (!room) return;
        const holder = room.findByName(name.value);
        const resumed = Boolean(holder && session && holder.session === session);
        if (!rooms.reclaimName(room, name.value, session)) {
            return fail(ws, `The name "${name.value}" is already taken in this call`, 'name-taken');
        }
        if (resumed) {
            ws.peerId = holder.peerId;
            ws.muted = holder.muted;
        }
        if (room.clients.size >= config.limits.maxCallPeers) return fail(ws, `This call is full (${config.limits.maxCallPeers} people max)`);
        ws.username = name.value;
        ws.session = session || newSession();
        rooms.add(room, ws);
        // The newcomer sends offers to every existing peer and existing peers only answer,
        // so two sides never offer to each other at the same time.
        if (!resumed) broadcast(room, { type: 'peer-joined', peerId: ws.peerId, username: ws.username, muted: false }, ws);
        sendJoined(ws, room, resumed);
        log('CALL', `Call ${room.id}: a peer ${resumed ? 'resumed' : 'joined'} (${room.clients.size} peers)`);
    }

    function onSignal(ws, msg) {
        const signal = ws.room ? cleanSignal(msg.signal) : null;
        const receiver = signal && [...ws.room.clients].find((client) => client.peerId === msg.to);
        if (!receiver) return;
        // Counted for the one who gets them, and far above what a call needs: a page offers once and waits for
        // the answer, so an offer that is dropped is a connection that never comes about.
        if (signal.sdp && signal.sdp.type === 'offer' && !ctx.limiter.consume(ws.clientIp + '>' + receiver.peerId, 'offer')) return;
        send(receiver, { type: 'signal', from: ws.peerId, signal });
    }

    function onMute(ws, msg) {
        ws.muted = Boolean(msg.muted);
        if (ws.room) broadcast(ws.room, { type: 'call-users', users: usersOf(ws.room) });
    }

    function leave(ws) {
        const room = ws.room;
        rooms.remove(room, ws);
        broadcast(room, { type: 'peer-left', peerId: ws.peerId });
        broadcast(room, { type: 'call-users', users: usersOf(room) });
        log('CALL', `Call ${room.id}: a peer left (${room.clients.size} remaining)`);
    }

    // A browser cannot see the protocol-level heartbeat, so a client that doubts its socket asks. Always
    // answered: without an answer it would connect again, which costs more.
    const onPing = (ws) => send(ws, { type: 'pong' });

    // Prototype-free so a type like "__proto__" or "constructor" can never resolve to something callable.
    const handlers = Object.assign(Object.create(null), { 'create-call': onCreate, 'join-call': onJoin, signal: onSignal, mute: onMute, ping: onPing });

    wss.on('connection', (ws, req) => {
        ws.peerId = ctx.instanceId + '-' + (nextPeer++);
        ws.host = req && req.headers ? req.headers.host : null;   // the address this browser used; the built-in TURN is reachable there too
        ws.room = null;
        ws.username = null;
        ws.session = null;
        ws.muted = false;
        const signalKey = ws.clientIp + '#' + ws.peerId;   // signalling gets its own per-socket budget
        log.debug('CALL', `Peer ${ws.peerId} connected`);
        ws.on('error', (err) => log.debug('CALL', 'Socket error: ' + err.message));
        ws.on('close', (code) => rooms.closed(ws, code, leave));
        ws.on('message', (data) => {
            let msg;
            try { msg = JSON.parse(data); } catch { return fail(ws, 'Invalid message'); }
            const type = msg && typeof msg === 'object' && typeof msg.type === 'string' ? msg.type : '';
            if (type === 'signal') {
                if (!ctx.limiter.consume(signalKey, 'signal')) return;   // dropped quietly; ICE retries on its own
            } else if (type !== 'ping' && !ctx.limiter.consume(ws.clientIp, 'ws')) {
                return fail(ws, 'Slow down! Too many messages.', 'slow-down');
            }
            const handler = type ? handlers[type] : undefined;
            if (typeof handler !== 'function') return fail(ws, 'Unknown message type');
            try { handler(ws, msg); }
            catch (err) { log.error('CALL', 'Handler failed: ' + (err.stack || err.message)); }
        });
    });

    return { rooms };
}

module.exports = { attachCall };
