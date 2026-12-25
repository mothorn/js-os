// ═══════════════════════════════════════════════════════════
//  JS OS — clients: protocol and feature logic with no UI
//  SocketLink (WebSocket) · ChatClient · CallClient (WebRTC) · JSAIClient (SSE) · ConversationStore (localStorage)
// ═══════════════════════════════════════════════════════════

'use strict';

// Waits before trying again grow with each failed attempt and are spread out at random, so a server
// that comes back is not met by every browser in the same instant.
function retryDelay(attempt) {
    const ceiling = Math.min(1000 * 2 ** (attempt - 1), 15000);
    return Math.round(ceiling * (0.5 + Math.random() / 2));
}

// A GET that gives up: on a dead link a request otherwise hangs for as long as the browser lets it.
// `controller` lets the caller cancel it. `data` is null when the answer is not JSON. The header tells
// the server that the request comes from this page and not from another site (see lib/http.js).
async function fetchJson(url, { timeoutMs, controller = new AbortController() }) {
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
        const response = await fetch(url, { cache: 'no-store', signal: controller.signal, headers: { 'X-JSOS': '1' } });
        const text = await response.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        return { ok: response.ok, status: response.status, data };
    } catch (err) {
        if (timedOut) throw new Error('the server took too long to answer', { cause: err });
        if (err instanceof TypeError) throw new Error('could not reach the server', { cause: err });   // the browser's own wording varies
        throw err;
    } finally { clearTimeout(timer); }
}

// ─── SocketLink: a WebSocket that copes with weak networks ───
// Connecting over a weak link can hang for a minute, and a socket can look open long after the path
// behind it died (a phone that left Wi-Fi). The link gives up on both by itself. Once its owner is in
// (see settle), a lost connection is replaced: after growing waits, at once when the browser says the
// network is back or the tab is looked at again, and for as long as it takes while there is no network.
class SocketLink {
    /**
     * handlers: onUp() connected, say hello · onMessage(msg) · onRetry(attempt, max, offline) lost, trying again
     *           · onEnd(why) over for good: 'unreachable' | 'lost' | 'gave-up'
     */
    constructor(path, handlers) {
        this._path = path;
        this._handlers = handlers;
        this._ws = null;
        this._timer = null;         // one clock at a time: for connecting, for silence, for an answer, or until the next attempt
        this._waiting = false;      // it is the last of those
        this._opened = false;       // the current or latest socket got as far as opening
        this._attempts = 0;         // failed since the owner was last in
        this._settled = false;      // the owner has been in, so a lost connection is worth replacing
        this._pings = false;        // the server answers "ping"
        this._asked = false;        // a ping is waiting for its answer
        this._sent = 0;             // characters sent on this socket, and how many of them were...
        this._sentAtPing = 0;       // ...ahead of the latest ping
        this._delivered = 0;        // ...ahead of the latest ping that was answered
        this._expected = 0;         // characters the server was asked for that have not arrived yet
        this.recovering = false;    // replacing a lost connection
        this._onOnline = () => this._wake(true);
        this._onVisible = () => { if (!document.hidden) this._wake(false); };
        window.addEventListener('online', this._onOnline);
        document.addEventListener('visibilitychange', this._onVisible);
    }

    get isOpen() { return this._ws !== null && this._ws.readyState === WebSocket.OPEN; }

