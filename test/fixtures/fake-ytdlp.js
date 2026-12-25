#!/usr/bin/env node
'use strict';

// Stands in for yt-dlp in the tests. What it does is chosen by the video id it is asked about.
const fs = require('node:fs');
const path = require('node:path');

const id = process.argv.at(-1).split('v=')[1];
fs.writeFileSync(path.join(process.env.TMPDIR, 'last-run.json'), JSON.stringify({ args: process.argv.slice(2), env: process.env }));

const answer = (info) => process.stdout.write(JSON.stringify(info));
switch (id) {
    case 'HLSVIDEO001': case 'HLSVIDEO002': case 'DEADVIDEO01':
        answer({ title: 'A video', formats: [{ protocol: 'https' }, { protocol: 'm3u8_native', manifest_url: `https://manifest.googlevideo.com/${id}/master.m3u8` }] });
        break;
    case 'NOHLSVIDEO1': answer({ title: 'No HLS', formats: [{ protocol: 'https' }] }); break;
    case 'LIVEVIDEO01': answer({ title: 'Live', is_live: true, formats: [] }); break;
    case 'EVILVIDEO01': answer({ formats: [{ protocol: 'm3u8', manifest_url: 'https://googlevideo.com.evil.example/x.m3u8' }] }); break;
    case 'WARNVIDEO01': process.stderr.write('WARNING: [youtube] WARNVIDEO01: something to know\n'); answer({ formats: [] }); break;
    case 'GONEVIDEO01': process.stderr.write('ERROR: [youtube] GONEVIDEO01: This video is unavailable\n'); process.exitCode = 1; break;
    case 'JUNKVIDEO01': process.stdout.write('not json'); break;
    case 'HANGVIDEO01': setInterval(() => {}, 1000); fs.writeFileSync(path.join(process.env.TMPDIR, 'hanging'), String(process.pid)); break;
    default: process.exitCode = 2;
}
