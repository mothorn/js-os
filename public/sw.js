// ─── JS OS service worker: instant start, offline shell, notification clicks ───
//
// The shell (the page, its styles, scripts, icons and sounds) is answered from a cache at once, so
// starting JS OS costs the same on a weak connection as on a fast one. Behind every start one small
// request asks the server for the versions of its files. When some have changed, those are downloaded
// into a new cache, which the next page load uses. Every version has a cache of its own and a page
// stays with the one it was started from, so it is never built from files of two versions.
//
// Live data (API, health) is never cached.

const SHELL_PREFIX = 'jsos-shell-';     // + a number that only grows; the highest complete one is in use
const RUNTIME = 'jsos-runtime';         // everything else worth keeping (the video player library)
const VERSIONS = '/__versions';         // the versions of a shell's files, written last: without it, a shell is incomplete

// Every file index.html needs. A test keeps this list in step with the page.
const SHELL_FILES = [
    '/index.html',
    '/manifest.json',
    '/favicon.ico',
    '/css/style.css',
    '/scripts/start.js',
    '/scripts/config.js',
    '/scripts/core.js',
    '/scripts/clients.js',
    '/scripts/apps/chat.js',
    '/scripts/apps/ai.js',
    '/scripts/apps/tube.js',
    '/scripts/apps/call.js',
    '/scripts/desktop.js',
    '/images/logo.png',
    '/images/icon-192.png',
    '/images/icon-512.png',
    '/images/icon-512-maskable.png',
    '/images/apple-touch-icon.png',
    '/sounds/startup.mp3',
    '/sounds/message_sent.mp3',
    '/sounds/minimize_fullscreen_close.mp3',
];

// Which shell each page was started from. A worker is stopped when idle and forgets this, by which time
// a page has long loaded.
const pages = new Map();

/** The shell in use: { name, versions }, or null before the first complete download. */
async function newestShell() {
    const names = (await caches.keys()).filter((name) => name.startsWith(SHELL_PREFIX)).sort().reverse();
    for (const name of names) {
        const versions = await caches.match(VERSIONS, { cacheName: name });
        if (versions) return { name, versions: await versions.json() };
    }
    return null;
}

async function serverVersions() {
    const response = await fetch('/api/files', { cache: 'no-store' });
    if (!response.ok) throw new Error('/api/files answered ' + response.status);
    return response.json();
}

// 'no-cache' revalidates, so right after a first visit hardly anything is downloaded twice. A replaced
// file is asked for by version, which gets it past any cache in between that still has the old one.
async function download(file, replaces) {
    const address = replaces ? file + '?v=' + replaces : file;
    let response = await fetch(address, { cache: 'no-cache' });
    // The browser may have only pieces of a sound, left there by its player, and then asks for a piece again.
    if (response.status === 206) response = await fetch(address, { cache: 'reload' });
    if (response.status !== 200 || response.type !== 'basic') throw new Error(file + ' answered ' + response.status);
    // A browser refuses to build a page from an answer that was reached through a redirect.
    return response.redirected ? new Response(await response.blob(), { headers: { 'Content-Type': response.headers.get('Content-Type') || '' } }) : response;
}

// Brings the shell up to date, or leaves everything as it was. Resolves true when there is a new one.
let updating = null;
function update() {
    updating = updating || (async () => {
        const [current, wanted] = await Promise.all([newestShell(), serverVersions()]);
        // A server with other files belongs to another version of this worker, which is on its way.
        if (!SHELL_FILES.every((file) => wanted[file])) throw new Error('the server does not have all of these files');
        const have = current ? current.versions : {};
        if (current && SHELL_FILES.every((file) => have[file] === wanted[file])) return false;

        // The shell in use stays: it may be feeding a page that is loading right now. Older ones have served
        // their time, and an incomplete one is left from a download that was cut off.
        for (const old of await caches.keys()) {
            if (old.startsWith(SHELL_PREFIX) && !(current && old === current.name)) await caches.delete(old);
        }
        // The time, unless the clock was ahead when the current one was stored: it would stay the highest.
        const name = SHELL_PREFIX + Math.max(Date.now(), current ? Number(current.name.slice(SHELL_PREFIX.length)) + 1 : 0);
        const shell = await caches.open(name);
        try {
            await Promise.all(SHELL_FILES.map(async (file) => {
                const kept = have[file] === wanted[file] && await caches.match(file, { cacheName: current.name });
                await shell.put(file, kept || await download(file, have[file] && wanted[file]));
            }));
            const after = await serverVersions();
            if (SHELL_FILES.some((file) => after[file] !== wanted[file])) throw new Error('the server was updated meanwhile');
            await shell.put(VERSIONS, new Response(JSON.stringify(wanted)));
        } catch (err) {
            await caches.delete(name);
            throw err;
        }
        return true;
    })().finally(() => { updating = null; });
    return updating;
}

