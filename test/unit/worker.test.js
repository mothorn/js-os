'use strict';

// The service worker without a browser, for what the browser tests cannot bring about.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('while it is still downloading, it keeps the copy of the worker before it fit for use', async () => {
    const stored = new Map([
        ['jsos-v4.1.0', new Map([['/', 'the page of 4.2.0, just stored'], ['/index.html', 'the page of 4.1.0'], ['/js/core.js', 'the script of 4.1.0']])],
        ['jsos-runtime', new Map([['/', 'not its business']])],
    ]);
    const handlers = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'sw.js'), 'utf8'), {
        self: { addEventListener: (event, handler) => { handlers[event] = handler; } },
        caches: { keys: async () => [...stored.keys()], open: async (name) => stored.get(name), match: async () => undefined },
        fetch: () => new Promise(() => {}),   // a slow line
        setInterval: (run, ms) => setInterval(run, ms).unref(),
        clearInterval,
    });
    handlers.install({ waitUntil() {} });
    const contents = () => [...stored].map(([name, files]) => [name, [...files.keys()]]);
    for (let i = 0; i < 200 && stored.get('jsos-v4.1.0').has('/'); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(contents(), [['jsos-v4.1.0', ['/index.html', '/js/core.js']], ['jsos-runtime', ['/']]]);
});