    open() {
        this._drop();
        let ws;
        try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + this._path); }
        catch (err) { log.error('WS', 'Could not open a socket:', err.message); this.retry(); return; }
        this._ws = ws;
        this._timer = setTimeout(() => this._lost('no answer to the connection attempt'), SocketLink.CONNECT_MS);
        ws.onopen = () => {
            clearTimeout(this._timer);
            this._opened = true;
            this._timer = setTimeout(() => this._lost('no answer to the hello'), SocketLink.HELLO_MS);
            this._handlers.onUp();
        };
        ws.onmessage = (event) => {
            let msg;
            try { msg = JSON.parse(event.data); } catch { return; }
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'pong') this._delivered = this._sentAtPing;
            this._heard();
            if (msg.type !== 'pong') this._handlers.onMessage(msg);
        };
        ws.onclose = (event) => this._lost('closed (' + event.code + ')');
    }

    /** Returns false when there is no connection to send on. */
    send(payload) {
        if (!this.isOpen) return false;
        const data = JSON.stringify(payload);
        this._sent += data.length;
        this._ws.send(data);
        return true;
    }

    /** The server has let the owner in. `pings` says whether it answers "ping", which is what makes silence tell. */
    settle(pings) {
        this._settled = true;
        this._attempts = 0;
        this.recovering = false;
        this._pings = pings;
        this._heard();
    }

    /** Announces an answer of this many characters, so the silence while it arrives is not mistaken for a dead link. */
    expect(size) { this._expected = size; }

    /** Gives up on the current connection and arranges the next one, or ends the link when there is nothing to save. */
    retry() {
        const opened = this._opened;
        this._drop();
        // Before the owner is in, one quiet second try covers a lost packet; after that a person should decide.
        const max = this._settled ? SocketLink.MAX_ATTEMPTS : opened ? 0 : 1;
        if (this._attempts >= max) {
            this.close();
            this._handlers.onEnd(this._settled ? 'gave-up' : opened ? 'lost' : 'unreachable');
            return;
        }
        // With no network an attempt cannot succeed and should not count. It is still made now and then,
        // for a server on this very machine and for browsers that get this wrong.
        const offline = navigator.onLine === false;
        if (!offline || !this._settled) this._attempts += 1;
        this.recovering = this._settled;
        const delay = offline && this._settled ? SocketLink.OFFLINE_RETRY_MS : retryDelay(this._attempts);
        this._waiting = true;
        this._timer = setTimeout(() => this.open(), delay);
        log.info('WS', offline ? 'Offline; next look in' : 'Next attempt in', delay, 'ms');
        if (this._settled) this._handlers.onRetry(this._attempts, max, offline);
    }

    /** Ends the link. None of the handlers is called after this. */
    close() {
        this._drop(true);
        window.removeEventListener('online', this._onOnline);
        document.removeEventListener('visibilitychange', this._onVisible);
    }

    // Lets go of the current socket and of whatever was being waited for. A socket that is only being replaced
    // is closed with a code that says so: the goodbye may still get through, and must not cost the seat.
    _drop(leaving = false) {
        clearTimeout(this._timer);
        this._waiting = this._opened = this._pings = this._asked = false;
        this._sent = this._sentAtPing = this._delivered = this._expected = 0;
        const ws = this._ws;
        if (!ws) return;
        this._ws = null;
        ws.onopen = ws.onmessage = ws.onclose = null;
        try { if (leaving) ws.close(); else ws.close(SocketLink.GIVEN_UP); } catch { /* already closed */ }
    }

    _lost(reason) {
        log.info('WS', this._path, 'connection over:', reason);
        this.retry();
    }

    // Any message shows the path works. After a while without one, ask.
    _heard() {
        clearTimeout(this._timer);
        this._asked = false;
        if (this._pings) this._timer = setTimeout(() => this._ask(), SocketLink.QUIET_MS);
    }

    // The answer can only come once everything sent ahead of the question has got through, and it queues
    // behind whatever the server is still sending, so both add to the time it is given.
    _ask(impatient) {
        this._asked = true;
        const ahead = this._sent - this._delivered;
        this._sentAtPing = this._sent;
        this.send({ type: 'ping' });
        const extra = impatient ? 0 : Math.min((ahead + this._expected) / SocketLink.SLOWEST_CHARS_PER_MS, SocketLink.MAX_EXTRA_MS);
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this._lost('no answer from the server'), SocketLink.ANSWER_MS + extra);
    }

    // Something changed for the better: do not sit out a wait, and find out now whether the socket survived.
    _wake(networkChanged) {
        const connecting = this._ws !== null && !this.isOpen;
        // An attempt that is brought forward does not count: looking often must not end it sooner.
        if (this._waiting) this._attempts = Math.max(0, this._attempts - 1);
        if (this._waiting || (connecting && networkChanged)) this.open();
        else if (this.isOpen && this._pings && (networkChanged || !this._asked)) this._ask(networkChanged);
    }
}
SocketLink.GIVEN_UP = 4000;              // close code; lib/rooms.js knows it
SocketLink.CONNECT_MS = 12000;
SocketLink.HELLO_MS = 45000;             // the first answer can carry a long text history over a slow link
SocketLink.QUIET_MS = 25000;             // this long without a word from the server, and we ask
SocketLink.ANSWER_MS = 10000;
SocketLink.SLOWEST_CHARS_PER_MS = 4;     // 32 kbit/s: the slowest link that is still given time
SocketLink.MAX_EXTRA_MS = 5 * 60 * 1000;
SocketLink.MAX_ATTEMPTS = 10;            // about two minutes
SocketLink.OFFLINE_RETRY_MS = 5000;

// ─── ChatClient ───
// Keeps a chat session alive across a weak connection. It rejoins the same room on its own, asks only
// for the messages it missed, and holds on to every message it was asked to send until the server has
// echoed it back, sending it again after a reconnect if need be. Each carries an id, so the room shows
// it once however often it had to be sent.
class ChatClient {
    constructor(sound, notifications) {
        this.sound = sound;
        this.notifications = notifications;
        this.username = '';
        this.roomCode = '';
        this.session = null;            // token that lets us take our own name back on rejoin
        this.active = false;            // there is a room to talk to, even while the connection is being replaced
        this._link = null;
        this._inRoom = false;           // the server has us in the room right now
        this._outbox = [];              // { id, text, image, sent, sentAt, cuts, tried } until the server echoes them
        this._holdTimer = null;         // running while the server wants us to send more slowly
        this._lastTs = 0;               // timestamp of the newest message seen, for "what did I miss"
        this._wanted = [];              // { ts, size } images announced but not fetched yet
        this._fetching = null;          // the one being fetched
        this._fetchTimer = null;        // running while the server wants us to fetch more slowly
        this._lookups = 0;              // rejoins in a row that did not find the room
        this.onJoined = null;           // ({ code, history, users, returned })
        this.onMessage = null;          // ({ id, username, message, image, imagePending, imageGone, ts })
        this.onImage = null;            // (ts, dataUrl | null)  a pending image arrived, or is gone
        this.onSystem = null;           // (text)
        this.onUsers = null;            // (usernames)
        this.onOutbox = null;           // ([{ id, text, image }])  messages the room does not have yet
        this.onError = null;            // (message)  recoverable, or a failed create/join
        this.onReconnecting = null;     // (attempt, max, offline)
        this.onDisconnect = null;       // (reason)   the session is over
    }

    connect(action, username, code) {
        // Rejoining a room keeps whatever was waiting to be sent, and under the same name also the session
        // token, so a seat still held for us can be taken back. The first token is made here rather than by the
        // server: if its answer gets lost, the seat it has given us is ours all the same.
        const sameRoom = action === 'join' && code === this.roomCode;
        const session = sameRoom && username === this.username ? this.session : null;
        const outbox = sameRoom ? this._outbox : [];
        this.disconnect();
        this.session = session || ChatClient.newId();
        this._outbox = outbox;
        this.username = username;
        this.roomCode = action === 'join' ? code : '';
        log.info('CHAT', action === 'join' ? 'Joining a room' : 'Creating a room');
        this._link = new SocketLink('/ws/chat', {
            onUp: () => this._hello(),
            onMessage: (msg) => this._handle(msg),
            onRetry: (attempt, max, offline) => {
                this._outOfRoom();
                if (this.onReconnecting) this.onReconnecting(attempt, max, offline);
            },
            onEnd: (why) => this._finish(ChatClient.ENDINGS[why]),
        });
        this._link.open();
    }

