'use strict';

// Calls between people whose networks do not let them connect directly, through the built-in relay.

const { test } = require('node:test');
const { setup } = require('./harness');
const { callTests } = require('./call-page');

if (Number(process.versions.node.split('.')[0]) < 24) {
    test('calls through the relay', { skip: 'the built-in relay needs Node.js 24' }, () => {});
} else {
    const kit = setup({
        TURN_PORT: String(34000 + Math.floor(Math.random() * 700)), TURN_RELAY_PORTS: '49400-49431',
        PUBLIC_IP: '203.0.113.10',   // behind a router, as at home
    });
    const visit = async (...options) => {
        const visitor = await kit.visit(...options);
        await visitor.page.evaluate(() => { CallClient.ICE_TRANSPORT_POLICY = 'relay'; });
        return visitor;
    };
    callTests({ visit, link: kit.link }, 'In call · relayed');
}
