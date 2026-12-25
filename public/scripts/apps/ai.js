// ─── JS AI: Gemini chat with streaming answers, conversation history and message editing ───

'use strict';

// A small Markdown renderer for model output. Everything is escaped before any tag is added. Finished
// pieces (code, link tags) are set aside behind \u0000n\u0000 and \u0001n\u0001 marks until the end, so no later rule
// can reach into them. The patterns avoid adjacent repeats that match the same characters: with those, a
// few thousand spaces in one line are enough to freeze the page.
const Markdown = {
    render(source) {
        const text = String(source || '').replace(/[\u0000\u0001]/g, '').replace(/\r\n?|[\u2028\u2029]/g, '\n');
        const codeBlocks = [];
        const body = text.replace(/```([^\n`]*)\n([\s\S]*?)(?:```|$)/g, (_, info, code) => {
            const lang = info.trim().split(/\s+/)[0] || '';
            // A fence indented under a list item keeps that indentation in the source; strip it.
            const codeLines = code.replace(/\n$/, '').split('\n');
            const indents = codeLines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length);
            const pad = indents.reduce((least, indent) => Math.min(least, indent), indents.length ? Infinity : 0);
            const dedented = codeLines.map((l) => l.slice(pad)).join('\n').trimEnd();
            const index = codeBlocks.push(
                '<div class="ai-code-block"><div class="ai-code-lang"><span>' + (escapeHtml(lang) || 'code') +
                '</span><button type="button" class="ai-code-copy">Copy</button></div><pre><code>' +
                escapeHtml(dedented) + '</code></pre></div>'
            ) - 1;
            return '\u0000' + index + '\u0000';
        });

        const out = [];
        const lines = body.split('\n');
        let paragraph = [];
        let quote = [];
        let table = [];
        const lists = [];          // open lists: { type, indent }
        let pendingBlank = false;

        const flushParagraph = () => {
            if (!paragraph.length) return;
            out.push('<p>' + Markdown.inline(paragraph.join('\n')).replace(/\n/g, '<br>') + '</p>');
            paragraph = [];
        };
        const flushQuote = () => {
            if (!quote.length) return;
            out.push('<blockquote>' + Markdown.inline(quote.join('\n')).replace(/\n/g, '<br>') + '</blockquote>');
            quote = [];
        };
        const flushTable = () => {
            if (!table.length) return;
            const rows = table;
            table = [];
            if (rows.length >= 2 && /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(rows[1].trim())) {
                const cells = (row) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => Markdown.inline(c.trim()));
                let html = '<table><thead><tr>' + cells(rows[0]).map((c) => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>';
                for (const row of rows.slice(2)) html += '<tr>' + cells(row).map((c) => '<td>' + c + '</td>').join('') + '</tr>';
                out.push(html + '</tbody></table>');
            } else {
                paragraph.push(...rows);
                flushParagraph();
            }
        };
        const closeLists = (toIndent) => {
            while (lists.length && lists[lists.length - 1].indent > toIndent) out.push('</li></' + lists.pop().type + '>');
        };
        const flushAll = () => { flushParagraph(); flushQuote(); flushTable(); closeLists(-1); };

        for (const line of lines) {
            const codeMatch = line.match(/^\s*\u0000(\d+)\u0000\s*$/);
            if (codeMatch) { flushAll(); out.push(codeBlocks[Number(codeMatch[1])]); pendingBlank = false; continue; }

            if (!line.trim()) { flushParagraph(); flushQuote(); flushTable(); pendingBlank = true; continue; }

            if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushAll(); out.push('<hr>'); pendingBlank = false; continue; }

            const listMatch = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
            if (listMatch) {
                flushParagraph(); flushQuote(); flushTable();
                const indent = listMatch[1].length;
                const type = /\d/.test(listMatch[2]) ? 'ol' : 'ul';
                // A numbered list interrupted by a code block or paragraph continues from its own number.
                const number = type === 'ol' ? parseInt(listMatch[2], 10) : 0;
                const openTag = '<' + type + (number > 1 ? ' start="' + number + '"' : '') + '><li>';
                closeLists(indent);
                const top = lists[lists.length - 1];
                if (top && Math.abs(top.indent - indent) <= 1) {
                    if (top.type !== type) { out.push('</li></' + lists.pop().type + '>'); lists.push({ type, indent }); out.push(openTag); }
                    else out.push('</li><li>');
                } else {
                    lists.push({ type, indent });
                    out.push(openTag);
                }
                out.push(Markdown.inline(listMatch[3]));
                pendingBlank = false;
                continue;
            }

            // Text indented under an open list item continues that item.
            const top = lists[lists.length - 1];
            if (top && !pendingBlank && /^\s{2,}\S/.test(line)) { out.push('<br>' + Markdown.inline(line.trim())); continue; }
            closeLists(-1);
            pendingBlank = false;

            const heading = line.match(/^\s*(#{1,6})\s+(\S.*)$/);
            if (heading) {
                flushParagraph(); flushQuote(); flushTable();
                const level = Math.min(heading[1].length, 3);
                let title = heading[2].trimEnd();
                let end = title.length;
                while (end > 1 && title[end - 1] === '#') end -= 1;   // "## Title ##"
                title = title.slice(0, end).trimEnd();
                out.push('<h' + level + '>' + Markdown.inline(title) + '</h' + level + '>');
                continue;
            }

            if (/^\s*>/.test(line)) { flushParagraph(); flushTable(); quote.push(line.replace(/^\s*>\s?/, '')); continue; }
            flushQuote();

            if (/^\s*\|/.test(line)) { flushParagraph(); table.push(line); continue; }
            flushTable();

            paragraph.push(line);
        }
        flushAll();
        return out.join('').replace(/\u0000(\d+)\u0000/g, (_, index) => codeBlocks[Number(index)] || '');
    },

    inline(text) {
        let s = escapeHtml(text);
        const pieces = [];
        const setAside = (html) => '\u0001' + (pieces.push(html) - 1) + '\u0001';
        s = s.replace(/`([^`\n]+)`/g, (_, code) => setAside('<code class="ai-inline-code">' + code + '</code>'));
        // An address may hold one level of brackets, as in .../Mercury_(planet)
        s = s.replace(/\[([^\]\n\u0000]{1,500})\]\((https?:\/\/(?:[^\s()\u0000\u0001]|\([^\s()\u0000\u0001]*\))+)\)/g,
            (_, label, url) => setAside('<a href="' + url + '" target="_blank" rel="noopener noreferrer">') + label + '</a>');
        s = s.replace(/\*\*(\S(?:[^*\n]*?\S)?)\*\*/g, '<strong>$1</strong>');
        s = s.replace(/__(\S(?:[^_\n]*?\S)?)__/g, '<strong>$1</strong>');
        s = s.replace(/(^|[^*\w])\*(\S(?:[^*\n]*?\S)?)\*(?!\w)/g, '$1<em>$2</em>');
        s = s.replace(/(^|[^_\w])_(\S(?:[^_\n]*?\S)?)_(?!\w)/g, '$1<em>$2</em>');
        s = s.replace(/~~(\S(?:[^~\n]*?\S)?)~~/g, '<del>$1</del>');
        return s.replace(/\u0001(\d+)\u0001/g, (_, index) => pieces[Number(index)]);
    },
};

