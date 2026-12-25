'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, open } = require('./harness');

const { visit, link } = setup();

async function newConversation(page) {
    await open(page, 'ai');
    await page.click('#ai-new-btn');
    await page.waitForSelector('#ai-chat:not([hidden])');
}
async function ask(page, text) { await page.fill('#ai-input', text); await page.press('#ai-input', 'Enter'); }
const ready = (page) => page.waitForFunction(() => document.getElementById('ai-status-text').textContent === 'Ready' && !document.querySelector('.ai-message.streaming'));
const messages = (page) => page.$$eval('.ai-message', (list) => list.map((item) => item.querySelector('.ai-message-content').textContent));
const stored = (page) => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('jsos_ai_conversations') || '{}')).map((conv) => conv.messages.map(({ role, content, notice }) => ({ role, content, notice }))));
const answering = (page, words) => page.waitForFunction((least) => ((document.querySelector('.ai-message.streaming .ai-message-content') || {}).textContent || '').split(' ').length > least, words);

test('a conversation: asked, answered, kept, edited', async (t) => {
    const { page, problems } = await visit(t);
    await newConversation(page);
    assert.equal(await page.textContent('#ai-model'), '(gemini-3.6-flash)');
    await ask(page, 'hello <b>there</b>');
    await ready(page);
    assert.deepEqual(await messages(page), ['hello <b>there</b>', 'You asked: hello <b>there</b> (turn 1)']);
    assert.equal(await page.$eval('.ai-message-assistant strong', (el) => el.textContent), 'hello <b>there</b>');
    await ask(page, 'and again');
    await ready(page);
    assert.equal((await messages(page)).at(-1), 'You asked: and again (turn 3)', 'the whole conversation goes along');

    await page.reload();
    await page.click('#splash');
    await page.waitForSelector('#explorer-window:not([hidden])');
    await open(page, 'ai');
    assert.equal(await page.textContent('.ai-conv-item-name'), 'hello <b>there</b>');
    await page.click('.ai-conv-item-open');
    assert.equal((await messages(page)).length, 4);

    await page.locator('.ai-edit-btn').first().click();
    await page.click('.error-dialog-btn:not(.secondary)');
    assert.deepEqual(await messages(page), []);
    assert.equal(await page.inputValue('#ai-input'), 'hello <b>there</b>');
    await page.click('#ai-back-btn');
    await page.click('.ai-conv-item-open');
    assert.equal(await page.inputValue('#ai-input'), 'hello <b>there</b>', 'looking elsewhere first does not lose it');
    assert.deepEqual(problems, []);
});

test('an answer can be stopped, and what there was is kept', async (t) => {
    const { page } = await visit(t);
    await newConversation(page);
    await ask(page, 'something long');
    await answering(page, 20);
    await page.click('#ai-stop-btn');
    await ready(page);
    assert.equal(await page.textContent('.ai-message-notice'), 'Stopped');
    const [conversation] = await stored(page);
    assert.match(conversation[1].content, /^word0 word1 /);
    assert.equal(conversation[1].notice, 'Stopped');
    await ask(page, 'next');
    await ready(page);
    assert.equal((await messages(page)).at(-1), 'You asked: next (turn 3)');
});

test('a question that could not be answered goes back into the input', async (t) => {
    const { page } = await visit(t);
    await newConversation(page);
    await ask(page, 'please fail');
    assert.match(await (await page.waitForSelector('.error-dialog-text')).textContent(), /^Gemini /);
    await page.keyboard.press('Enter');
    assert.deepEqual(await messages(page), []);
    assert.equal(await page.inputValue('#ai-input'), 'please fail');
    assert.deepEqual(await stored(page), [[]]);
});

test('a question asked into a broken connection is sent again when it is back', async (t) => {
    const network = await link();
    const { page } = await visit(t, { url: network.url });
    await newConversation(page);
    network.cut();
    await ask(page, 'hello?');
    await page.waitForTimeout(200);
    assert.equal(await page.textContent('#ai-status-text'), 'Generating…');
    network.mend();
    await ready(page);
    assert.deepEqual(await messages(page), ['hello?', 'You asked: hello? (turn 1)']);
});

test('an answer that goes quiet is given up on, with what had arrived', async (t) => {
    const network = await link();
    const { page } = await visit(t, { url: network.url });
    await page.evaluate('JSAIClient.SILENCE_MS = 1000');   // the real value is 45 seconds
    await newConversation(page);
    await ask(page, 'something long');
    await answering(page, 10);
    network.stall();
    assert.equal(await (await page.waitForSelector('.error-dialog-text')).textContent(), 'The connection to JS AI went quiet. Check your connection and try again.');
    const [conversation] = await stored(page);
    assert.match(conversation[1].content, /^word0 word1 /);
    assert.match(conversation[1].notice, /^Stopped: /);
    network.mend();
});

