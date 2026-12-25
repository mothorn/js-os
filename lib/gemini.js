'use strict';

// ─── Google Gemini: streaming chat proxy ───
// The browser never sees the API key. Answers are relayed as Server-Sent Events:
//   data: {"content": "..."}   a chunk of the answer
//   data: {"notice": "..."}    the model stopped early (safety filter, length, ...)
//   data: {"error": "..."}     the request failed
//   data: [DONE]

const { setTimeout: sleep } = require('timers/promises');
const config = require('./config');
const { log } = require('./log');
const { HttpError, getClientIp } = require('./http');
const { Places, EVERYONE } = require('./limits');

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

const pkg = require('../package.json');

// What the model may say about JS OS. Everything here is true of this build, and the model is told not
// to go beyond it, so it cannot describe features, history or versions that never existed.
function systemInstruction() {
    const today = new Date().toISOString().slice(0, 10);
    return [
        `You are JS AI, the assistant built into JS OS. Today's date is ${today}.`,
        'Facts about JS OS you may rely on. Do not invent history, authors, versions or features beyond these:',
        `- JS OS is a web app styled like a retro Windows 2000 desktop, currently version ${pkg.version}. It runs in the browser, ` +
            'is served by a small Node.js server, installs as a progressive web app, and works on phones.',
        '- Its apps are JS Chat (chat rooms joined with a 6-character code, with image sharing), ' +
            `JS AI (you, powered by Google's ${config.gemini.model} model), JS Tube (search and watch YouTube videos), ` +
            'and JS Call (voice calls between browsers, joined with a room code).',
        '- There are no user accounts. Chat rooms are not kept after everyone leaves; JS AI conversations are stored only in the browser.',
        '- JS OS is current and actively maintained, not an old or discontinued project.',
        '- If asked about JS OS beyond these facts, say you do not know rather than guessing.',
        'Be helpful, accurate and concise. Answer in Markdown: use headings, bullet or numbered lists, **bold**, *italics*, ' +
            '`inline code`, links, simple tables, and fenced code blocks tagged with the language whenever you show code.',
    ].join('\n');
}

// Why an answer ended, for every reason other than a normal STOP. Gemini adds reasons over time;
// one that is not listed here is reported as OTHER rather than passed off as a complete answer.
const STOP_REASONS = {
    SAFETY: 'The answer was stopped by Gemini safety filters.',
    RECITATION: 'The answer was stopped because it repeated copyrighted material.',
    PROHIBITED_CONTENT: 'The answer was blocked as prohibited content.',
    BLOCKLIST: 'The answer was blocked by a content blocklist.',
    SPII: 'The answer was blocked because it contained sensitive personal information.',
    LANGUAGE: 'The answer was stopped because Gemini does not support this language.',
    MALFORMED_FUNCTION_CALL: 'The model produced an invalid tool call.',
    MAX_TOKENS: 'The answer reached the maximum length.',
    OTHER: 'The answer was stopped by Gemini.',
};

// Failures Gemini reports before an answer starts are worth another try: overload and rate limits usually
// clear within seconds, and nothing has reached the reader yet, so a retry cannot repeat any text.
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

// A failure whose message is fit to show.
class UpstreamError extends Error {}

// The most recent upstream failure, so /api/ai/status can report a key or model problem.
/** @type {{ at: number, reason: string } | null} */
let lastFailure = null;
const places = new Places(config.gemini.maxInFlight, config.gemini.maxPerVisitor);

function status() {
    const model = config.gemini.model;
    if (!config.gemini.apiKey) return { status: 'missing-key', model };
    if (lastFailure && Date.now() - lastFailure.at < 60000) return { status: 'error', model, reason: lastFailure.reason };
    return { status: 'ok', model };
}

// Validates the client's [{role, content}] list and converts it to Gemini "contents".
function toContents(messages) {
    if (!Array.isArray(messages) || !messages.length) throw new HttpError(400, 'messages array required');
    const { maxMessages, maxMessageChars, maxTotalChars } = config.gemini;

    // From the newest back, so that what no longer fits is the oldest.
    const contents = [];
    let budget = maxTotalChars;
    for (const m of messages.slice(-maxMessages).reverse()) {
        if (!m || typeof m !== 'object' || typeof m.content !== 'string') continue;
        const role = m.role === 'assistant' ? 'model' : m.role === 'user' ? 'user' : null;
        if (!role) continue;
        const text = m.content.trim().slice(0, maxMessageChars);
        if (!text) continue;
        budget -= text.length + 2;
        if (budget < 0) break;
        const next = contents[0];
        if (next && next.role === role) next.parts[0].text = text + '\n\n' + next.parts[0].text;   // Gemini requires alternating roles
        else contents.unshift({ role, parts: [{ text }] });
    }
    while (contents.length && contents[0].role !== 'user') contents.shift();

    if (!contents.length || contents[contents.length - 1].role !== 'user') {
        throw new HttpError(400, 'The last message must come from the user');
    }
    return contents;
}

