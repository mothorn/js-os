# JS OS

JS OS is a desktop in the browser, styled after Windows 2000, with its own apps for chatting, talking to an AI, watching videos and making voice calls. It runs on Node.js, on your own computer or on Vercel. Try it at [node-js-os.vercel.app](https://node-js-os.vercel.app).

## The apps

- JS Chat: chat rooms you join with a code, with images. If your connection drops, you get your name back when you rejoin.
- JS AI: a chat with Google's Gemini that streams its answers. The API key stays on the server, and the model is told only what's true about JS OS, so it doesn't make up features.
- JSTube: YouTube search with a built-in player, which falls back to YouTube's own player when it has to.
- JS Call: group voice calls, browser to browser.

It also installs like an app on a phone or computer.

## The hard parts

- Voice calls. The audio goes straight between browsers, which works on most home networks but not behind strict school or office firewalls. For those, the server can run its own relay and ask the router to open the ports it needs.
- Video. YouTube's usual streams stop after about a minute outside its own player, so JSTube uses a different kind of stream that YouTube offers for some videos and passes it through the server.
- Running it in public. Requests are limited per address, the page only loads code from its own site, and wrong room codes are counted so nobody can guess their way into a room.

## Running it

You need Node.js 20.12 or newer.

```bash
npm install
cp .env.example .env
npm start
```

Then open http://localhost:8080. JS AI needs a Gemini API key in `.env`; everything else works without one.

## How I built it

I decided what JS OS should be and do. Most of the code was written by Claude, Anthropic's AI model, under my direction.

## Credits

Video playback uses [hls.js](https://github.com/video-dev/hls.js) (Apache 2.0) and [yt-dlp](https://github.com/yt-dlp/yt-dlp). JS AI uses Google's Gemini API.