class JSAIApp extends BaseApp {
    constructor(desktop) {
        super(desktop, 'ai-window', 'ai-icon');
        this.client = new JSAIClient();
        this.conversation = null;
        this._selectedId = null;
        this._streamingEl = null;
        this._fullText = '';
        this._notice = null;
        this._renderFrame = 0;
        this._renderTimer = null;
        this._restUntil = 0;     // no rendering of the streamed answer before this
        this._unsaved = [];      // messages of the open conversation for which the storage had no room
        this.els = {
            lobby: $('ai-lobby'), chat: $('ai-chat'), messages: $('ai-messages'), input: $('ai-input'), form: $('ai-form'),
            sendBtn: $('ai-send-btn'), stopBtn: $('ai-stop-btn'), backBtn: $('ai-back-btn'), convTitle: $('ai-conv-title'),
            convList: $('ai-conv-list'), newBtn: $('ai-new-btn'), delBtn: $('ai-del-btn'),
            statusText: $('ai-status-text'), model: $('ai-model'), announcer: $('ai-announcer'),
        };
        this._end = new EndOfLog(this.els.messages);
        this._bindClient();
        this._bindUI();
    }

    onLaunch() {
        this._showLobby();
        this._checkStatus();
    }

    onRestore() {
        if (this.conversation) this.els.input.focus({ preventScroll: true });
    }