test('two tabs with the same conversation do not undo each other', async (t) => {
    const { page: one, visitor } = await visit(t);
    await newConversation(one);
    await ask(one, 'from one');
    await ready(one);
    const two = await visitor.newPage();
    await two.goto(one.url());
    await two.click('#splash');
    await two.waitForSelector('#explorer-window:not([hidden])');
    await open(two, 'ai');
    await two.click('.ai-conv-item-open');
    await ask(two, 'from two');
    await ready(two);
    await one.waitForFunction(() => document.querySelectorAll('.ai-message').length === 4);
    await ask(one, 'from one again');
    await ready(one);
    const [conversation] = await stored(one);
    assert.deepEqual(conversation.filter(({ role }) => role === 'user').map(({ content }) => content), ['from one', 'from two', 'from one again']);
});

const store = (page, conversations) => page.evaluate((list) => localStorage.setItem('jsos_ai_conversations', JSON.stringify(Object.fromEntries(list.map((conv) => [conv.id, conv])))), conversations);
const talk = (id, turns, text) => ({ id, title: id, createdAt: 1, updatedAt: 1, messages: Array.from({ length: turns }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: text + ' ' + i, timestamp: 1 })) });
const openConversation = async (page, title) => { await page.locator('.ai-conv-item', { hasText: title }).locator('.ai-conv-item-open').click(); await page.waitForSelector('#ai-chat:not([hidden])'); };

test('of a very long conversation only what counts is sent, and it can go on for ever', async (t) => {
    const { page } = await visit(t);
    await store(page, [talk('long one', 300, 'x'.repeat(4000))]);
    await open(page, 'ai');
    await openConversation(page, 'long one');
    const request = page.waitForRequest('**/api/ai/chat');
    await ask(page, 'still there?');
    const { messages: sent } = (await request).postDataJSON();
    assert.ok(JSON.stringify(sent).length < 250_000, String(JSON.stringify(sent).length));
    assert.equal(sent.at(-1).content, 'still there?');
    await ready(page);
    assert.match((await messages(page)).at(-1), /^You asked: still there\?/);
});

test('what another tab does elsewhere does not disturb this one', async (t) => {
    const { page: one, visitor } = await visit(t);
    await store(one, [talk('first', 40, 'some words to fill a line or two of the window with'), talk('second', 2, 'short')]);
    await open(one, 'ai');
    await openConversation(one, 'first');
    await one.evaluate(() => { document.getElementById('ai-messages').scrollTop = 300; });
    const two = await visitor.newPage();
    await two.goto(one.url());
    await two.click('#splash');
    await two.waitForSelector('#explorer-window:not([hidden])');
    await open(two, 'ai');
    await openConversation(two, 'second');
    await ask(two, 'something');
    await ready(two);
    await one.waitForTimeout(200);
    assert.equal(await one.evaluate(() => document.getElementById('ai-messages').scrollTop), 300);

    await one.click('#ai-back-btn');
    await one.locator('.ai-conv-item', { hasText: 'first' }).click();
    await one.click('#ai-del-btn');
    await ask(two, 'and more');
    await ready(two);
    await one.click('.error-dialog-btn:not(.secondary)');
    await one.waitForFunction(() => document.querySelectorAll('.ai-conv-item').length === 1);
    assert.deepEqual(await one.$$eval('.ai-conv-item-name', (list) => list.map((el) => el.textContent)), ['second']);
});

test('an answer that comes in while another tab changes or deletes the conversation undoes neither', async (t) => {
    const { page: one, visitor } = await visit(t);
    await newConversation(one);
    await ask(one, 'hello');
    await ready(one);
    const two = await visitor.newPage();
    await two.goto(one.url());
    await two.click('#splash');
    await two.waitForSelector('#explorer-window:not([hidden])');
    await open(two, 'ai');
    await openConversation(two, 'hello');
    await ask(one, 'something long');
    await answering(one, 5);
    await two.waitForFunction(() => document.querySelectorAll('.ai-message').length === 3);
    await ask(two, 'from the other side');
    await ready(two);
    await one.click('#ai-stop-btn');
    await ready(one);
    const contents = (await stored(one))[0].map(({ content }) => content.slice(0, 20));
    assert.deepEqual(contents.filter((text) => !text.startsWith('word')), ['hello', 'You asked: **hello**', 'something long', 'from the other side', 'You asked: **from th']);
    assert.equal(contents.length, 6);
    assert.equal((await messages(one)).length, 6, 'and this tab shows all of it');

    await ask(one, 'something long again');
    await answering(one, 5);
    await two.evaluate(() => localStorage.setItem('jsos_ai_conversations', '{}'));
    await one.click('#ai-stop-btn');
    await one.waitForSelector('#ai-lobby:not([hidden])');
    assert.deepEqual(await stored(one), []);
});

