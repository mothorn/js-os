# JS OS

JS OS is a web app styled after the Windows 2000 desktop. It has four apps of its own: chat rooms, an AI assistant, a YouTube player and group voice calls. A small Node.js server runs it, on your own computer or on Vercel, and a live copy is at [node-js-os.vercel.app](https://node-js-os.vercel.app).

It's written in plain JavaScript with no front-end framework. The server uses three npm packages (`ws`, `turn-server` and `port-mapper`) and Node's standard library.

## The apps

- JS Chat creates a room with a six-character code that friends type in to join. Messages can include images, which the browser scales down and re-encodes to fit the server's size limit. If a connection drops, the app reconnects and rejoins the room under the same name. It can show a notification for new messages while JS OS is in the background.
- JS AI is a chat with Google's Gemini (`gemini-3.6-flash` by default) that streams answers as they arrive. It saves conversations in the browser, shows answers as formatted Markdown with copy buttons on code blocks, and lets you pull a sent message back into the input box to edit and send it again.
- JS Tube searches YouTube and plays videos inside the JS OS window. The code calls it JSTube.
- JS Call is a group voice call for up to eight people, joined with a room code. It shows who is talking and whether the audio is going direct or through a relay.

JS OS also installs as an app on a phone or computer, and on a narrow screen each window fills the screen.

## What was hard

Video. In version 4.0.0, JS Tube played everything through YouTube's embedded player. To play videos in JS OS's own player, the server runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) to find a video's streams and then relays them, because the stream addresses YouTube hands out only work for whoever requested them. YouTube's separate audio and video streams cut off after about a minute without the tokens its own player sends, so JS Tube uses the HLS streams YouTube offers for some videos, up to 720p. The server rewrites each playlist so every address points back at itself, and it only fetches addresses that came from those playlists, on YouTube's video servers. Videos without HLS, live streams, and every video on the Vercel copy (where YouTube refuses the server's requests) fall back to YouTube's embedded player.

Voice calls. Audio goes straight between browsers over WebRTC, and the server only passes the setup messages between them. That works on most home networks, but strict firewalls at schools, offices and some phone carriers block the direct path. For those networks, a self-hosted server can run its own TURN relay to carry the audio, and it can ask the router to open the ports it needs over UPnP, NAT-PMP or PCP. Anyone in a call gets temporary relay credentials, so the relay refuses to forward to private or loopback addresses. Without that check, a caller could use the relay to reach other machines on the host's network.

Running it in public. The server limits how often each IP address can call the API, open videos, open sockets and send messages. The page only runs scripts from its own site (a Content Security Policy), and other websites can't open its sockets or spend its Gemini key from a visitor's browser. Room codes are six characters from a 32-character alphabet, about a billion combinations, and the server closes any connection that enters eight wrong codes, which makes guessing codes slow.

## How it works

One Node.js process serves the page, a small JSON API and two WebSocket endpoints, one for chat and one for setting up calls. JS AI's answers stream from Gemini through the server as Server-Sent Events, so the API key never reaches the browser. Rooms, names and the last 100 messages of each chat room live in the server's memory. There are no accounts and no database, and JS AI conversations are stored only in the browser.

In the browser, `public/js/core.js` holds the window manager, sounds and notifications, `clients.js` holds the chat, call and AI protocols with no UI, each app has its own file in `public/js/apps/`, and `desktop.js` starts everything. The server code is in `lib/`, one file per job, and `lib/config.js` holds every limit.

## Running it

You need Node.js 20.12 or newer.

```bash
npm install
cp .env.example .env
npm start
```

Then open http://localhost:8080 (`PORT` in `.env` changes the port). JS AI needs a Gemini API key: replace the placeholder after `GEMINI_API_KEY=` in `.env`. The other apps work without one.

On its first start the server downloads the latest yt-dlp release for your platform into `.cache/`, and it refreshes that copy weekly. Set `YTDLP_PATH` to use your own copy. `.env.example` lists the other settings, including the call relay (`TURN_PORT`) and router port forwarding (`UPNP=true`). `npm run dev` restarts the server when its code changes.

The same code deploys to Vercel with the included `vercel.json`. There, JS Tube always uses YouTube's player, and calls on strict networks need an external TURN server (`TURN_URLS`), because Vercel can't run the built-in relay.

## Status

| Date | What happened |
|---|---|
| 8 September 2026 | First commit (version 4.0.0): the desktop and all four apps. JS Tube played videos through YouTube's embedded player, and calls had no relay. |
| 14 September 2026 | Version 4.1.0: the built-in video player (yt-dlp and hls.js), the built-in TURN relay and router port forwarding. |

On 5 December 2026 the live copy was up: the page loaded, chat rooms opened, and JS Tube search returned results. On that copy, JS Tube plays through YouTube's player and calls have no relay.

## Limits

- Only one window shows at a time: the Explorer-style window that lists the apps, or one app. Windows can be minimized, maximized and closed, but not dragged or overlapped, and there is no taskbar or Start menu.
- Rooms live in one server process's memory. They are lost when the server restarts, and if a host runs several copies of the server, people on different copies can't reach each other's rooms.
- Every person in a call connects to every other person, so calls are capped at eight people.
- JS Tube's search reads YouTube's public results page, so it needs no API key, and the built-in player depends on yt-dlp. A change on YouTube's side can break either one.
- There are no automated tests.

## How I built it

I decided what JS OS should be and do. Most of the code was written by Claude Code, Anthropic's coding agent, under my direction.

## Credits

- [hls.js](https://github.com/video-dev/hls.js) 1.7.3 plays the built-in player's streams. It's included in `public/js/vendor/` with its Apache 2.0 license.
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense) finds the video streams. The server downloads it, so it isn't part of this repository.
- [ws](https://github.com/websockets/ws) (MIT) runs the WebSockets. [turn-server](https://github.com/colocohen/turn-server) and [port-mapper](https://github.com/colocohen/port-mapper) (both Apache 2.0) run the call relay and the port forwarding.
- JS AI uses Google's Gemini API.
- The three sound effects in `public/sounds/` aren't my work. The startup sound's file metadata credits Microsoft Corporation (1998), the other two carry tags from 101soundboards.com, and the repository records no license for any of them.

## License

The repository has no LICENSE file. `package.json` lists the ISC license. The third-party pieces listed under Credits keep their own licenses.
