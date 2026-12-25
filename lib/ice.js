'use strict';

// ─── JS Call connectivity: STUN, TURN and the built-in relay ───
// Audio travels browser to browser, or through a relay where that fails. The server hands out the
// list of ICE servers each browser uses to find a path:
//   • STUN tells a browser its public address, so peers on different networks can connect directly.
//   • TURN relays the audio when that fails: symmetric NAT, firewalls that block UDP, most schools.
// TURN_PORT starts a relay inside this process (pure JavaScript, nothing to install); TURN_URLS
// points at an external one instead or as well. Each browser gets credentials of its own that expire;
// only an external relay can have a fixed pair instead (TURN_USERNAME and TURN_PASSWORD).

const crypto = require('crypto');
const net = require('net');
const { setTimeout: sleep } = require('timers/promises');
const config = require('./config');
const { log } = require('./log');
const { hostnameOf } = require('./http');
const upnp = require('./upnp');

const REALM = 'jsos';
const PUBLIC_IP_TIMEOUT_MS = 5000;
const LISTEN_TIMEOUT_MS = 5000;
const ROUTER_ADDRESS_WAIT_MS = 10000;
const secret = config.ice.turnSecret || crypto.randomBytes(32).toString('base64url');

/** @type {{ server: any, listening: string[], externalIp: string | null, turnError: string | null, upnp: { mapper: any, mapped: number, wanted: number } | null, upnpError: string | null }} */
const state = {
    server: null,            // the built-in TURN server once it listens
    listening: [],           // ['udp 3478', 'tcp 3478']
    externalIp: config.ice.publicIp || null,
    turnError: null,
    upnp: null,              // { mapper, mapped, wanted } once forwarding has begun
    upnpError: null,
};

// An external relay needs credentials; browsers refuse a turn: entry without them.
const externalTurnUsable = config.ice.turnUrls.length > 0 && Boolean((config.ice.turnUsername && config.ice.turnPassword) || config.ice.turnSecret);

// TURN REST credentials: username "<expiry>:<user>", password HMAC-SHA1(secret, username). coturn-compatible.
function mintCredentials(userId, turnSecret) {
    const username = Math.floor(Date.now() / 1000 + config.ice.credentialTtlSec) + ':' + userId;
    const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');
    return { username, credential };
}

/** ICE servers for one browser. `userId` scopes its temporary TURN credentials; `hostHeader` is how it reached us. */
function iceServersFor(userId, hostHeader) {
    const servers = [{ urls: config.ice.stunUrls }];
    const safeId = String(userId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'guest';
    if (externalTurnUsable) {
        const entry = { urls: config.ice.turnUrls };
        if (config.ice.turnUsername && config.ice.turnPassword) {
            entry.username = config.ice.turnUsername;
            entry.credential = config.ice.turnPassword;
        } else {
            Object.assign(entry, mintCredentials(safeId, config.ice.turnSecret));
        }
        servers.push(entry);
    }
    if (state.server) {
        const name = config.ice.publicHost || hostnameOf(hostHeader) || state.externalIp;
        if (name) {
            const host = net.isIPv6(name) ? `[${name}]` : name;
            const port = config.ice.turnPort;
            servers.push({ urls: [`turn:${host}:${port}?transport=udp`, `turn:${host}:${port}?transport=tcp`], ...mintCredentials(safeId, secret) });
        }
    }
    return servers;
}

async function detectPublicIp() {
    try {
        const { getPublicIP } = await import('turn-server');
        return await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), PUBLIC_IP_TIMEOUT_MS);
            getPublicIP(config.ice.stunUrls[0], (err, info) => { clearTimeout(timer); resolve(!err && info && info.ip ? info.ip : null); });
        });
    } catch { return null; }
}

// Forwarding dozens of ports takes seconds on a good router and minutes on a slow one, so nothing waits for it.
async function startUpnp() {
    const ports = upnp.portsFor(config.ice, config.port);
    const forwarding = { mapper: null, mapped: 0, wanted: ports.length };
    state.upnp = forwarding;
    try {
        const result = await upnp.mapPorts(ports, {
            onMapper: (mapper) => { forwarding.mapper = mapper; },
            onAddress: (ip) => { if (!state.externalIp) state.externalIp = ip; },
        });
        if (state.upnp !== forwarding) return;   // the server is shutting down
        forwarding.mapped = result.mapped;
        log('CALL', `UPnP: forwarded ${result.mapped}/${result.wanted} ports on the router` + (result.externalIp ? ` (public address ${result.externalIp})` : ''));
        for (const failure of result.failures.slice(0, 3)) log.warn('CALL', `UPnP: port ${failure.port}/${failure.protocol} not forwarded: ${failure.error}`);
        if (!result.mapped) state.upnpError = result.failures[0] ? result.failures[0].error : 'no ports forwarded';
    } catch (err) {
        if (state.upnp !== forwarding) return;
        state.upnp = null;
        state.upnpError = err.message;
        log.warn('CALL', 'UPnP: could not forward ports (' + err.message + '). Forward them on the router by hand; see .env.example.');
    }
}