    _hello() {
        const base = { username: this.username, v: ChatClient.PROTOCOL };
        if (this.roomCode) this._link.send({ type: 'join', ...base, code: this.roomCode, session: this.session, after: this._lastTs || undefined });
        else this._link.send({ type: 'create', ...base });
    }

    // The connection went away under us; what was on its way has to be asked for, or sent, again.
    _outOfRoom() {
        this._inRoom = false;
        clearTimeout(this._holdTimer);
        clearTimeout(this._fetchTimer);
        this._holdTimer = null;
        if (this._fetching) { this._wanted.push(this._fetching); this._fetching = null; }
        for (const entry of this._outbox) {
            if (entry.sent && entry.image) {
                entry.cuts += 1;
                entry.tried += Date.now() - entry.sentAt;
            }
            entry.sent = false;
        }
    }

    /** The session is over: a failed attempt, a lost connection, or a reconnect that gave up. */
    _finish(reason, roomGone) {
        const unsent = this._outbox.length;
        this._teardown();
        if (unsent) {
            const what = unsent === 1 ? '1 message was not sent' : unsent + ' messages were not sent';
            reason += roomGone ? ' ' + what + '.' : ' ' + what + ' and will go out if you rejoin this room.';
        }
        if (roomGone) this._outbox = [];
        if (this.onDisconnect) this.onDisconnect(reason);
    }

    _teardown() {
        if (this._link) { this._link.close(); this._link = null; }
        this._outOfRoom();
        this.active = false;
        this._lastTs = 0;
        this._wanted = [];
        this._lookups = 0;
    }

    disconnect() {
        this._teardown();
        this._outbox = [];
        this.username = '';
        this.roomCode = '';
        this.session = null;
    }

    /** Takes a message for sending. False when it cannot be accepted: no room, or too many already waiting. */
    send(text, image) {
        if (!this.active || this._outbox.length >= ChatClient.MAX_OUTBOX) return false;
        this._outbox.push({ id: ChatClient.newId(), text, image: image || null, sent: false, sentAt: 0, cuts: 0, tried: 0 });
        this._outboxChanged();
        this._pump();
        return true;
    }

    // Sends what is waiting, in order. Pictures go one at a time: the server limits how fast they may come,
    // and one it turned away would have crossed a slow uplink for nothing. A picture that connections have
    // broken off under twice goes last: it may be too much for this link, and the words must get through.
    _pump() {
        if (!this._inRoom || this._holdTimer) return;
        let pictureOut = false;
        const stuck = (entry) => (entry.cuts >= 2 ? 1 : 0);
        for (const entry of [...this._outbox].sort((a, b) => stuck(a) - stuck(b))) {
            if (!entry.sent) {
                if (entry.image && pictureOut) return;
                entry.sentAt = Date.now();
                entry.sent = this._link.send({ type: 'message', id: entry.id, message: entry.text, image: entry.image });
                if (!entry.sent) return;
            }
            if (entry.image) pictureOut = true;
        }
    }

    // A picture that never gets through would cross the link in vain with every new connection. What was
    // written with it goes out alone.
    _giveUpOnPictures() {
        const hopeless = this._outbox.filter((entry) => entry.cuts >= ChatClient.MAX_CUTS && entry.tried >= ChatClient.MIN_TRIED_MS);
        if (!hopeless.length) return;
        this._outbox = this._outbox.filter((entry) => entry.text || !hopeless.includes(entry))
            .map((entry) => (hopeless.includes(entry) ? { ...entry, id: ChatClient.newId(), image: null, cuts: 0 } : entry));
        this._outboxChanged();
        if (this.onError) {
            this.onError('A picture could not be sent: the connection keeps breaking off before it is through.' +
                (hopeless.some((entry) => entry.text) ? ' What you wrote with it is sent without it.' : ''));
        }
    }

    _outboxChanged() { if (this.onOutbox) this.onOutbox(this._outbox); }

    // Takes a message out of the outbox because the room has it, or never will.
    _settle(entry) {
        this._outbox = this._outbox.filter((other) => other !== entry);
        this._outboxChanged();
        this._pump();
    }

    // The message an error is about. The server names it when it can; otherwise answers come back in the
    // order the messages went out, so it is the oldest one still out.
    _entryFor(msg) {
        return this._outbox.find((entry) => (msg.id ? entry.id === msg.id : entry.sent));
    }

    // A message from the server, live or from the history: settles our own copy if it is one of ours and
    // notes a picture that still has to be fetched.
    _accept(msg) {
        if (typeof msg.ts === 'number' && msg.ts > this._lastTs) this._lastTs = msg.ts;
        let image = typeof msg.image === 'string' ? msg.image : null;
        const own = msg.id ? this._outbox.find((entry) => entry.id === msg.id)
            // A server from before messages had ids, as after a rollback: ours is the oldest that says the same.
            : msg.username === this.username ? this._outbox.find((entry) => entry.sent && entry.text === msg.message && entry.image === image) : null;
        if (own) {
            image = image || own.image;   // our own picture never has to come back down
            this._settle(own);
        }
        const imagePending = !image && msg.imageBytes > 0 && typeof msg.ts === 'number';
        if (imagePending) this._wanted.push({ ts: msg.ts, size: msg.imageBytes });
        const imageGone = !image && msg.imageBytes === 0;
        return { id: msg.id, username: String(msg.username), message: typeof msg.message === 'string' ? msg.message : '', image, imagePending, imageGone, ts: msg.ts };
    }

    // Pictures are fetched one at a time, newest first, so text never queues behind more than one of them.
    _fetchNextImage() {
        if (this._fetching || !this._inRoom || !this._wanted.length) return;
        this._fetching = this._wanted.pop();
        this._link.expect(this._fetching.size);
        this._link.send({ type: 'get-image', ts: this._fetching.ts });
    }

