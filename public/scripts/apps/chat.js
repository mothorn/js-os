// ─── JS Chat: room-based chat with image sharing ───

'use strict';

class JSChatApp extends BaseApp {
    constructor(desktop) {
        super(desktop, 'chat-window', 'app-icon');
        this.client = new ChatClient(desktop.sound, desktop.notifications);
        this._pendingImage = null;
        this._attachToken = 0;   // invalidates an image still being compressed when the room changes
        this._lossShown = false; // the log says the connection was lost
        this._slots = new Map(); // message timestamp → where its picture goes once it has been fetched
        // Messages the room does not have yet, always below the ones it has. Hidden from screen readers,
        // which would otherwise read each message out twice.
        this._outboxEl = document.createElement('div');   // its children: one element per message, data-id set
        this._outboxEl.className = 'unsent-messages';
        this._outboxEl.setAttribute('aria-hidden', 'true');
        this._delivered = new Map(); // message id → element that has just left the outbox
        this.els = {
            lobby: $('lobby'), chatView: $('chat-view'), form: $('chat-form'), messages: $('messages'), input: $('message'),
            username: $('lobby-username'), code: $('lobby-code'), error: $('lobby-error'),
            createBtn: $('btn-create'), joinBtn: $('btn-join'),
            windowTitle: $('window-title'), roomCode: $('room-code-display'),
            statusUsername: $('status-username'), statusRight: $('chat-status-right'), statusIndicator: $('chat-status-indicator'),
            userList: $('user-list'), userCount: $('user-count'), userPanel: $('user-panel'), userPanelToggle: $('user-panel-toggle'),
            imagePreview: $('image-preview'), imagePreviewImg: $('image-preview-img'), imagePreviewRemove: $('image-preview-remove'),
            attachBtn: $('attach-btn'), fileInput: $('image-file'),
        };
        this._end = new EndOfLog(this.els.messages);
        this._bindClient();
        this._bindUI();
    }

    onLaunch() {
        this._showLobby();
        this.els.username.focus({ preventScroll: true });
    }

    onRestore() {
        (this.client.active ? this.els.input : this.els.username).focus({ preventScroll: true });
    }

    onClose() {
        this.client.disconnect();
        this._showLobby();
        this.els.error.textContent = '';
    }

    // ─── Views ───
    _showLobby() {
        this.els.chatView.hidden = true;
        this.els.lobby.hidden = false;
        this._clearLog();
        this.els.userList.innerHTML = '';
        this.els.userCount.textContent = '';
        this.els.roomCode.textContent = '';
        this.els.statusUsername.textContent = '';
        this.els.windowTitle.textContent = '{ } ' + appName('chat', 'JS Chat');
        this.els.input.value = '';
        this._clearImagePreview();
        this._setStatus('Connected', 'on');
        this._setBusy(false);
    }

    _clearLog() {
        this.els.messages.replaceChildren(this._outboxEl);
        this._outboxEl.replaceChildren();
        this._delivered.clear();
        this._slots.clear();
        this._lossShown = false;
        this._end.scroll();   // where somebody had read up to in one room means nothing in the next
    }

    _showRoom(code) {
        this.els.lobby.hidden = true;
        this.els.chatView.hidden = false;
        this.els.roomCode.textContent = code;
        this.els.statusUsername.textContent = this.client.username;
        this.els.windowTitle.textContent = '{ } ' + appName('chat', 'JS Chat') + ' — ' + code;
        this._setPanel(!isPhoneLayout());
        this.els.input.focus({ preventScroll: true });
    }

    _setStatus(text, state) {
        this.els.statusRight.textContent = text;
        this.els.statusIndicator.className = 'status-indicator' + (state === 'on' ? '' : ' ' + state);
    }

    _setBusy(busy) {
        this.els.createBtn.disabled = busy;
        this.els.joinBtn.disabled = busy;
        clearTimeout(this._busyTimer);
        if (busy) this._busyTimer = setTimeout(() => { this.els.error.textContent = 'Connecting…'; }, 1500);   // say so only when it takes a while
        else this.els.error.textContent = '';
    }

