'use strict';

// ─── Rate limiting (token buckets per key), places for work in progress, and connection accounting ───

const config = require('./config');

const MAX_BUCKETS = 50000;   // forged identities cannot grow the map without bound
const CLEAN_UP_MS = 5 * 60 * 1000;
const EVERYONE = 'everyone';   // the key of a budget all visitors share

class RateLimiter {
    constructor(configs = config.limits.rate) {
        this.configs = configs;
        this.buckets = new Map();
        this._gc = setInterval(() => this._forgetFull(), CLEAN_UP_MS);
        this._gc.unref();
    }

    // A bucket that has filled up again says nothing that a new one would not.
    _forgetFull() {
        const now = Date.now();
        for (const [key, { tokens, lastAccess, cfg }] of this.buckets) {
            if (tokens + (now - lastAccess) / 1000 * cfg.refillPerSec >= cfg.max) this.buckets.delete(key);
        }
    }

    // The oldest bucket goes, rather than letting newcomers through unlimited. A shared one stays, or a
    // crowd of addresses could start its count again.
    _makeRoom() {
        for (const id of this.buckets.keys()) {
            if (id.startsWith(EVERYONE + ':')) continue;
            this.buckets.delete(id);
            return;
        }
    }

    // The bucket for (key, type), topped up to now.
    _bucket(key, type, cfg) {
        const id = key + ':' + type;
        const now = Date.now();
        let bucket = this.buckets.get(id);
        if (!bucket) {
            if (this.buckets.size >= MAX_BUCKETS) this._makeRoom();
            bucket = { tokens: cfg.max, lastAccess: now, cfg };
            this.buckets.set(id, bucket);
        }
        bucket.tokens = Math.min(cfg.max, bucket.tokens + Math.max(0, now - bucket.lastAccess) / 1000 * cfg.refillPerSec);   // clocks get set back
        bucket.lastAccess = now;
        return bucket;
    }

    /** Returns true when the caller may proceed, false when the bucket for (key, type) is empty. */
    consume(key, type) {
        const cfg = this.configs[type];
        if (!cfg) return true;
        const bucket = this._bucket(key, type, cfg);
        if (bucket.tokens < 1) return false;
        bucket.tokens -= 1;
        return true;
    }

    /** Returns what consume() took, for something that came to nothing. */
    giveBack(key, type) {
        const bucket = this.buckets.get(key + ':' + type);
        if (bucket) bucket.tokens = Math.min(bucket.cfg.max, bucket.tokens + 1);
    }

    /** Whether consume() would succeed, without taking anything. */
    available(key, type) {
        const cfg = this.configs[type];
        return !cfg || this._bucket(key, type, cfg).tokens >= 1;
    }

    /** Whole seconds until the bucket for (key, type) holds a token again; what Retry-After should say. */
    retryAfterSec(key, type) {
        const cfg = this.configs[type];
        const bucket = this.buckets.get(key + ':' + type);
        if (!cfg || !bucket) return 1;
        return Math.max(1, Math.ceil((1 - bucket.tokens) / cfg.refillPerSec));
    }

    destroy() { clearInterval(this._gc); }
}

/**
 * A limited number of places for work in progress, of which no visitor gets more than a share: otherwise
 * one of them could keep everybody else out by never finishing.
 */
class Places {
    constructor(total, perVisitor) {
        this.total = total;
        this.perVisitor = perVisitor;
        this.taken = 0;
        this.byVisitor = new Map();
    }

    /** Takes a place. Returns the function that gives it back, or null when there is none to be had. */
    take(visitor) {
        const own = this.byVisitor.get(visitor) || 0;
        if (this.taken >= this.total || own >= this.perVisitor) return null;
        this.taken += 1;
        this.byVisitor.set(visitor, own + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.taken -= 1;
            const left = this.byVisitor.get(visitor) - 1;
            if (left) this.byVisitor.set(visitor, left); else this.byVisitor.delete(visitor);
        };
    }
}

class ConnectionTracker {
    constructor() {
        this.total = 0;
        this.perIp = new Map();
    }

    add(ip) {
        this.total += 1;
        this.perIp.set(ip, (this.perIp.get(ip) || 0) + 1);
    }

    remove(ip) {
        this.total = Math.max(0, this.total - 1);
        const count = (this.perIp.get(ip) || 1) - 1;
        if (count <= 0) this.perIp.delete(ip);
        else this.perIp.set(ip, count);
    }

    canConnect(ip) {
        if (this.total >= config.limits.maxConnections) return { ok: false, reason: 'Server at capacity' };
        if ((this.perIp.get(ip) || 0) >= config.limits.maxPerIp) return { ok: false, reason: 'Too many connections from your IP' };
        return { ok: true };
    }
}

module.exports = { RateLimiter, Places, ConnectionTracker, EVERYONE };