    _announce(message) {
        if (message.username === this.username || !document.hidden) return;
        this.sound.play('notify');
        this.notifications.chatMessage(message.username, message.message || '[image]');
    }

    _handle(msg) {
        switch (msg.type) {
            case 'joined': {
                const returned = this._link.recovering;
                this._link.settle(msg.protocol >= ChatClient.PROTOCOL);
                this.active = true;
                this._lookups = 0;
                this.roomCode = msg.code;
                if (typeof msg.session === 'string') this.session = msg.session;
                if (msg.username) this.username = msg.username;
                log.info('CHAT', returned ? 'Back in the room' : 'In a room');
                // A server that does not know "after" sends everything again; skip what is already on screen.
                const seen = returned ? this._lastTs : 0;
                const history = (Array.isArray(msg.history) ? msg.history : [])
                    .filter((item) => item && item.type === 'message' && !(seen && item.ts <= seen))
                    .map((item) => this._accept(item));
                this._inRoom = true;   // only now: what the history has settled must not be sent again
                if (this.onJoined) this.onJoined({ code: msg.code, history, users: Array.isArray(msg.users) ? msg.users : [], returned });
                if (returned && history.length) this._announce(history[history.length - 1]);
                this._outboxChanged();
                this._giveUpOnPictures();
                this._pump();
                this._fetchNextImage();
                break;
            }
            case 'message': {
                const message = this._accept(msg);
                if (this.onMessage) this.onMessage(message);
                this._announce(message);
                this._fetchNextImage();
                break;
            }
            case 'image': {
                const asked = this._fetching;
                if (!asked || msg.ts !== asked.ts) break;
                this._fetching = null;
                this._link.expect(0);
                if (msg.later) {
                    this._wanted.push(asked);
                    this._fetchTimer = setTimeout(() => this._fetchNextImage(), ChatClient.SLOW_DOWN_MS);
                    break;
                }
                if (this.onImage) this.onImage(msg.ts, typeof msg.image === 'string' ? msg.image : null);
                this._fetchNextImage();
                break;
            }
            case 'duplicate': {
                const entry = this._entryFor(msg);   // the room had it all along; only the echo was lost
                if (entry) this._settle(entry);
                break;
            }
            case 'system':
                if (this.onSystem) this.onSystem(msg.message);
                break;
            case 'users':
                if (this.onUsers) this.onUsers(Array.isArray(msg.users) ? msg.users : []);
                break;
            case 'error':
                this._handleError(msg);
                break;
            default:
                log.debug('CHAT', 'Ignoring message type', msg.type);
        }
    }

    _handleError(msg) {
        if (this._inRoom) {
            const entry = this._entryFor(msg);
            if (entry && msg.code === 'slow-down') {   // too fast, not refused: hold everything back a little
                entry.sent = false;
                clearTimeout(this._holdTimer);
                this._holdTimer = setTimeout(() => { this._holdTimer = null; this._pump(); }, ChatClient.SLOW_DOWN_MS);
                return;
            }
            if (entry) this._settle(entry);
            if (this.onError) this.onError(msg.message);
            return;
        }
        if (this._link.recovering) {
            // Someone may be using the name for a moment, or many people behind our address may be coming back at
            // once. And where several servers share the work, another one than ours may have answered: worth a
            // few more tries before the room is given up.
            if (msg.code === 'name-taken' || msg.code === 'slow-down' || (msg.code === 'not-found' && ++this._lookups < ChatClient.MAX_LOOKUPS)) this._link.retry();
            else if (msg.code === 'not-found') this._finish('The connection was lost, and the room has closed since.', true);
            else this._finish('Could not rejoin the room: ' + msg.message);
            return;
        }
        // The create/join attempt failed.
        this._teardown();
        if (this.onError) this.onError(msg.message);
    }

    static newId() {
        return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
}
ChatClient.PROTOCOL = 2;                // images apart from messages, "after" on rejoin, ping (see lib/chat.js)
ChatClient.MAX_OUTBOX = 20;             // fewer than the server accepts in one burst
ChatClient.SLOW_DOWN_MS = 2500;
ChatClient.MAX_CUTS = 5;                // a picture is given up when so many connections have broken off under it...
ChatClient.MIN_TRIED_MS = 60000;        // ...and it has been on its way for so long in all
ChatClient.MAX_LOOKUPS = 3;
ChatClient.ENDINGS = {
    unreachable: 'Could not reach the server. Check your connection and try again.',
    lost: 'The connection to the server was lost.',
    'gave-up': 'Could not reconnect to the room.',
};

// ─── CallClient: microphone, signaling socket and one RTCPeerConnection per peer ───
// The audio does not run through the server, so losing the signaling connection does not end a call:
// the voices stay while the link is replaced, and returning in time (see lib/call.js) leaves every
// connection as it was. Connections that did not survive are made anew.
class CallClient {
    constructor() {
        this.username = '';
        this.roomCode = '';
        this.session = null;            // token from the last call, so a quick rejoin can take the name back
        this.peerId = null;
        this._link = null;
        this._code = '';                // the call to join on (re)connecting; empty to create one
        this._lookups = 0;              // rejoins in a row that did not find the call
        this._connectSeq = 0;           // bumps on every connect/cleanup so an abandoned connect() cannot resume
        this.muted = false;
        this.localStream = null;
        this.peers = new Map();         // peerId → { pc, initiator, fresh, state, audio, pendingCandidates, remoteReady, rescue }
        this.names = new Map();         // peerId → username
        this.audioContext = null;
        this._meters = new Map();       // 'self' | peerId → { source, analyser, data, speaking }
        this._meterTimer = null;
        this._audioHost = $('remote-audio');
        this.iceServers = null;         // STUN/TURN list the server handed us for this call
        this.paths = new Map();         // peerId → 'direct' | 'relay' once connected
        this.onConnecting = null;       // () the microphone is on, now reaching the server
        this.onJoined = null;           // (code, returned)
        this.onUsers = null;            // ([{ peerId, username, muted }])
        this.onSpeaking = null;         // (peerId | 'self', speaking)
        this.onPeerState = null;        // () see peerState()
        this.onPath = null;             // () see paths
        this.onReconnecting = null;     // (attempt, max, offline)
        this.onError = null;            // (message)
        this.onDisconnect = null;       // (reason)
    }