test('a question that could not be sent is still there after a reload', async (t) => {
    const { page } = await visit(t);
    await newConversation(page);
    await ask(page, 'please fail, after I spent five minutes writing this');
    await page.waitForSelector('.error-dialog-text');
    await page.reload();
    await page.click('#splash');
    await page.waitForSelector('#explorer-window:not([hidden])');
    await open(page, 'ai');
    await openConversation(page, 'please fail');
    assert.equal(await page.inputValue('#ai-input'), 'please fail, after I spent five minutes writing this');
    await page.fill('#ai-input', '');
    await page.click('#ai-back-btn');
    assert.equal(await page.$('.ai-conv-item'), null, 'emptied, there is nothing to keep');
});

// Another tab of the same browser. What it does to the conversations is all this one hears of it.
async function otherTab(page, visitor) {
    const other = await visitor.newPage();
    await other.goto(page.url());
    return other;
}
const remove = (page, title) => page.evaluate((name) => {
    const all = JSON.parse(localStorage.getItem('jsos_ai_conversations'));
    for (const conv of Object.values(all)) if (conv.title === name) delete all[conv.id];
    localStorage.setItem('jsos_ai_conversations', JSON.stringify(all));
}, title);

test('a conversation deleted in another tab stays deleted, whatever is left unsent in this one', async (t) => {
    const { page, visitor } = await visit(t);
    await newConversation(page);
    await ask(page, 'hello');
    await ready(page);
    await ask(page, 'please fail');
    await page.click('.error-dialog-btn');
    assert.equal(await page.inputValue('#ai-input'), 'please fail');
    const other = await otherTab(page, visitor);
    await remove(other, 'hello');
    await page.waitForSelector('#ai-lobby:not([hidden])');
    assert.deepEqual(await stored(page), []);
});

test('stopping an answer before its first word undoes nothing either', async (t) => {
    const { page, visitor } = await visit(t);
    await newConversation(page);
    await ask(page, 'hello');
    await ready(page);
    await ask(page, 'ponder this');
    await page.waitForSelector('.ai-thinking');
    const other = await otherTab(page, visitor);
    await other.evaluate(() => {
        const all = JSON.parse(localStorage.getItem('jsos_ai_conversations'));
        const [conv] = Object.values(all);
        conv.messages.push({ role: 'user', content: 'from the other side', timestamp: Date.now() });
        conv.updatedAt = Date.now() + 1;
        localStorage.setItem('jsos_ai_conversations', JSON.stringify(all));
    });
    await page.click('#ai-stop-btn');
    await ask(page, 'and now?');
    await ready(page);
    assert.deepEqual((await stored(page))[0].filter(({ role }) => role === 'user').map(({ content }) => content), ['hello', 'ponder this', 'from the other side', 'and now?']);
});

test('what did not fit into the storage is stored once another tab has made room', async (t) => {
    const { page, visitor } = await visit(t);
    await store(page, [talk('old and large', 40, 'x'.repeat(120_000)), talk('current', 2, 'short')]);
    await open(page, 'ai');
    await openConversation(page, 'current');
    await page.evaluate(() => { let size = 1 << 20; while (size) try { localStorage.setItem('filler', (localStorage.getItem('filler') || '') + 'x'.repeat(size)); } catch { size >>= 1; } });
    await ask(page, 'does this still fit?');
    await ready(page);
    assert.match(await page.textContent('#copy-toast'), /^Storage is full/);
    assert.equal((await stored(page)).find((messages) => messages.length < 40).length, 2);
    const other = await otherTab(page, visitor);
    await other.evaluate(() => {   // which has a word to say in it as well
        const all = JSON.parse(localStorage.getItem('jsos_ai_conversations'));
        for (const conv of Object.values(all)) if (conv.title === 'old and large') delete all[conv.id];
        all.current.messages.push({ role: 'user', content: 'from the other side', timestamp: Date.now() });
        all.current.updatedAt = Date.now() + 1;
        localStorage.setItem('jsos_ai_conversations', JSON.stringify(all));
    });
    await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('jsos_ai_conversations')))[0].messages.length === 5);
    const all = ['short 0', 'short 1', 'from the other side', 'does this still fit?', 'You asked: **does this still fit?** (turn 3)'];
    assert.deepEqual((await stored(page))[0].map(({ content }) => content), all);
    assert.deepEqual((await messages(page)).map((text) => text.replaceAll('*', '')), all.map((text) => text.replaceAll('*', '')), 'and all of it is on the screen');
});