    onClose() {
        this._leaveConversation();
        this._showLobby();
    }

    async _checkStatus() {
        const status = await this.client.checkStatus();
        if (!this.running) return;   // closed while a slow connection was still asking
        this.els.model.textContent = status.model ? '(' + status.model + ')' : '';
        if (status.status === 'ok') return;
        this.els.statusText.textContent = 'Unavailable';
        this.desktop.showErrorDialog(status.status === 'missing-key'
            ? 'JS AI is not configured: the server has no Gemini API key. Add GEMINI_API_KEY to the server environment and restart it.'
            : status.reason ? 'JS AI is having trouble. ' + status.reason
            : 'JS AI could not reach the server. Check your connection, and that the server is running.');
    }

    // ─── Client events ───
    _bindClient() {
        this.client.onToken = (fullText) => { this._fullText = fullText; this._renderStream(); };
        this.client.onNotice = (text) => { this._notice = text; };
        this.client.onComplete = (fullText) => this._finishAssistant(fullText, this._notice);
        this.client.onError = (message, partial) => {
            if (partial) this._finishAssistant(partial, 'Stopped: ' + message);
            else { this._discardAssistant(); this._takeBackQuestion(); }
            this.desktop.showErrorDialog(message);
        };
        // The same conversations may be open in another tab. What it saves has to show up here, or the next
        // save from this one would silently undo it.
        window.addEventListener('storage', (e) => { if (e.key === ConversationStore.KEY || e.key === null) this._followStore(); });
    }

    _followStore() {
        if (!this.running || this.client.streaming) return;
        if (!this.conversation) { this._showLobby(this._selectedId); return; }
        const now = this._current();
        if (!now) { this._deletedElsewhere(); return; }
        const changed = now.updatedAt !== this.conversation.updatedAt;   // or it was another one that changed
        if (this._unsaved.length && ConversationStore.save(now)) {       // there is room for them by now
            this._unsaved = [];
            this.conversation = now;
        }
        if (!changed) return;
        this.conversation = now;
        this.els.convTitle.textContent = now.title;
        this._renderAllMessages();
    }

    // Tokens arrive faster than frames, and laying out a long answer can take a slow device longer than a
    // frame lasts. So there is at most one render per frame, and after each a pause in proportion to what
    // it cost. The view only follows the answer down when the reader is already at the bottom.
    _renderStream() {
        if (!this._streamingEl || this._renderFrame || this._renderTimer) return;
        const rest = this._restUntil - performance.now();
        if (rest > 0) {
            this._renderTimer = setTimeout(() => { this._renderTimer = null; this._renderStream(); }, rest);
            return;
        }
        this._renderFrame = requestAnimationFrame(() => {
            this._renderFrame = 0;
            if (!this._streamingEl) return;
            const began = performance.now();
            const stick = this._end.following;
            this._streamingEl.querySelector('.ai-message-content').innerHTML = Markdown.render(this._fullText);
            if (stick) this._end.scroll();   // reads the height, so the layout is part of what is measured
            const now = performance.now();
            this._restUntil = now + (now - began) * JSAIApp.RENDER_REST;
        });
    }

    _stopRendering() {
        cancelAnimationFrame(this._renderFrame);
        clearTimeout(this._renderTimer);
        this._renderFrame = 0;
        this._renderTimer = null;
        this._restUntil = 0;
    }

    // The open conversation as it is now: it may have gone on in another tab during an answer, or been deleted
    // there (null). What could not be stored is only here, and comes after the rest.
    _current() {
        const now = this.conversation && ConversationStore.get(this.conversation.id);
        if (now && this._unsaved.length) {
            now.messages.push(...this._unsaved);
            now.title = this.conversation.title;
        }
        return now;
    }

    _deletedElsewhere() {
        this.conversation = null;   // before leaving it, which would save an unsent question with it
        this._backToLobby();
    }

    // Stores a conversation, to which `added` has just been added.
    _save(conversation, added) {
        if (ConversationStore.save(conversation)) { this._unsaved = []; return; }
        if (added) this._unsaved.push(added);
        this.desktop.showToast('Storage is full — this conversation is not being saved');
    }