// Google's error body: { error: { code, message, status, details: [{ reason }, { retryDelay: "17s" }, ...] } }
function parseUpstreamError(bodyText) {
    try {
        const error = JSON.parse(bodyText)?.error;
        if (error && typeof error === 'object') return error;
    } catch { /* not JSON */ }
    return {};
}

const detailsOf = (error) => (Array.isArray(error.details) ? error.details : []);

// What the person asking is told. `keyProblem` marks failures only the server's owner can fix,
// which /api/ai/status then reports for a minute, or until a question succeeds.
function describeUpstreamError(status, error, waitMs) {
    const detail = typeof error.message === 'string' ? error.message.slice(0, 200) : '';
    const wait = waitMs > 1500 ? `in about ${Math.ceil(waitMs / 1000)} seconds` : 'in a moment';
    const invalidKey = detailsOf(error).some(d => d && d.reason === 'API_KEY_INVALID');   // Google answers 400 for this
    if (invalidKey || status === 401 || status === 403) {
        return { keyProblem: true, message: 'The Gemini API key was rejected. Check GEMINI_API_KEY on the server.' };
    }
    switch (status) {
        case 400: return { message: detail ? 'Gemini rejected the request: ' + detail : 'Gemini rejected the request.' };
        case 402: return { keyProblem: true, message: 'The Gemini account behind this server is out of credit.' };
        case 404: return { keyProblem: true, message: `The model "${config.gemini.model}" is not available for this API key. Set GEMINI_MODEL to a current model.` };
        case 429: return { message: `Gemini is rate limiting requests right now. Try again ${wait}.` };
        case 503: return { message: `Gemini is temporarily overloaded. Try again ${wait}.` };
        default: return { message: `Gemini error ${status}${detail ? ': ' + detail : ''}` };
    }
}

// How long Gemini asks us to wait, in ms: a Retry-After header, or the RetryInfo detail of its error body ("17s").
function requestedDelayMs(response, error) {
    const header = response.headers.get('retry-after');
    if (header) {
        const seconds = Number(header);
        const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
        if (ms >= 0) return ms;
    }
    for (const detail of detailsOf(error)) {
        const match = /^(\d+(?:\.\d+)?)s$/.exec((detail && detail.retryDelay) || '');
        if (match) return Number(match[1]) * 1000;
    }
    return null;
}

// Exponential backoff with jitter, so a burst of failed questions does not come back as a burst.
function backoffMs(attempt) {
    return 1000 * 2 ** attempt * (0.5 + Math.random() / 2);
}

// Opens the answer stream, retrying what is worth retrying. Resolves to a response whose body is the stream.
async function openStream(contents, signal) {
    const url = API_BASE + encodeURIComponent(config.gemini.model) + ':streamGenerateContent?alt=sse';
    const generationConfig = {};
    if (config.gemini.maxOutputTokens) generationConfig.maxOutputTokens = config.gemini.maxOutputTokens;
    // Current models think before answering, at a level that favours depth over speed unless told otherwise.
    if (config.gemini.thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel: config.gemini.thinkingLevel };
    const body = JSON.stringify({ systemInstruction: { parts: [{ text: systemInstruction() }] }, contents, generationConfig });
    for (let attempt = 0; ; attempt++) {
        const lastTry = attempt >= config.gemini.maxRetries;
        let response;
        try {
            response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.gemini.apiKey }, body, signal });
        } catch (err) {
            if (signal.aborted || lastTry) throw err;
            log.warn('AI', `Could not reach Gemini (${err.cause?.code || err.message}); retrying`);
            await sleep(backoffMs(attempt), undefined, { signal });
            continue;
        }
        if (response.ok) return response;

        const error = parseUpstreamError(await response.text().catch(() => ''));
        const asked = requestedDelayMs(response, error);
        const wait = asked ?? backoffMs(attempt);
        const retrying = RETRYABLE.has(response.status) && !lastTry && wait <= config.gemini.maxRetryDelayMs;
        // Google's own words go to the log, where the owner can tell a leaked key from a billing problem
        // or a per-minute limit from a daily one. The person asking gets the plain version.
        log.warn('AI', `Gemini answered HTTP ${response.status} ${error.status || ''}: ${String(error.message || 'no message').slice(0, 300)}` +
            (retrying ? ` (retrying in ${Math.round(wait)} ms)` : ''));
        if (!retrying) {
            const { message, keyProblem } = describeUpstreamError(response.status, error, asked);
            if (keyProblem) lastFailure = { at: Date.now(), reason: message };
            throw new UpstreamError(message);
        }
        await sleep(wait, undefined, { signal });
    }
}

