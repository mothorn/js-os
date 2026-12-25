# JS OS

A Windows 2000 style desktop that runs in your browser. It has four apps: group chat, an AI, YouTube and voice calls.

**Try it: [node-js-os.vercel.app](https://node-js-os.vercel.app)**

![The JS OS desktop with its four apps](docs/screenshots/desktop.png)

It's plain JavaScript. No framework, no build step, no database, no accounts. One small Node.js server runs the whole thing.

## The apps

<table>
  <tr valign="top">
    <td width="50%">
      <img src="docs/screenshots/chat.png" alt="Three people in a chat room, one of them sent a picture"><br>
      <b>JS Chat</b><br>
      Make a room, send your friends the code and talk. Pictures work too.
    </td>
    <td width="50%">
      <img src="docs/screenshots/ai.png" alt="A question about CSS and the answer with a code block"><br>
      <b>JS AI</b><br>
      Ask Google's Gemini anything. Your chats are saved in your browser.
    </td>
  </tr>
  <tr valign="top">
    <td>
      <img src="docs/screenshots/tube.png" alt="A list of YouTube search results"><br>
      <b>JS Tube</b><br>
      Search YouTube and watch videos without leaving JS OS.
    </td>
    <td>
      <img src="docs/screenshots/call.png" alt="Three people in a call, one of them is speaking"><br>
      <b>JS Call</b><br>
      Voice calls for up to 8 people. Send them the code and they're in.
    </td>
  </tr>
</table>

It works on your phone too. If you see **Install app** at the bottom, tap it and you can open JS OS like any other app.

<p>
  <img src="docs/screenshots/phone-desktop.png" width="24%" alt="The desktop on a phone">
  <img src="docs/screenshots/phone-chat.png" width="24%" alt="JS Chat on a phone">
  <img src="docs/screenshots/phone-ai.png" width="24%" alt="JS AI on a phone">
  <img src="docs/screenshots/phone-call.png" width="24%" alt="JS Call on a phone">
</p>

## Run it

You need [Git](https://git-scm.com) and [Node.js](https://nodejs.org). Get Node.js 24 or 26. The oldest one that works is 22.13.

```bash
git clone https://github.com/mothorn/js-os.git
cd js-os
cp .env.example .env
npm ci
npm start
```

Then open http://localhost:8080. Press Ctrl+C in the terminal to stop it.

On Windows, use the Command Prompt and type `copy` instead of `cp`.

**JS AI needs a key.** Get one from [Google AI Studio](https://aistudio.google.com), open `.env`, put it in place of `YOUR-KEY-HERE` and start the server again. The other three apps work without it.

**JS Tube uses yt-dlp**, a program that finds the video files on YouTube. The server downloads it by itself (about 40 MB). Until that's done, videos play in YouTube's own player.

**To open it on your phone**, use the same Wi-Fi and go to your computer's IP address, like `http://192.168.1.20:8080`. Calls don't work that way, because browsers only allow the microphone on HTTPS or localhost.

To update, run `git pull` and `npm ci`, then start it again.

## Settings

They're all in `.env`, and [`.env.example`](.env.example) explains each one. Most have a `#` in front, which means they're off. Take the `#` away to use one and start the server again. These are the ones you might want:

| Setting | What it does |
|:---|:---|
| `GEMINI_API_KEY` | Turns on JS AI. The key stays on the server. |
| `GEMINI_MAX_PER_DAY` | Roughly how many questions JS AI answers in a day. It's 1000 if you don't set it. One person gets a quarter of that at most. |
| `PORT` | The number after `localhost:` in the address. It's 8080 if you don't set it. |
| `HOST=127.0.0.1` | Only your own computer can open JS OS. |
| `TUBE_PLAYER=embed` | Always use YouTube's player and never download yt-dlp. |

If a setting is wrong, the server tells you which one when it starts.

## Put it online

### Vercel

Mine runs on Vercel.

1. Fork this repo and [import it](https://vercel.com/new).
2. Add `GEMINI_API_KEY` under Environment Variables.
3. Deploy.

On Vercel, videos always play in YouTube's player, because YouTube blocks Vercel's servers. And if a firewall blocks a call, like at school, you need a relay. That's a server that passes the sound on. It can't run on Vercel, so you need one that runs somewhere else. `.env.example` shows how to set it (`TURN_URLS`).

### Your own server

Get the code and make `.env` like in [Run it](#run-it). Then install only what the server needs and start it:

```bash
npm ci --omit=dev
npm start
```

It stops when you close the terminal. Something like [pm2](https://github.com/Unitech/pm2) keeps it running.

Calls need HTTPS. JS OS can't do that on its own, so put a web server like [Caddy](https://caddyserver.com) in front of it and add this to `.env`:

```
TRUST_PROXY=true
ALLOWED_HOSTS=your-domain.com
HOST=127.0.0.1
```

The last line makes sure people can only get in through Caddy. `your-domain.com/health` shows if JS AI, the video player and the relay are on.

If firewalls block your calls, add this too:

```
TURN_PORT=3478
UPNP=true
```

The first line starts a relay for the calls. It needs Node.js 24 or newer. The second one is for a server at home. It asks your router to open the relay's ports. If your router can't do that, or you rent a server, open the ports listed in `.env.example` yourself. The ones for Caddy, 80 and 443, you have to open yourself either way.

## Change the code

```bash
npm run dev
```

Use this instead of `npm start`. It restarts the server when you change its code. If you change something in `public/`, reload the page twice. The first time you still see the old copy.

| Command | What it does |
|:---|:---|
| `npm test` | Tests the server. Takes a few seconds. |
| `npm run test:e2e` | Tests everything in a real browser. Takes about two minutes. Before the first time, run `npx playwright install chromium`. |
| `npm run check` | Looks for mistakes in the code, then runs `npm test`. |

GitHub runs all of this on every push. `npm test` runs on Linux and Windows there.

```
server.js              starts everything
lib/                   the server, one file per job
public/                the page
  index.html           all the windows
  css/style.css        the look
  scripts/core.js      window manager, sounds, notifications
  scripts/clients.js   talks to the server
  scripts/apps/        one file per app
  scripts/desktop.js   puts it all together
  sw.js                makes it start fast, even offline
test/                  the tests
docs/screenshots/      the pictures on this page
```

To add an app:

1. Make a class in `public/scripts/apps/` that extends `BaseApp`.
2. Add its icon, window and script to `index.html`, and give the window a width in `style.css`.
3. Register it in `desktop.js`.
4. Add the new file to the lists in `public/sw.js` and `eslint.config.js`, or `npm run check` fails.

## How I made it

I decided what JS OS should be and how it should work. Claude Code, Anthropic's coding agent, wrote most of the code. These were the hard parts:

**Videos.** YouTube's video links only work for whoever asked for them. So the server finds the video with yt-dlp, downloads it piece by piece and passes it on to your browser. That doesn't work for every video. The rest use YouTube's player.

**Calls.** Your voice goes straight to the other browsers, not through the server. Strict firewalls block that. That's why JS OS has its own relay, which you can turn on. It only connects people who are in a call, so nobody can use it to get into your network.

**Bad internet.** Connections drop, and Vercel cuts every one of them after five minutes. The server keeps your place for 15 seconds, and your browser takes it back before anyone notices. Messages you write in the meantime go out as soon as you're back.

## If something doesn't work

| Problem | Fix |
|:---|:---|
| `port 8080 is already in use` | Set another `PORT` in `.env`. |
| JS AI says the key was rejected | Make a new key in Google AI Studio and put it in `.env`. |
| JS AI has answered all its questions for today | Raise `GEMINI_MAX_PER_DAY`. |
| Videos always play in YouTube's player | Normal on Vercel. Anywhere else, look for `WARN` in what the server prints in the terminal. Some videos only work in YouTube's player. |
| JS Call can't use the microphone | Open JS OS on HTTPS or localhost. |
| A call stays on "Connecting…" or "Reconnecting…" | A firewall is blocking it. You need a relay: `TURN_PORT` on your own server, `TURN_URLS` on Vercel. |
| Everyone gets told to slow down | Behind something like Caddy, the server thinks they're all one person. Set `TRUST_PROXY=true`. |
| `This server does not go by that name` | Add the name to `ALLOWED_HOSTS`, without `https://`. |

## Good to know

- A room is gone three minutes after the last person leaves, or when the server restarts. Until then it keeps its last 100 messages.
- Anyone who has the code can join a room and read those messages. So can whoever runs the server, because chat isn't end-to-end encrypted.
- Vercel can run more than one copy of the server. People on different copies can't see each other's rooms.
- You see one window at a time. You can minimize, maximize and close windows, but not drag them.
- YouTube can break JS Tube whenever it changes something.
- What people ask JS AI goes to Google. With a free key, Google can use it and people there can read it. If you let people in Europe use your copy (EEA, Switzerland, UK), you need a paid key ([terms](https://ai.google.dev/gemini-api/terms)). Set a [spend cap](https://ai.google.dev/gemini-api/docs/billing) then.

## Credits

- [hls.js](https://github.com/video-dev/hls.js) plays the videos and [yt-dlp](https://github.com/yt-dlp/yt-dlp) finds them.
- [ws](https://github.com/websockets/ws) does the WebSockets, [turn-server](https://github.com/colocohen/turn-server) the call relay and [port-mapper](https://github.com/colocohen/port-mapper) the router ports.
- The sounds aren't mine. The startup sound is from Microsoft (1998), the other two are from 101soundboards.com.
- The films in the JS Tube picture are by [Blender Studio](https://studio.blender.org).

The code is under the ISC license. The things above have their own.
