'use strict';

// The renderer for model output, loaded the way the page loads it. Its input is untrusted: a model repeats
// what it has read.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = (file) => fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'scripts', file), 'utf8');
const context = vm.createContext({ window: {}, document: { addEventListener() {} }, navigator: {} });
vm.runInContext(source('core.js'), context);
vm.runInContext(source('apps/ai.js') + '\nthis.render = (text) => Markdown.render(text);', context);
const { render } = context;
const link = (url, label) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;

test('the usual pieces', () => {
    const cases = {
        'plain': '<p>plain</p>',
        'one\ntwo\n\nthree': '<p>one<br>two</p><p>three</p>',
        '**bold** *em* __bold__ _em_ ~~gone~~ `code`': '<p><strong>bold</strong> <em>em</em> <strong>bold</strong> <em>em</em> <del>gone</del> <code class="ai-inline-code">code</code></p>',
        '# One\n## Two ##\n#### Four': '<h1>One</h1><h2>Two</h2><h3>Four</h3>',
        '- a\n- b\n  - c\n- d': '<ul><li>a</li><li>b<ul><li>c</li></ul></li><li>d</li></ul>',
        '3. three\n4. four': '<ol start="3"><li>three</li><li>four</li></ol>',
        '> quote\n> more': '<blockquote>quote<br>more</blockquote>',
        '| a | b |\n|---|:-:|\n| 1 | 2 |': '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
        '---': '<hr>',
        '[JS](https://js.org)': `<p>${link('https://js.org', 'JS')}</p>`,
        'snake_case_name and 2*3*4': '<p>snake_case_name and 2*3*4</p>',
    };
    for (const [markdown, html] of Object.entries(cases)) assert.equal(render(markdown), html, markdown);
    assert.match(render('```js\n  if (a < b) {}\n```'), /<span>js<\/span>.*<pre><code>if \(a &lt; b\) \{\}<\/code><\/pre>/s);
    assert.match(render('```\nstill open'), /<pre><code>still open<\/code><\/pre>/, 'an answer that is still arriving');
});

test('links survive what is in and around them', () => {
    const cases = {
        '[docs](https://example.com/a/__init__.py)': `<p>${link('https://example.com/a/__init__.py', 'docs')}</p>`,
        '[a](https://x.example) and foo_ bar_': `<p>${link('https://x.example', 'a')} and foo_ bar_</p>`,
        '[a](https://x.example/*b*) [c](https://y.example/~~d~~)': `<p>${link('https://x.example/*b*', 'a')} ${link('https://y.example/~~d~~', 'c')}</p>`,
        '[planet](https://en.wikipedia.org/wiki/Mercury_(planet))': `<p>${link('https://en.wikipedia.org/wiki/Mercury_(planet)', 'planet')}</p>`,
        '**[bold](https://x.example/?a=1&b=2)**': `<p><strong>${link('https://x.example/?a=1&amp;b=2', 'bold')}</strong></p>`,
        '[`code`](https://x.example)': `<p>${link('https://x.example', '<code class="ai-inline-code">code</code>')}</p>`,
    };
    for (const [markdown, html] of Object.entries(cases)) assert.equal(render(markdown), html, markdown);
});

test('nothing in the input becomes markup of its own', () => {
    const hostile = [
        '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '[x](data:text/html,<script>1</script>)', '[x](https://a.example/"onmouseover="alert(1))',
        '[x](https://e.example/```\ncode\n```)', '[x](https://a.example/`b`onclick=alert(1)//)', '`<b>`', '```<img src=x>\n<b>\n```', '[<img src=x>](https://a.example)',
        '| <b> |\n|---|\n| <i> |', '# <svg onload=alert(1)>', 'A \u00010\u0001 \u00000\u0000 B', '`a` \u00017\u0001', '> <iframe>',
    ];
    const allowed = /^<\/?(p|br|hr|h[1-3]|ul|ol|li|blockquote|table|thead|tbody|tr|th|td|strong|em|del|div|span|pre|code|button|a)( (class="[a-z-]+"|start="\d+"|type="button"|href="https?:\/\/[^"<>\s]*"|target="_blank"|rel="noopener noreferrer"))*>$/;
    for (const input of hostile) {
        const html = render(input);
        for (const tag of html.match(/<[^>]*>/g) || []) assert.match(tag, allowed, `${JSON.stringify(input)} → ${html}`);
        assert.doesNotMatch(html, /undefined|\u0000|\u0001/, input);
        const open = [];
        for (const [, close, name] of html.matchAll(/<(\/?)([a-z0-9]+)[^>]*>/g)) {
            if (['br', 'hr'].includes(name)) continue;
            if (close) assert.equal(open.pop(), name, `${JSON.stringify(input)} → ${html}`); else open.push(name);
        }
        assert.deepEqual(open, []);
    }
});

test('no input takes long, whatever it repeats', () => {
    const n = 20000;
    const inputs = {
        heading: '# a' + ' '.repeat(n) + 'b', 'heading marks': '# a' + '#'.repeat(n) + 'b', 'heading tabs': '#\t'.repeat(n), 'code line': '```\nx' + ' '.repeat(n) + 'x\n```',
        'code lines': '```\n' + '\n'.repeat(n) + 'x\n```', 'many code lines': '```\n' + 'a\n'.repeat(200000) + '```', table: '|a|b|\n|--' + ' '.repeat(n) + 'x', brackets: '['.repeat(n),
        links: '[a](https://x/'.repeat(n / 10), 'link brackets': '[a](https://x/' + '('.repeat(n), 'link pairs': '[a](https://x/' + '()'.repeat(n / 2) + ' ', separators: '- ' + ' '.repeat(n) + 'x\u2028y',
        stars: '*'.repeat(n), 'star words': '*a '.repeat(n / 3), underscores: '_a_'.repeat(n / 3), tildes: '~~a'.repeat(n / 3), ticks: '`'.repeat(n), rules: '- '.repeat(n) + 'x', quotes: '>'.repeat(n), digits: '1'.repeat(n) + '.',
    };
    for (const [what, input] of Object.entries(inputs)) {
        const began = process.hrtime.bigint();
        render(input);
        const ms = Number(process.hrtime.bigint() - began) / 1e6;
        assert.ok(ms < 3000, `${what}: ${Math.round(ms)} ms for ${input.length} characters`);   // tens on a fast machine; minutes when a pattern backtracks
    }
});