async function streamChat(messages, req, res, limiter) {
    if (!config.gemini.apiKey) throw new HttpError(503, 'The Gemini API key is not configured on the server');
    const contents = toContents(messages);   // throws HttpError(400) before any headers are sent
    const visitor = getClientIp(req);
    const release = places.take(visitor);
    if (!release) throw new HttpError(503, 'JS AI is busy right now. Try again in a moment.', { 'Retry-After': '5' });
    // The day's questions: first the share of this address, so that one visitor cannot use them all up.
    const day = [[visitor, 'aiDay'], [EVERYONE, 'aiAll']];
    for (const [who, budget] of day) {
        if (limiter.available(who, budget)) continue;
        release();
        if (budget === 'aiAll') log.sparing('ai-day', 'warn', 'AI', `The day's ${config.limits.rate.aiAll.max} questions are used up (GEMINI_MAX_PER_DAY)`);
        throw new HttpError(429, 'JS AI has answered all the questions its owner allows for today. Try again later.', { 'Retry-After': String(limiter.retryAfterSec(who, budget)) });
    }
    for (const [who, budget] of day) limiter.consume(who, budget);

    const controller = new AbortController();
    const abortOnClose = () => controller.abort();
    res.on('close', abortOnClose);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.gemini.timeoutMs)]);

    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    const emit = (payload) => { if (!res.destroyed) res.write('data: ' + JSON.stringify(payload) + '\n\n'); };
    // SSE comments keep proxies from closing a slow-to-start answer.
    const keepAlive = setInterval(() => { if (!res.destroyed) res.write(': ping\n\n'); }, 15000);

    log.debug('AI', `Chat: ${contents.length} turns, model=${config.gemini.model}`);
    let accepted = false;     // Gemini took the question, so from here on it costs something
    let chars = 0;
    let finished = false;     // Gemini said why the answer ended; without that it was cut off
    let stopNotice = '';
    let stray = '';           // lines outside the event format: how an error arrives once the stream has started

    // One line of Gemini's stream.
    const handleLine = (rawLine) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line.startsWith('data:')) {
            if (line.trim() && stray.length < 16384) stray += line + '\n';
            return;
        }
        const payload = line.slice(5).trim();
        let event;
        try { event = JSON.parse(payload); } catch { return; }

        if (event.error) throw new UpstreamError(event.error.message || 'Gemini returned an error');
        const blockReason = event.promptFeedback?.blockReason;
        if (blockReason) throw new UpstreamError(`The request was blocked by Gemini (${blockReason === 'SAFETY' ? 'safety filters' : blockReason}).`);

        const candidate = event.candidates?.[0];
        if (!candidate) return;
        const text = (candidate.content?.parts || [])
            .filter(part => typeof part.text === 'string' && !part.thought)
            .map(part => part.text)
            .join('');
        if (text) { chars += text.length; emit({ content: text }); }
        const reason = candidate.finishReason;
        if (reason) {
            finished = true;
            if (reason !== 'STOP') stopNotice = STOP_REASONS[reason] || STOP_REASONS.OTHER;
        }
    };

    try {
        const upstream = await openStream(contents, signal);
        accepted = true;

        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of upstream.body) {
            if (res.destroyed) break;
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) handleLine(line);
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer);   // a final event without a trailing newline

        if (!finished) {
            const error = parseUpstreamError(stray);
            log.warn('AI', `Gemini ended an answer without a finish reason: ${error.status || error.code || ''} ${String(error.message || 'no error given').slice(0, 300)}`);
            if (error.message || !chars) throw new UpstreamError('Gemini ended the answer early. Try again.');
            stopNotice = 'This answer may be incomplete.';
        }
        if (stopNotice) emit({ notice: stopNotice });
        lastFailure = null;
        log.debug('AI', `Chat response completed (${chars} chars)`);
    } catch (err) {
        if (!accepted && !signal.aborted) for (const [who, budget] of day) limiter.giveBack(who, budget);
        if (res.destroyed) {
            log.debug('AI', 'Client disconnected mid-answer');
        } else if (signal.aborted && signal.reason && signal.reason.name === 'TimeoutError') {
            emit({ error: 'Gemini took too long to answer. Try again.' });
            log.warn('AI', 'Chat timed out');
        } else if (err instanceof UpstreamError) {
            emit({ error: err.message });
        } else {
            // A network failure carries a low-level message ("fetch failed", "terminated") that means nothing to a reader.
            emit({ error: chars ? 'The connection to Gemini was lost mid-answer. Try again.' : 'Could not reach Gemini. Try again in a moment.' });
            log.warn('AI', 'Chat failed: ' + (err.cause?.code || err.message));
        }
    } finally {
        release();
        clearInterval(keepAlive);
        res.off('close', abortOnClose);
        if (!res.destroyed) { res.write('data: [DONE]\n\n'); res.end(); }
    }
}

module.exports = { status, streamChat, toContents };