    get inCall() { return Boolean(this.roomCode); }
    get recovering() { return Boolean(this._link) && this._link.recovering; }

    /** Whether we can hear a peer: 'connected', 'connecting', or 'lost' while a connection that worked is being repaired. */
    peerState(peerId) {
        const peer = this.peers.get(peerId);
        return peer ? peer.state : 'connecting';
    }

    async connect(action, username, code) {
        this.disconnect();
        const attempt = this._connectSeq;
        this.username = username;
        this._code = action === 'join' ? code : '';
        if (!this.session) this.session = ChatClient.newId();   // see ChatClient.connect()
        log.info('CALL', action === 'join' ? 'Joining a call' : 'Creating a call');

        // Created inside the click's call stack so iOS Safari allows it to run.
        if (!this.audioContext) {
            const Context = window.AudioContext || window.webkitAudioContext;
            if (Context) { try { this.audioContext = new Context(); } catch { this.audioContext = null; } }
        }
        if (this.audioContext && this.audioContext.state === 'suspended') this.audioContext.resume().catch(() => {});

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            this._fail(window.isSecureContext ? 'This browser cannot use the microphone.' : 'Voice calls need a secure (HTTPS) connection to use the microphone.');
            return;
        }
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                video: false,
            });
        } catch (err) {
            if (attempt !== this._connectSeq) return;   // superseded while the prompt was open
            log.error('CALL', 'Microphone:', err.name);
            const message = err.name === 'NotAllowedError' || err.name === 'SecurityError'
                ? 'Microphone access was denied. Allow the microphone for this site and try again.'
                : err.name === 'NotFoundError' ? 'No microphone was found.' : 'The microphone could not be used (' + err.name + ').';
            this._fail(message);
            return;
        }
        // Closed, or connected again, while the permission prompt was open: release this stream and stop.
        if (attempt !== this._connectSeq) {
            stream.getTracks().forEach((track) => track.stop());
            return;
        }
        this.localStream = stream;
        log.info('CALL', 'Microphone ready');
        this._watchLevel('self', this.localStream);
        if (this.onConnecting) this.onConnecting();

        this._link = new SocketLink('/ws/call', {
            onUp: () => {
                if (this._code) this._send({ type: 'join-call', username, code: this._code, session: this.session });
                else this._send({ type: 'create-call', username });
            },
            onMessage: (msg) => this._handle(msg),
            onRetry: (tried, max, offline) => { if (this.onReconnecting) this.onReconnecting(tried, max, offline); },
            onEnd: (why) => this._finish(CallClient.ENDINGS[why]),
        });
        this._link.open();
    }

    toggleMute() {
        this.muted = !this.muted;
        if (this.localStream) this.localStream.getAudioTracks().forEach((track) => { track.enabled = !this.muted; });
        this._send({ type: 'mute', muted: this.muted });
        log.info('CALL', this.muted ? 'Muted' : 'Unmuted');
        return this.muted;
    }

    disconnect() { this._cleanup(); }

    // The attempt to get into a call failed.
    _fail(message) {
        this._cleanup();
        if (this.onError) this.onError(message);
    }

    // The call is over although nobody hung up.
    _finish(reason) {
        this._cleanup();
        if (this.onDisconnect) this.onDisconnect(reason);
    }

    _cleanup() {
        this._connectSeq += 1;   // cancels any connect() still waiting on the microphone
        clearInterval(this._meterTimer);
        this._meterTimer = null;
        for (const meter of this._meters.values()) { try { meter.source.disconnect(); } catch { /* ignore */ } }
        this._meters.clear();
        this._removeAllPeers();
        this.names.clear();
        this.paths.clear();
        this.iceServers = null;
        if (this.localStream) { this.localStream.getTracks().forEach((track) => track.stop()); this.localStream = null; }
        if (this._link) { this._link.close(); this._link = null; }
        if (this.audioContext) this.audioContext.suspend().catch(() => {});   // it costs battery while it runs; connect() wakes it
        this.roomCode = '';
        this._code = '';
        this._lookups = 0;
        this.peerId = null;
        this.muted = false;
    }

    _send(payload) { return Boolean(this._link) && this._link.send(payload); }

    _handle(msg) {
        log.debug('CALL', 'Received:', msg.type);
        switch (msg.type) {
            case 'call-joined': {
                const returned = this._link.recovering;
                const resumed = msg.resumed === true && msg.peerId === this.peerId;
                this._link.settle(msg.protocol >= CallClient.PROTOCOL);
                this._lookups = 0;
                this.roomCode = this._code = msg.code;
                this.peerId = msg.peerId;
                if (typeof msg.session === 'string') this.session = msg.session;
                this.iceServers = CallClient.sanitizeIceServers(msg.iceServers);
                if (this.iceServers) {
                    const relays = this.iceServers.filter((s) => s.urls.some((u) => u.startsWith('turn'))).length;
                    log.info('WEBRTC', 'ICE servers:', this.iceServers.length, '(' + relays + ' TURN)');
                }
                const peers = Array.isArray(msg.peers) ? msg.peers : [];
                this.names = new Map(peers.map((peer) => [peer.peerId, peer.username]));
                // Back as someone new, the others have let go of our old connections. Otherwise only those
                // to people who left in the meantime go.
                for (const peerId of [...this.peers.keys()]) if (!resumed || !this.names.has(peerId)) this._removePeer(peerId);
                log.info('CALL', returned ? 'Back in the call' : 'In a call', 'with', peers.length, 'other(s)');
                if (returned) this._send({ type: 'mute', muted: this.muted });
                if (this.onJoined) this.onJoined(msg.code, returned);
                // Whoever arrives calls those already there. Someone who is away right now calls on their return.
                for (const peer of peers) {
                    if (!peer.away && this.peerState(peer.peerId) !== 'connected') this._createPeer(peer.peerId, true);
                }
                break;
            }
            case 'peer-joined':
                this.names.set(msg.peerId, msg.username);
                break;
            case 'signal':
                this._handleSignal(msg.from, msg.signal);
                break;
            case 'peer-left':
                this._removePeer(msg.peerId);
                this.names.delete(msg.peerId);
                break;
            case 'call-users': {
                const users = Array.isArray(msg.users) ? msg.users : [];
                for (const user of users) this.names.set(user.peerId, user.username);
                if (this.onUsers) this.onUsers(users);
                break;
            }
            case 'error':
                this._handleError(msg);
                break;
            default:
                break;
        }
    }

    _handleError(msg) {
        if (!this._link.recovering) {
            if (this.inCall) { if (this.onError) this.onError(msg.message); }
            else this._fail(msg.message);
            return;
        }
        // Same reasoning as in ChatClient.
        if (msg.code === 'name-taken' || msg.code === 'slow-down' || (msg.code === 'not-found' && ++this._lookups < ChatClient.MAX_LOOKUPS)) this._link.retry();
        else this._finish(msg.code === 'not-found' ? 'The connection was lost, and the call has ended since.' : 'Could not rejoin the call: ' + msg.message);
    }

    _setState(peerId, peer, state) {
        if (peer.state === state || this.peers.get(peerId) !== peer) return;
        peer.state = state;
        if (this.onPeerState) this.onPeerState();
    }

    _createPeer(peerId, initiator) {
        this._removePeer(peerId);
        const pc = new RTCPeerConnection({ iceServers: this.iceServers || CallClient.ICE_SERVERS, iceTransportPolicy: CallClient.ICE_TRANSPORT_POLICY });
        const peer = { pc, initiator, fresh: initiator, state: 'connecting', audio: null, pendingCandidates: [], remoteReady: false, rescue: null };
        this.peers.set(peerId, peer);
        if (this.localStream) this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));

        pc.ontrack = (event) => {
            const stream = event.streams[0] || new MediaStream([event.track]);
            if (!peer.audio) {
                peer.audio = document.createElement('audio');
                peer.audio.autoplay = true;
                peer.audio.setAttribute('playsinline', '');
                this._audioHost.appendChild(peer.audio);
            }
            if (peer.audio.srcObject !== stream) {
                peer.audio.srcObject = stream;
                this._watchLevel(peerId, stream);
            }
            const playing = peer.audio.play();
            if (playing && playing.catch) playing.catch(() => {});
        };
        pc.onicecandidate = (event) => {
            if (event.candidate) this._send({ type: 'signal', to: peerId, signal: { candidate: event.candidate.toJSON() } });
        };
        pc.onconnectionstatechange = () => {
            log.debug('WEBRTC', peerId, pc.connectionState);
            clearTimeout(peer.rescue);
            if (pc.connectionState === 'connected') {
                this._setState(peerId, peer, 'connected');
                this._reportPath(peerId, pc);
            } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
                this._setState(peerId, peer, 'lost');
            }
            if (pc.connectionState === 'failed') this._repair(peerId, peer);
        };
        // Only the initiator ever offers, so the two sides can never offer at the same time.
        if (initiator) pc.onnegotiationneeded = () => this._offer(peerId, peer);
        log.debug('WEBRTC', 'Peer connection created for', peerId, initiator ? '(initiator)' : '(responder)');
        if (this.onPeerState) this.onPeerState();
        return peer;
    }

    // A connection broke down for good. The side that made it finds it a new path. That offer can get lost
    // (its signaling connection may be down too), so after a while the other side starts over instead; the
    // two ends wait for different lengths of time so they do not do it at once.
    _repair(peerId, peer) {
        if (peer.initiator && peer.pc.restartIce) { peer.pc.restartIce(); return; }
        const wait = peer.initiator ? 0 : this.peerId < peerId ? CallClient.RESCUE_MS : 2 * CallClient.RESCUE_MS;
        peer.rescue = setTimeout(() => { if (this.peers.get(peerId) === peer) this._createPeer(peerId, true); }, wait);
    }

    async _offer(peerId, peer) {
        const { pc } = peer;
        if (pc.signalingState !== 'stable') return;
        try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            const signal = { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }, fresh: peer.fresh || undefined };
            if (this._send({ type: 'signal', to: peerId, signal })) peer.fresh = false;
            log.debug('WEBRTC', 'Sent offer to', peerId);
        } catch (err) { log.error('WEBRTC', 'Offer failed:', err.message); }
    }

    async _handleSignal(from, signal) {
        if (!signal || typeof from !== 'string') return;
        try {
            if (signal.sdp && signal.sdp.type === 'offer') {
                let peer = this.peers.get(from);
                // Reuse a healthy connection for a renegotiation (ICE restart); otherwise start fresh.
                if (signal.fresh || !peer || peer.pc.signalingState !== 'stable' || peer.pc.connectionState === 'closed') peer = this._createPeer(from, false);
                await peer.pc.setRemoteDescription(signal.sdp);
                peer.remoteReady = true;
                await this._flushCandidates(peer);
                const answer = await peer.pc.createAnswer();
                await peer.pc.setLocalDescription(answer);
                this._send({ type: 'signal', to: from, signal: { sdp: { type: answer.type, sdp: answer.sdp } } });
                return;
            }
            const peer = this.peers.get(from);
            if (!peer) return;
            if (signal.sdp && signal.sdp.type === 'answer') {
                if (peer.pc.signalingState === 'have-local-offer') {
                    await peer.pc.setRemoteDescription(signal.sdp);
                    peer.remoteReady = true;
                    await this._flushCandidates(peer);
                }
                return;
            }
            if (signal.candidate) {
                if (peer.remoteReady) await peer.pc.addIceCandidate(signal.candidate).catch((err) => log.debug('WEBRTC', 'Candidate rejected:', err.message));
                else if (peer.pendingCandidates.length < CallClient.MAX_PENDING_CANDIDATES) peer.pendingCandidates.push(signal.candidate);   // arrived before the remote description
            }
        } catch (err) { log.error('WEBRTC', 'Signal error:', err.message); }
    }

    async _flushCandidates(peer) {
        const pending = peer.pendingCandidates.splice(0);
        for (const candidate of pending) await peer.pc.addIceCandidate(candidate).catch(() => {});
    }

    _removeAllPeers() { for (const peerId of [...this.peers.keys()]) this._removePeer(peerId); }

    _removePeer(peerId) {
        const peer = this.peers.get(peerId);
        if (!peer) return;
        this.peers.delete(peerId);
        clearTimeout(peer.rescue);
        try {
            peer.pc.ontrack = null;
            peer.pc.onicecandidate = null;
            peer.pc.onnegotiationneeded = null;
            peer.pc.onconnectionstatechange = null;
            peer.pc.close();
        } catch { /* already closed */ }
        if (peer.audio) { peer.audio.srcObject = null; peer.audio.remove(); }
        const meter = this._meters.get(peerId);
        if (meter) { try { meter.source.disconnect(); } catch { /* ignore */ } this._meters.delete(peerId); }
        if (this.onSpeaking) this.onSpeaking(peerId, false);
        if (this.paths.delete(peerId) && this.onPath) this.onPath();
        log.debug('WEBRTC', 'Peer removed:', peerId);
    }

    // Which way the audio actually goes: straight to the peer, or relayed through a TURN server.
    async _reportPath(peerId, pc) {
        let stats;
        try { stats = await pc.getStats(); } catch { return; }
        if (!this.peers.has(peerId) || this.peers.get(peerId).pc !== pc) return;
        let pair = null;
        stats.forEach((report) => {
            if (report.type === 'transport' && report.selectedCandidatePairId) pair = stats.get(report.selectedCandidatePairId) || pair;
        });
        if (!pair) stats.forEach((report) => { if (report.type === 'candidate-pair' && (report.selected || report.nominated) && report.state === 'succeeded') pair = pair || report; });
        if (!pair) return;
        const local = stats.get(pair.localCandidateId) || {};
        const remote = stats.get(pair.remoteCandidateId) || {};
        const path = local.candidateType === 'relay' || remote.candidateType === 'relay' ? 'relay' : 'direct';
        log.info('WEBRTC', 'Connected to', this.names.get(peerId) || peerId, 'via', path, '(' + (local.candidateType || '?') + ' → ' + (remote.candidateType || '?') + ')');
        this.paths.set(peerId, path);
        if (this.onPath) this.onPath();
    }

    // Only well-formed entries reach RTCPeerConnection; anything odd falls back to the built-in STUN list.
    static sanitizeIceServers(list) {
        if (!Array.isArray(list)) return null;
        const out = [];
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const hasCredentials = typeof item.username === 'string' && item.username && typeof item.credential === 'string' && item.credential;
            // Browsers throw on a turn: entry without credentials, so such URLs are dropped rather than the whole call.
            const urls = (Array.isArray(item.urls) ? item.urls : [item.urls]).filter((u) => typeof u === 'string' && (/^stuns?:/.test(u) || (/^turns?:/.test(u) && hasCredentials)));
            if (!urls.length) continue;
            const entry = { urls };
            if (typeof item.username === 'string') entry.username = item.username;
            if (typeof item.credential === 'string') entry.credential = item.credential;
            out.push(entry);
        }
        return out.length ? out : null;
    }

    // Voice activity: sample each stream's level a few times a second.
    _watchLevel(id, stream) {
        if (!this.audioContext) return;
        const old = this._meters.get(id);
        if (old) { try { old.source.disconnect(); } catch { /* ignore */ } }
        try {
            const source = this.audioContext.createMediaStreamSource(stream);
            const analyser = this.audioContext.createAnalyser();
            analyser.fftSize = 512;
            analyser.smoothingTimeConstant = 0.5;
            source.connect(analyser);
            this._meters.set(id, { source, analyser, data: new Uint8Array(analyser.fftSize), speaking: false });
            if (!this._meterTimer) this._meterTimer = setInterval(() => this._sampleLevels(), 120);
        } catch (err) { log.warn('CALL', 'Level meter unavailable:', err.message); }
    }

    _sampleLevels() {
        for (const [id, meter] of this._meters) {
            meter.analyser.getByteTimeDomainData(meter.data);
            let sum = 0;
            for (let i = 0; i < meter.data.length; i++) { const v = (meter.data[i] - 128) / 128; sum += v * v; }
            const rms = Math.sqrt(sum / meter.data.length);
            const speaking = rms > CallClient.SPEAKING_THRESHOLD && !(id === 'self' && this.muted);
            if (speaking !== meter.speaking) {
                meter.speaking = speaking;
                if (this.onSpeaking) this.onSpeaking(id, speaking);
            }
        }
    }
}
CallClient.ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];   // used only if the server sends none
/** @type {RTCIceTransportPolicy} */
CallClient.ICE_TRANSPORT_POLICY = 'all';   // 'relay' forces every call through TURN (handy for testing a relay)
CallClient.SPEAKING_THRESHOLD = 0.04;
CallClient.PROTOCOL = 2;                   // the server answers pings and lets a lost connection resume (see lib/call.js)
CallClient.RESCUE_MS = 7000;
CallClient.MAX_PENDING_CANDIDATES = 64;
CallClient.ENDINGS = {
    unreachable: 'Could not reach the call server. Check your connection and try again.',
    lost: 'The connection to the call server was lost.',
    'gave-up': 'Could not reconnect to the call.',
};