// The worker of 4.1.0 is in charge until this one is complete, which can take a while on a slow line. It stores each
// page it is given under "/", beside its own scripts, which are not the ones of that page, and without a connection
// it could start with neither. Without that page it goes back to the "/index.html" that came with its scripts.
async function sparePredecessor() {
    for (const name of await caches.keys()) if (name.startsWith('jsos-v')) await (await caches.open(name)).delete('/');
}

self.addEventListener('install', (event) => {
    const sparing = setInterval(sparePredecessor, 500);
    event.waitUntil(update().finally(() => clearInterval(sparing)).then(() => self.skipWaiting()));
});

// Activate: drop caches left by older versions of this file and take over open pages.
self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.filter((name) => !name.startsWith(SHELL_PREFIX) && name !== RUNTIME).map((name) => caches.delete(name)));
        await self.clients.claim();
    })());
});

// Media elements ask for byte ranges, and Safari will not play a sound that is answered in full.
async function slice(request, response) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
    if (!range || (range[1] === '' && range[2] === '')) return response;
    const body = await response.arrayBuffer();
    const size = body.byteLength;
    const start = range[1] === '' ? Math.max(size - Number(range[2]), 0) : Number(range[1]);
    const end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
    if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    }
    return new Response(body.slice(start, end + 1), {
        status: 206,
        statusText: 'Partial Content',
        headers: {
            'Content-Type': response.headers.get('Content-Type') || 'application/octet-stream',
            'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
            'Content-Length': String(end - start + 1),
        },
    });
}

function offline() {
    return new Response('You are offline and this file is not cached.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
}

async function pageLoad(event) {
    const shell = await newestShell();
    const page = shell && await caches.match('/index.html', { cacheName: shell.name });
    if (page && event.resultingClientId) pages.set(event.resultingClientId, shell.name);
    // Offline or in the middle of a deployment: the shell in use stays, the next start checks again.
    event.waitUntil(update().then(async (updated) => {
        if (!updated) return;
        for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage({ type: 'shell-updated' });
    }).catch(() => {}));
    return page || fetch(event.request).catch(offline);
}

async function shellFile(event, path) {
    const name = pages.get(event.clientId) || ((await newestShell()) || {}).name;
    const cached = name && await caches.match(path, { cacheName: name });
    if (cached) return slice(event.request, cached);
    return fetch(event.request).catch(offline);
}

// Anything else from this site: answered from the cache when it is there and refreshed behind the scenes.
// Kept by path alone, so an address with a changing query cannot fill the cache.
async function otherFile(event, path) {
    const request = event.request;
    const cache = await caches.open(RUNTIME).catch(() => null);
    const cached = cache && await cache.match(path);
    const fresh = fetch(path, { cache: 'no-cache' }).then((response) => {
        if (cache && response.status === 200 && response.type === 'basic') {
            event.waitUntil(cache.put(path, response.clone()).catch(() => { /* no room: it is answered all the same */ }));
        }
        return response;
    });
    if (cached) {
        event.waitUntil(fresh.catch(() => {}));
        return slice(request, cached);
    }
    try { return await slice(request, await fresh); }
    catch { return offline(); }
}

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith('/api/') || url.pathname === '/health') return;

    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (request.mode === 'navigate') {
        // Only the desktop itself is a page here; any other address is the server's to answer (or refuse).
        if (path === '/index.html') event.respondWith(pageLoad(event));
        return;
    }
    if (SHELL_FILES.includes(path)) event.respondWith(shellFile(event, path));
    else event.respondWith(otherFile(event, path));
});

// A notification was tapped: focus an open JS OS window or open a new one.
self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
            for (const client of windows) {
                if ('focus' in client) return client.focus();
            }
            return self.clients.openWindow ? self.clients.openWindow('/') : undefined;
        })
    );
});