    // ─── Client events ───
    _bindClient() {
        this.client.onJoined = ({ code, history, users, returned }) => {
            this._setBusy(false);
            if (!returned) this._showRoom(code);
            for (const message of history) this._addMessage(message, !returned);
            if (this._lossShown) this._addSystemMessage('Reconnected to the room.');
            this._lossShown = false;
            this._renderUsers(users);
            this._setStatus('Connected', 'on');
        };
        this.client.onMessage = (message) => this._addMessage(message, false);
        this.client.onImage = (ts, image) => {
            const slot = this._slots.get(ts);
            this._slots.delete(ts);
            if (slot) this._fillPicture(slot, image);
        };
        this.client.onOutbox = (entries) => this._renderOutbox(entries);
        this.client.onSystem = (text) => this._addSystemMessage(text);
        this.client.onUsers = (users) => this._renderUsers(users);
        this.client.onError = (message) => { this._setBusy(false); this._delivered.clear(); this.desktop.showErrorDialog(message); };
        this.client.onReconnecting = (attempt, max, offline) => {
            this._setStatus(offline ? 'Offline — waiting for a connection…' : 'Reconnecting (' + attempt + '/' + max + ')…', 'warn');
            // An interruption that is over in a second is not worth a line in the conversation.
            if ((attempt > 1 || offline) && !this._lossShown) {
                this._lossShown = true;
                this._addSystemMessage('Connection lost — reconnecting…');
            }
        };
        this.client.onDisconnect = (reason) => {
            const code = this.client.roomCode;
            this._showLobby();
            if (code) this.els.code.value = code;
            this.desktop.showErrorDialog(reason);
        };
    }