// ─── JSAIClient: streams answers from /api/ai/chat (Server-Sent Events) ───
class JSAIClient {
    constructor() {
        this._controller = null;
        this.streaming = false;
        this.onToken = null;      // (fullTextSoFar)
        this.onNotice = null;     // (text) the model stopped early
        this.onComplete = null;   // (fullText)
        this.onError = null;      // (message, partialText)
    }

    async chat(messages) {
        if (this.streaming) return;
        this.streaming = true;
        const controller = new AbortController();
        this._controller = controller;
        const body = JSON.stringify({ messages });
        let fullText = '';
        // The server says something at least every 15 seconds, even while the model is still thinking (see
        // lib/gemini.js), so a much longer silence means the connection has died without telling anyone.
        let stalled = false;
        let watchdog = null;
        const alive = (extraMs) => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => { stalled = true; controller.abort(); }, JSAIClient.SILENCE_MS + extraMs);
        };
        try {
            const res = await this._ask(body, controller.signal, () => alive(body.length / SocketLink.SLOWEST_CHARS_PER_MS));
            if (!res.ok) {
                const answer = await res.json().catch(() => ({}));
                throw new Error(answer.error || 'Request failed (HTTP ' + res.status + ')');
            }
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let failure = null;
            let finished = false;   // the server's [DONE] marker; without it the stream was cut off
            while (!failure) {
                alive(0);
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop();
                for (const rawLine of lines) {
                    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
                    if (!line.startsWith('data:')) continue;
                    const payload = line.slice(5).trim();
                    if (!payload) continue;
                    if (payload === '[DONE]') { finished = true; continue; }
                    let event;
                    try { event = JSON.parse(payload); } catch { continue; }
                    if (event.error) { failure = event.error; break; }
                    if (event.content) {
                        fullText += event.content;
                        if (this.onToken) this.onToken(fullText);
                    }
                    if (event.notice && this.onNotice) this.onNotice(event.notice);
                }
            }
            if (failure) throw new Error(failure);
            if (!finished) throw new Error('The connection closed before the answer finished.');
            log.info('AI', 'Response:', fullText.length, 'chars');
            if (this.onComplete) this.onComplete(fullText);
        } catch (err) {
            if (controller.signal.aborted && !stalled) { log.info('AI', 'Stopped'); return; }
            log.error('AI', 'Error:', stalled ? 'no sign of life from the server' : err.message);
            // A bare network failure surfaces as a TypeError with a browser-specific message.
            const message = stalled ? 'The connection to JS AI went quiet. Check your connection and try again.'
                : err instanceof TypeError ? 'Could not reach JS AI. Check your connection and try again.' : err.message;
            if (this.onError) this.onError(message, fullText);
        } finally {
            clearTimeout(watchdog);
            if (this._controller === controller) { this._controller = null; this.streaming = false; }
        }
    }

    // Sends the question. When the connection fails before the server has said anything, it is sent again;
    // once an answer has begun, starting over is up to the reader.
    async _ask(body, signal, onTry) {
        for (let attempt = 1; ; attempt++) {
            onTry();
            try { return await fetch('/api/ai/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal }); }
            catch (err) {
                if (signal.aborted || attempt >= JSAIClient.MAX_TRIES) throw err;
                log.warn('AI', 'Could not reach the server; trying again');
                await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
                if (signal.aborted) throw err;
            }
        }
    }

    abort() {
        if (this._controller) this._controller.abort();
        this._controller = null;
        this.streaming = false;
    }

    /** { status: 'ok' | 'missing-key' | 'error' | 'offline', model?, reason? } */
    async checkStatus() {
        try {
            const { ok, data } = await fetchJson('/api/ai/status', { timeoutMs: 15000 });
            return ok && data ? data : { status: 'error' };
        } catch { return { status: 'offline' }; }
    }
}
JSAIClient.SILENCE_MS = 45000;
JSAIClient.MAX_TRIES = 3;

// ─── ConversationStore: JS AI conversations in localStorage ───
class ConversationStore {
    static _load() {
        try {
            const data = JSON.parse(localStorage.getItem(ConversationStore.KEY));
            return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
        } catch { return {}; }
    }

    static _save(store) {
        try { localStorage.setItem(ConversationStore.KEY, JSON.stringify(store)); return true; }
        catch (err) { log.error('AI', 'Could not save conversations:', err.message); return false; }
    }

    static list() {
        return Object.values(ConversationStore._load())
            .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages))
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .map((c) => ({ id: c.id, title: c.title || 'New conversation', messageCount: c.messages.length, updatedAt: c.updatedAt || c.createdAt || 0 }));
    }

    static get(id) {
        const conv = ConversationStore._load()[id];
        return conv && Array.isArray(conv.messages) ? conv : null;
    }

    /** Returns the new conversation, or null when the browser refused to store it. */
    static create(title) {
        const store = ConversationStore._load();
        const id = 'conv_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        const conv = { id, title, messages: [], createdAt: Date.now(), updatedAt: Date.now() };
        store[id] = conv;
        return ConversationStore._save(store) ? conv : null;
    }

    /** Returns false when the browser refused to store it (storage full). */
    static save(conv) {
        const store = ConversationStore._load();
        const before = conv.updatedAt;
        conv.updatedAt = Date.now();
        store[conv.id] = conv;
        if (ConversationStore._save(store)) return true;
        conv.updatedAt = before;   // it still says which version is in the store
        return false;
    }

    static delete(id) {
        const store = ConversationStore._load();
        delete store[id];
        ConversationStore._save(store);
    }
}
ConversationStore.KEY = 'jsos_ai_conversations';