async function startTurn() {
    // Stays on 0.9: version 0.10 replaces Node's own cryptography with a package by the same author.
    let createServer;
    try { ({ createServer } = await import('turn-server')); }
    catch (err) {
        // turn-server needs a package that npm only installs for Node.js 24 and later.
        const old = Number(process.versions.node.split('.')[0]) < 24;
        state.turnError = old ? `it needs Node.js 24 or newer (this is ${process.version})` : 'turn-server is not installed (run npm install)';
        log.error('CALL', `Built-in TURN relay unavailable: ${state.turnError}. ${err.message}`);
        return;
    }
    const externalIp = state.externalIp;
    const [low, high] = config.ice.turnRelayPorts;
    const relayPorts = high - low + 1;   // one per allocation
    const server = createServer({
        software: 'JS OS',
        auth: { mechanism: 'long-term', realm: REALM, secret },
        relay: { ip: '0.0.0.0', externalIp: externalIp || undefined, portRange: [low, high] },
        // Anyone in a call gets credentials for this relay, and with them a relay address of their own here. So
        // it only has to connect these addresses with each other, and refuses every other destination: it is
        // no way into this machine or its network, and nobody can send traffic to the internet from here.
        // (Of the machine's own ports turn-server only lets relay ports be reached.)
        deniedPeers: ['0.0.0.0/0', '::/0'],
        allowedPeers: externalIp ? [externalIp] : [],
        allowTcpRelay: false,
        maxConnections: 4096,
        userQuota: 32,                                     // one caller holds two allocations per peer in a mesh call
        ipQuota: Math.max(8, Math.floor(relayPorts * 0.75)),   // no single address can use up the relay
        totalQuota: Math.max(8, relayPorts),
        idleTimeout: 300000,
    });
    let starting = true;
    await /** @type {Promise<void>} */ (new Promise((resolve) => {
        const timer = setTimeout(resolve, LISTEN_TIMEOUT_MS);
        const settled = () => { clearTimeout(timer); resolve(); };
        server.on('listening', (info) => {
            state.listening.push(`${info.transport} ${info.port}`);
            if (state.listening.length >= 2) settled();
        });
        server.on('error', (err) => {
            if (starting) { state.turnError = err.message; settled(); }
            else log.error('CALL', 'TURN relay error: ' + err.message);
        });
        // A browser closing its connection mid-call, a malformed packet: one client's trouble, not a fault.
        server.on('clientError', (err) => log.debug('CALL', 'TURN client error: ' + err.message));
        try { server.listen({ port: config.ice.turnPort }); }
        catch (err) { state.turnError = err.message; settled(); }
    }));
    starting = false;
    if (!state.listening.length) {
        log.error('CALL', `Built-in TURN relay could not start on port ${config.ice.turnPort}: ${state.turnError || 'unknown error'}`);
        try { server.drain(0, () => {}); } catch { /* nothing to stop */ }
        return;
    }
    state.server = server;
    log('CALL', `TURN relay listening on ${state.listening.join(', ')}; relay ports ${low}-${high}; public address ${externalIp || 'unknown'}`);
    if (!externalIp) log.warn('CALL', 'PUBLIC_IP could not be detected. Set it in .env so relayed calls work from outside your network.');
    else if (/^127\.|^::1$/.test(externalIp)) log.warn('CALL', 'PUBLIC_IP is a loopback address; relayed audio cannot flow through it. Use your LAN or public IP.');
}

/** Starts the built-in relay and port forwarding as configured. Never throws; problems are logged. */
async function start() {
    if (config.onVercel) return;   // functions cannot accept UDP; env.js already said so
    const forwarding = config.ice.upnp ? startUpnp() : null;
    if (!config.ice.turnPort) return;
    if (!state.externalIp) state.externalIp = await detectPublicIp();
    // The router knows the public address too, for a network where STUN cannot be reached.
    const deadline = Date.now() + ROUTER_ADDRESS_WAIT_MS;
    while (forwarding && !state.externalIp && !state.upnpError && Date.now() < deadline) await sleep(200);
    await startTurn();
}

async function stop() {
    const jobs = [];
    if (state.server) {
        const server = state.server;
        state.server = null;
        jobs.push(new Promise((resolve) => { try { server.drain(1000, resolve); } catch { resolve(null); } setTimeout(resolve, 1500).unref(); }));
    }
    if (state.upnp) { jobs.push(upnp.close(state.upnp.mapper)); state.upnp = null; }
    await Promise.all(jobs);
}

/** The state of the relay and the port forwarding, for /health. */
function describe() {
    const turn = state.server ? 'built-in' : externalTurnUsable ? 'external' : 'off';
    return {
        stun: config.ice.stunUrls.length,
        turn,
        turnPort: state.server ? config.ice.turnPort : undefined,
        upnp: state.upnp ? `${state.upnp.mapped}/${state.upnp.wanted} ports` : config.ice.upnp ? 'failed' : 'off',
        healthy: !state.turnError && !state.upnpError,
    };
}

// Short enough for the startup banner column.
function summary() {
    if (config.onVercel) return externalTurnUsable ? 'STUN + external TURN' : 'STUN only';
    if (config.ice.turnPort > 0) return state.server ? `STUN + TURN :${config.ice.turnPort}` + (config.ice.upnp ? ' + UPnP' : '') : 'STUN only (TURN failed)';
    return externalTurnUsable ? 'STUN + external TURN' : 'STUN only (no TURN_PORT)';
}

module.exports = { start, stop, iceServersFor, describe, summary };
