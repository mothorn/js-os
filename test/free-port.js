'use strict';

const net = require('node:net');
const { once } = require('node:events');

/** A port on this machine that nobody is using. */
module.exports = async function freePort() {
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    probe.close();
    return port;
};