    // ─── UI events ───
    _bindUI() {
        this.els.createBtn.addEventListener('click', () => this._createRoom());
        this.els.joinBtn.addEventListener('click', () => this._joinRoom());
        this.els.username.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (this.els.code.value.trim()) this._joinRoom(); else this._createRoom();
        });
        this.els.code.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this._joinRoom(); } });
        this.els.code.addEventListener('input', () => {
            this.els.code.value = this.els.code.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        });
        this.els.form.addEventListener('submit', (e) => { e.preventDefault(); this._sendMessage(); });
        this.els.input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this._sendMessage(); }
        });
        this.els.roomCode.addEventListener('click', () => this._copyCode());
        this.els.userPanelToggle.addEventListener('click', () => this._setPanel(this.els.userPanel.hidden));
        this.els.attachBtn.addEventListener('click', () => this.els.fileInput.click());
        this.els.fileInput.addEventListener('change', () => {
            const file = this.els.fileInput.files && this.els.fileInput.files[0];
            this.els.fileInput.value = '';
            if (file) this._attachImage(file);
        });
        this.els.imagePreviewRemove.addEventListener('click', () => { this._clearImagePreview(); this.els.input.focus(); });
        document.addEventListener('paste', (e) => this._onPaste(e));
    }

    _createRoom() {
        const values = readLobby(this.els, false);
        if (!values) return;
        this.desktop.notifications.requestPermission();   // inside the click, as browsers require
        this._setBusy(true);
        this.client.connect('create', values.name);
    }

    _joinRoom() {
        const values = readLobby(this.els, true);
        if (!values) return;
        this.desktop.notifications.requestPermission();
        this._setBusy(true);
        this.client.connect('join', values.name, values.code);
    }

    _sendMessage() {
        const text = this.els.input.value.trim();
        if (!text && !this._pendingImage) return;
        if (text.length > JSChatApp.MAX_MESSAGE_CHARS) {
            this.desktop.showErrorDialog('That message is too long (max ' + JSChatApp.MAX_MESSAGE_CHARS + ' characters).');
            return;
        }
        if (!this.client.send(text, this._pendingImage)) {
            this.desktop.showErrorDialog('Too many messages are still waiting to be sent. They go out as soon as the connection is back.');
            return;
        }
        this.els.input.value = '';
        this._clearImagePreview();
        this.els.input.focus();
    }

    async _copyCode() {
        const code = this.client.roomCode;
        if (!code) return;
        const ok = await copyText(code);
        this.desktop.showToast(ok ? 'Room code copied!' : 'Room code: ' + code);
    }

    _setPanel(open) {
        this.els.userPanel.hidden = !open;
        this.els.userPanelToggle.setAttribute('aria-expanded', String(open));
    }

    // ─── Images ───
    _onPaste(event) {
        if (this.windowEl.hidden || !this.client.active) return;
        const items = event.clipboardData && event.clipboardData.items;
        if (!items) return;
        for (const item of items) {
            if (item.kind === 'file' && item.type.startsWith('image/')) {
                event.preventDefault();
                const file = item.getAsFile();
                if (file) this._attachImage(file);
                return;
            }
        }
    }

    async _attachImage(file) {
        if (!file.type.startsWith('image/')) { this.desktop.showErrorDialog('Only image files can be attached.'); return; }
        if (file.size > JSChatApp.MAX_IMAGE_FILE_BYTES) { this.desktop.showErrorDialog('That image is too large (max 10 MB).'); return; }
        const token = this._attachToken;
        try {
            const dataUrl = await JSChatApp.compressImage(file);
            if (token !== this._attachToken || !this.client.active) return;   // the room changed meanwhile
            this._pendingImage = dataUrl;
            this.els.imagePreviewImg.src = dataUrl;
            this.els.imagePreview.hidden = false;
            log.info('IMAGE', 'Attached, ' + Math.round(dataUrl.length / 1024) + ' KB');
            this.els.input.focus();
        } catch (err) {
            log.warn('IMAGE', err.message);
            this.desktop.showErrorDialog(err.message);
        }
    }

    _clearImagePreview() {
        this._attachToken += 1;
        this._pendingImage = null;
        this.els.imagePreview.hidden = true;
        this.els.imagePreviewImg.removeAttribute('src');
    }

    /** Scales the image down and re-encodes it as JPEG until it fits the size limit. */
    static async compressImage(file) {
        const source = await JSChatApp._decodeImage(file);
        let width = source.naturalWidth || source.width;
        let height = source.naturalHeight || source.height;
        if (!width || !height) throw new Error('Could not read the image.');
        const scale = Math.min(1, JSChatApp.MAX_IMAGE_WIDTH / width, JSChatApp.MAX_IMAGE_HEIGHT / height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(source, 0, 0, width, height);
        if (source.close) source.close();
        for (const quality of [0.7, 0.5, 0.35]) {
            const dataUrl = canvas.toDataURL('image/jpeg', quality);
            if (dataUrl.length <= JSChatApp.MAX_IMAGE_DATA_CHARS) return dataUrl;
        }
        throw new Error('That image is too large to send, even after compression.');
    }

    static _decodeImage(file) {
        if (window.createImageBitmap) {
            return createImageBitmap(file, { imageOrientation: 'from-image' })
                .catch(() => createImageBitmap(file))
                .catch(() => JSChatApp._decodeWithImageElement(file));
        }
        return JSChatApp._decodeWithImageElement(file);
    }

    static _decodeWithImageElement(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read the image.')); };
            img.src = url;
        });
    }

    // ─── Rendering ───
    _addMessage(message, fromHistory) {
        const stick = fromHistory || this._end.following || message.username === this.client.username;
        // One of our own is on screen already: it only moves up, so its picture does not blink.
        const el = this._delivered.get(message.id) || this._messageEl(message, fromHistory);
        this._delivered.delete(message.id);
        this.els.messages.insertBefore(el, this._outboxEl);
        if (stick) this._end.scroll();
    }

    _messageEl({ username, message, image, imagePending, imageGone, ts }, fromHistory = false) {
        const container = document.createElement('div');
        const line = document.createElement('p');
        const who = document.createElement('span');
        who.className = 'msg-user';
        who.textContent = username + ':';
        line.appendChild(who);
        line.appendChild(document.createTextNode(' ' + (message || '')));
        container.appendChild(line);
        if (image || imagePending || imageGone) {
            const frame = document.createElement('div');
            if (fromHistory) frame.setAttribute('aria-live', 'off');   // or a screen reader reads out a whole room's pictures as they load
            const slot = document.createElement('p');
            slot.className = 'system-msg';
            slot.dataset.from = username;
            frame.appendChild(slot);
            container.appendChild(frame);
            if (image || imageGone) this._fillPicture(slot, image);
            else { slot.textContent = 'Loading picture…'; this._slots.set(ts, slot); }
        }
        return container;
    }

    // Swaps a message's placeholder for its picture. The picture is only put on the page once its size is
    // known: a file of a few KB can unpack into gigabytes, and a hidden image is not unpacked.
    _fillPicture(slot, image) {
        if (!image) { slot.textContent = 'This picture is no longer available.'; return; }
        const img = document.createElement('img');
        img.className = 'chat-image';
        img.alt = 'Image from ' + slot.dataset.from;
        img.tabIndex = 0;
        img.setAttribute('role', 'button');
        img.addEventListener('click', () => this.desktop.showLightbox(image));
        img.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.desktop.showLightbox(image); } });
        img.addEventListener('error', () => { slot.textContent = 'This picture could not be shown.'; });
        img.addEventListener('load', () => {
            if (img.naturalWidth * img.naturalHeight > JSChatApp.MAX_PICTURE_PIXELS) { slot.textContent = 'This picture is too large to show.'; return; }
            const stick = this._end.following;
            slot.replaceWith(img);
            if (stick) this._end.scroll();
        });
        img.src = image;
    }

    /** Shows what the room has not confirmed yet; a message that takes a while to get there looks faded. */
    _renderOutbox(entries) {
        const shown = new Map([...this._outboxEl.children].map((/** @type {any} */ el) => [el.dataset.id, el]));
        let added = false;
        for (const entry of entries) {   // new ones are always the last; the others stay where they are, or their fading would start over
            if (shown.delete(entry.id)) continue;
            const el = this._messageEl({ username: this.client.username, message: entry.text, image: entry.image, imagePending: false, imageGone: false, ts: 0 });
            el.dataset.id = entry.id;
            this._outboxEl.appendChild(el);
            added = true;
        }
        for (const [id, el] of shown) {
            this._delivered.set(id, el);
            el.remove();
        }
        if (added) this._end.scroll();
    }

    _addSystemMessage(text) {
        const stick = this._end.following;
        const line = document.createElement('p');
        line.className = 'system-msg';
        line.textContent = text;
        this.els.messages.insertBefore(line, this._outboxEl);
        if (stick) this._end.scroll();
    }

    _renderUsers(users) {
        this.els.userList.innerHTML = '';
        for (const name of users) {
            const item = document.createElement('li');
            item.textContent = name;
            item.title = name;
            if (name === this.client.username) item.className = 'self';
            this.els.userList.appendChild(item);
        }
        this.els.userCount.textContent = users.length + ' online';
        this.els.userPanelToggle.textContent = 'Users (' + users.length + ')';
    }
}
JSChatApp.MAX_MESSAGE_CHARS = 10000;       // same as the server
JSChatApp.MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
JSChatApp.MAX_IMAGE_DATA_CHARS = 700000;   // what the server accepts comfortably
JSChatApp.MAX_PICTURE_PIXELS = 4096 * 4096; // anything JS Chat sends is far smaller
JSChatApp.MAX_IMAGE_WIDTH = 800;
JSChatApp.MAX_IMAGE_HEIGHT = 1200;