    /**
     * A question that got no answer goes back into the input, so asking again does not leave it there twice.
     * It is kept with the conversation as well: phones drop pages in the background without asking.
     */
    _takeBackQuestion() {
        const question = this.conversation && this.conversation.messages[this.conversation.messages.length - 1];
        if (!question || question.role !== 'user') return;
        const conv = this._current();
        if (!conv) { this._deletedElsewhere(); return; }
        conv.messages = conv.messages.filter((m) => !(m.role === 'user' && m.timestamp === question.timestamp && m.content === question.content));
        conv.draft = question.content;
        this.conversation = conv;
        this._unsaved = ConversationStore.save(conv) ? [] : this._unsaved.filter((m) => m !== question);
        this._renderAllMessages();
        this.els.input.value = question.content;
    }

    // ─── UI events ───
    _bindUI() {
        this.els.newBtn.addEventListener('click', () => {
            const conv = ConversationStore.create('New conversation');
            if (!conv) { this.desktop.showErrorDialog('Conversations cannot be saved: browser storage is full or blocked.'); return; }
            this._openConversation(conv.id);
        });
        this.els.delBtn.addEventListener('click', () => this._deleteSelected());
        this.els.backBtn.addEventListener('click', () => this._backToLobby());
        this.els.form.addEventListener('submit', (e) => { e.preventDefault(); this._sendMessage(); });
        this.els.input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this._sendMessage(); }
        });
        this.els.stopBtn.addEventListener('click', () => this._stop());
        this.els.convList.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && this._selectedId) { e.preventDefault(); this._openConversation(this._selectedId); }
            if (e.key === 'Delete' && this._selectedId) { e.preventDefault(); this._deleteSelected(); }
        });
        // Copy buttons on code blocks (delegated: blocks are re-rendered while streaming)
        this.els.messages.addEventListener('click', async (e) => {
            const button = e.target.closest('.ai-code-copy');
            if (!button) return;
            const code = button.closest('.ai-code-block').querySelector('code');
            const ok = await copyText(code ? code.textContent : '');
            this.desktop.showToast(ok ? 'Code copied!' : 'Could not copy');
        });
    }

    async _deleteSelected() {
        const id = this._selectedId;
        if (!id) return;
        const ok = await this.desktop.showConfirmDialog('Delete this conversation? This cannot be undone.', 'Delete');
        if (!ok) return;
        ConversationStore.delete(id);
        this._showLobby();
    }

    // ─── Lobby ───
    _showLobby(selectId = null) {
        this.els.lobby.hidden = false;
        this.els.chat.hidden = true;
        this._selectedId = null;
        this.els.delBtn.disabled = true;
        this.els.convList.innerHTML = '';

        const conversations = ConversationStore.list();
        if (!conversations.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-conv-empty';
            empty.textContent = 'No conversations yet! Press + to start one.';
            this.els.convList.appendChild(empty);
            return;
        }
        conversations.forEach((conv, index) => {
            const item = document.createElement('div');
            item.className = 'ai-conv-item';
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', 'false');
            item.tabIndex = 0;
            item.style.animationDelay = (Math.min(index, 8) * 0.06) + 's';   // rows below the fold appear at once

            const icon = document.createElement('div');
            icon.className = 'ai-conv-item-icon';
            icon.textContent = '✨';
            const info = document.createElement('div');
            info.className = 'ai-conv-item-info';
            const name = document.createElement('div');
            name.className = 'ai-conv-item-name';
            name.textContent = conv.title;
            const meta = document.createElement('div');
            meta.className = 'ai-conv-item-meta';
            meta.textContent = conv.messageCount + ' message' + (conv.messageCount === 1 ? '' : 's') + ' · ' + new Date(conv.updatedAt).toLocaleDateString();
            info.append(name, meta);
            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'ai-conv-item-open';
            open.textContent = 'Open ▶';
            open.addEventListener('click', (e) => { e.stopPropagation(); this._openConversation(conv.id); });
            item.append(icon, info, open);

            item.addEventListener('click', () => this._select(item, conv.id));
            item.addEventListener('focus', () => this._select(item, conv.id));
            item.addEventListener('dblclick', () => this._openConversation(conv.id));
            this.els.convList.appendChild(item);
            if (conv.id === selectId) this._select(item, conv.id);
        });
    }

    _select(item, id) {
        for (const el of this.els.convList.querySelectorAll('.ai-conv-item')) {
            el.classList.remove('selected');
            el.setAttribute('aria-selected', 'false');
        }
        item.classList.add('selected');
        item.setAttribute('aria-selected', 'true');
        this._selectedId = id;
        this.els.delBtn.disabled = false;
    }

    _openConversation(id) {
        const conv = ConversationStore.get(id);
        if (!conv) { this._showLobby(); return; }
        this.conversation = conv;
        this._unsaved = [];
        this.els.lobby.hidden = true;
        this.els.chat.hidden = false;
        this.els.convTitle.textContent = conv.title;
        this._setStreaming(false);
        this._renderAllMessages();
        this.els.input.value = conv.draft || '';
        this.els.input.focus({ preventScroll: true });
    }

    _leaveConversation() {
        if (this.client.streaming) this._stop();
        const conv = this.conversation;
        if (conv && conv.draft !== undefined) {   // a question that could not be sent, perhaps changed since
            conv.draft = this.els.input.value.trim() || undefined;
            ConversationStore.save(conv);
        }
        // A conversation that never got a message would only clutter the list.
        if (conv && !conv.messages.length && !conv.draft) ConversationStore.delete(conv.id);
        this.conversation = null;
        this._streamingEl = null;
        this._fullText = '';
        this._notice = null;
        this.els.messages.innerHTML = '';
        this.els.input.value = '';
        this._setStreaming(false);
    }

    _backToLobby() {
        this._leaveConversation();
        this._showLobby();
    }

    // ─── Sending & streaming ───
    _sendMessage() {
        const text = this.els.input.value.trim();
        if (!text || !this.conversation || this.client.streaming) return;
        const conv = this.conversation;
        delete conv.draft;
        const question = { role: 'user', content: text, timestamp: Date.now() };
        conv.messages.push(question);
        if (conv.messages.filter((m) => m.role === 'user').length === 1) {
            const chars = [...text];   // by code point, so an emoji is never cut in half
            conv.title = chars.length > 60 ? chars.slice(0, 60).join('') + '…' : text;
            this.els.convTitle.textContent = conv.title;
        }
        this._save(conv, question);
        this._appendUserMessage(text, conv.messages.length - 1);
        this.els.input.value = '';
        this._notice = null;
        this._fullText = '';
        this._setStreaming(true);
        this._streamingEl = this._appendAssistantPlaceholder();
        this._end.scroll();
        this.client.chat(JSAIApp.recent(conv.messages));
    }

    // What the server takes into account (see lib/env.js). The rest of a long conversation would only cross a
    // slow uplink in vain, and in the end be too much for it.
    static recent(messages) {
        const recent = [];
        let room = JSAIApp.MAX_SENT_CHARS;
        for (const { role, content } of messages.slice(-JSAIApp.MAX_SENT_MESSAGES).reverse()) {
            const text = content.trim().slice(0, JSAIApp.MAX_MESSAGE_CHARS);
            room -= text.length + 2;
            if (room < 0) break;
            recent.unshift({ role, content: text });
        }
        return recent;
    }

    _stop() {
        this.client.abort();
        if (this._fullText) this._finishAssistant(this._fullText, 'Stopped');
        else {
            this._discardAssistant();
            this._followStore();   // what another tab did in the meantime was not looked at
        }
    }

    _finishAssistant(text, notice) {
        this._stopRendering();
        const stored = this._current();
        const changed = Boolean(stored) && stored.messages.length !== this.conversation.messages.length;
        const deleted = Boolean(this.conversation) && !stored;
        this.conversation = stored;
        if (stored && text) {
            const entry = { role: 'assistant', content: text, timestamp: Date.now() };
            if (notice) entry.notice = notice;
            stored.messages.push(entry);
            this._save(stored, entry);
        }
        if (text) this.els.announcer.textContent = text;   // one announcement for screen readers
        if (this._streamingEl) {
            const el = this._streamingEl;
            el.classList.remove('streaming');
            const content = el.querySelector('.ai-message-content');
            if (text) content.innerHTML = Markdown.render(text);
            else { content.textContent = notice || 'No answer was returned.'; content.classList.add('ai-thinking'); }
            if (text && notice) el.appendChild(this._noticeEl(notice));
            el.appendChild(this._timeEl(Date.now()));
        }
        this._streamingEl = null;
        this._fullText = '';
        this._notice = null;
        this._setStreaming(false);
        if (deleted) this._backToLobby();
        else if (changed) this._renderAllMessages();
    }

    _discardAssistant() {
        this._stopRendering();
        if (this._streamingEl) this._streamingEl.remove();
        this._streamingEl = null;
        this._fullText = '';
        this._notice = null;
        this._setStreaming(false);
    }

    _setStreaming(active) {
        this.els.sendBtn.disabled = active;
        // readOnly rather than disabled: a disabled field drops focus and closes the phone keyboard.
        this.els.input.readOnly = active;
        this.els.stopBtn.hidden = !active;
        this.els.statusText.textContent = active ? 'Generating…' : 'Ready';
        if (!active && this.conversation) this.els.input.focus({ preventScroll: true });
    }

    // ─── Rendering ───
    _timeEl(timestamp) {
        const time = document.createElement('div');
        time.className = 'ai-message-time';
        time.textContent = formatTime(timestamp);
        return time;
    }

    _noticeEl(text) {
        const notice = document.createElement('div');
        notice.className = 'ai-message-notice';
        notice.textContent = text;
        return notice;
    }

    _appendUserMessage(text, index, timestamp) {
        const div = document.createElement('div');
        div.className = 'ai-message ai-message-user';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'ai-edit-btn';
        edit.innerHTML = '&#9998;';
        edit.title = 'Edit and resend from here';
        edit.setAttribute('aria-label', 'Edit and resend from here');
        edit.addEventListener('click', () => this._editMessage(index));
        const content = document.createElement('div');
        content.className = 'ai-message-content';
        content.textContent = text;
        div.append(edit, content, this._timeEl(timestamp));
        this.els.messages.appendChild(div);
        this._end.scroll();
    }

    _appendAssistantMessage(message) {
        const div = document.createElement('div');
        div.className = 'ai-message ai-message-assistant';
        const content = document.createElement('div');
        content.className = 'ai-message-content';
        content.innerHTML = Markdown.render(message.content);
        div.appendChild(content);
        if (message.notice) div.appendChild(this._noticeEl(message.notice));
        div.appendChild(this._timeEl(message.timestamp));
        this.els.messages.appendChild(div);
    }

    _appendAssistantPlaceholder() {
        const div = document.createElement('div');
        div.className = 'ai-message ai-message-assistant streaming';
        const content = document.createElement('div');
        content.className = 'ai-message-content';
        content.innerHTML = '<span class="ai-thinking">Thinking<span class="ai-dots" aria-hidden="true"><i></i><i></i><i></i></span></span>';
        div.appendChild(content);
        this.els.messages.appendChild(div);
        return div;
    }

    _renderAllMessages() {
        this.els.messages.innerHTML = '';
        this.conversation.messages.forEach((message, index) => {
            if (message.role === 'user') this._appendUserMessage(message.content, index, message.timestamp);
            else if (message.role === 'assistant') this._appendAssistantMessage(message);
        });
        this._end.scroll();
    }

    /** Puts a sent message back into the input and drops it and everything after it from the conversation. */
    async _editMessage(index) {
        if (this.client.streaming || !this.conversation) return;
        const message = this.conversation.messages[index];
        if (!message || message.role !== 'user') return;
        const later = this.conversation.messages.length - index - 1;
        if (later > 0) {
            const ok = await this.desktop.showConfirmDialog('Edit this message? The ' + later + ' message' + (later === 1 ? '' : 's') + ' after it will be removed.', 'Edit');
            if (!ok || this.client.streaming || !this.conversation) return;
        }
        this.conversation.messages = this.conversation.messages.slice(0, index);
        this.conversation.draft = message.content;   // until it is sent again, it is only in the input
        this._unsaved = this._unsaved.filter((m) => this.conversation.messages.includes(m));
        this._save(this.conversation);
        this._renderAllMessages();
        this.els.input.value = message.content;
        this.els.input.focus();
    }
}
JSAIApp.MAX_SENT_MESSAGES = 60;
JSAIApp.MAX_SENT_CHARS = 200000;
JSAIApp.MAX_MESSAGE_CHARS = 24000;
JSAIApp.RENDER_REST = 4;   // rest this many times as long as a render took: at most a fifth of the time goes to rendering
