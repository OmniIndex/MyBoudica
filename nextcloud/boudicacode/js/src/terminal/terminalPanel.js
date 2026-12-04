/**
 * terminalPanel.js (2026-12-04)
 *
 * The project's test environment: a terminal under the editor, connected to
 * a throwaway gVisor sandbox (boudica_slm product_templates/multiuser/runner,
 * read its README.md). Classic script, see eventBus.js for load order. Needs
 * window.Terminal + window.FitAddon (js/vendor/xterm, loaded before Monaco's
 * AMD loader, see its README.md) and ProjectMemory.projectId().
 *
 * Flow:
 *   Terminal button -> POST /runner/open {project, label}
 *     queued   -> "you are number N in line", polled; starts by itself
 *     starting -> polled until ready
 *     ready    -> project copied in once per fresh sandbox (status.copied):
 *                 GET /apps/boudicacode/project-archive (.tar.gz, Nextcloud
 *                 session) -> POST /runner/files_in (base64) -> ~/project
 *              -> POST /runner/ticket -> WebSocket /runner/ws?ticket=...
 *   While open: POST /runner/status every 30 s (heartbeat; the runner drops a
 *   sandbox after ~2 min without one, so a closed tab frees its slot).
 *   No terminal activity for 15 min closes it; a minute before, a bar offers
 *   "Keep it" (POST /runner/status {keep: true}).
 *   Copy changes back -> POST /runner/files_out: what changed in ~/project
 *   since the copy in, shown as a review card in the chat (chatPanel
 *   showTestEnvironmentChanges); nothing is saved until Apply.
 *   Saved here -> sent in: while a sandbox holds the copied project, every
 *   file saved in the editor or written by an applied review card is sent
 *   to ~/project too (POST /runner/files_in, a small tar), replacing the
 *   sandbox's copy of that file. Deletes and renames are not sent.
 *   Fix this -> the output of the last command (or what is selected in the
 *   terminal) waits above the chat's message box and goes with the next
 *   message (chatPanel attachTerminalOutput). Read from xterm's own buffer:
 *   nothing new is asked of the runner, and Boudica never types here.
 *   Close button or switching project -> POST /runner/close.
 *
 * Who the sandbox belongs to is decided on the server (the verified user);
 * this file only names the project. Boudica never types into the terminal.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const { bus, EVENTS, AppState, BoudicaApi, ProjectMemory } = BoudicaCode;

    const HEARTBEAT_MS = 30000;
    const WAIT_POLL_MS = 4000;          // while queued or starting
    const HEIGHT_KEY = 'bc_terminal_height';
    const MIN_HEIGHT = 120;

    function apiBase() {
        return localStorage.getItem('boudica_api_url') || global.BOUDICA_API_BASE || 'https://boudi.ca/api/boudica';
    }

    function wsUrl(ticket) {
        const url = new URL(`${apiBase()}/runner/ws`, global.location.href);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.search = `?ticket=${encodeURIComponent(ticket)}`;
        return url.toString();
    }

    /**
     * A plain (ustar) tar of a few text files: [{path, content}] -> Uint8Array.
     * Paths over the ustar limits are left out (returned in `skipped`).
     */
    function tarOf(files) {
        const enc = new TextEncoder();
        const blocks = [];
        const skipped = [];
        const field = (h, off, len, str) => { h.set(enc.encode(str).subarray(0, len), off); };
        const octal = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
        for (const f of files) {
            const name = enc.encode(f.path);
            let prefix = '', short = f.path;
            if (name.length > 100) {
                const cut = f.path.lastIndexOf('/', 155);
                if (cut <= 0 || enc.encode(f.path.slice(cut + 1)).length > 100 || enc.encode(f.path.slice(0, cut)).length > 155) {
                    skipped.push(f.path);
                    continue;
                }
                prefix = f.path.slice(0, cut);
                short = f.path.slice(cut + 1);
            }
            const data = enc.encode(f.content);
            const h = new Uint8Array(512);
            field(h, 0, 100, short);
            field(h, 100, 8, octal(0o644, 8));
            field(h, 108, 8, octal(1000, 8));
            field(h, 116, 8, octal(1000, 8));
            field(h, 124, 12, octal(data.length, 12));
            field(h, 136, 12, octal(Math.floor(Date.now() / 1000), 12));
            field(h, 148, 8, '        ');
            h[156] = 48;                                   // '0' regular file
            field(h, 257, 8, 'ustar\u000000');
            field(h, 345, 155, prefix);
            const sum = h.reduce((a, b) => a + b, 0);
            field(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
            blocks.push(h, data, new Uint8Array((512 - (data.length % 512)) % 512));
        }
        blocks.push(new Uint8Array(1024));
        return { bytes: new Blob(blocks), skipped };
    }

    // Fix this: how much output goes to Boudica. Long output keeps its start
    // (the first error) and its end (the summary).
    const FIX_MAX_LINES = 120;
    const FIX_MAX_CHARS = 8000;
    const PROMPT_RE = /^[\w.-]+@sandbox:[^\n]*?\$ ?/;      // sandbox/bash.bashrc PS1
    const PROJECT_DIR_RE = /\/home\/dev\/project\//g;

    /** xterm buffer -> logical lines (wrapped rows joined), trailing blanks dropped. */
    function bufferLines(term) {
        const buf = term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i++) {
            const row = buf.getLine(i);
            if (!row) continue;
            const text = row.translateToString(true);
            if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
            else lines.push(text);
        }
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        return lines;
    }

    /**
     * The last command and its output: from the last prompt line that has a
     * command after it, up to the prompt waiting now (left out). Without a
     * prompt to go by (a program still running), the last FIX_MAX_LINES lines.
     */
    function lastCommandOutput(lines) {
        let end = lines.length;
        if (end && PROMPT_RE.test(lines[end - 1]) && !lines[end - 1].replace(PROMPT_RE, '').trim()) end--;
        let start = -1;
        for (let i = end - 1; i >= 0; i--) {
            if (PROMPT_RE.test(lines[i]) && lines[i].replace(PROMPT_RE, '').trim()) { start = i; break; }
        }
        if (start < 0) start = Math.max(0, end - FIX_MAX_LINES);
        return lines.slice(start, end).map((l) => (PROMPT_RE.test(l) ? `$ ${l.replace(PROMPT_RE, '')}` : l));
    }

    /** Cut to the limits, paths made relative to the project. */
    function forBoudica(lines) {
        let kept = lines;
        if (kept.length > FIX_MAX_LINES) {
            const half = FIX_MAX_LINES / 2;
            kept = [...kept.slice(0, half), `[... ${kept.length - FIX_MAX_LINES} lines left out ...]`, ...kept.slice(-half)];
        }
        let text = kept.join('\n').replace(PROJECT_DIR_RE, '').trimEnd();
        if (text.length > FIX_MAX_CHARS) {
            const half = FIX_MAX_CHARS / 2;
            text = `${text.slice(0, half)}\n[... output left out ...]\n${text.slice(-half)}`;
        }
        return { text, lines: lines.length };
    }

    /** Blob -> base64 (no data: prefix), without building a huge string by hand. */
    function blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',', 2)[1] || '');
            reader.onerror = () => reject(new Error('Could not read the packed project.'));
            reader.readAsDataURL(blob);
        });
    }

    class TerminalPanel {
        /**
         * @param {HTMLElement} mountEl  the panel under the editor (starts hidden)
         * @param {object} davClient     for the project id (.boudica_project.json)
         */
        constructor(mountEl, davClient) {
            this.mountEl = mountEl;
            this.davClient = davClient;
            this.project = null;     // project id the current session is for
            this.state = 'none';     // none | queued | starting | ready | error
            this.term = null;
            this.fit = null;
            this.ws = null;
            this.timer = null;
            this.busy = false;
            this.button = null;
        }

        init() {
            this.mountEl.hidden = true;
            this.mountEl.innerHTML = `
                <div class="bc-terminal__resize" data-role="resize" title="Drag to resize the terminal"></div>
                <div class="bc-terminal__bar">
                    <span class="bc-terminal__title">Test environment</span>
                    <span class="bc-terminal__status" data-role="status"></span>
                    <span class="bc-terminal__spacer"></span>
                    <button type="button" data-action="fix" hidden title="Send the last command's output (or what you selected here) to Boudica to fix">Fix this</button>
                    <button type="button" data-action="copy-back" hidden title="Review what you changed here, then save it to your project">Copy changes back</button>
                    <button type="button" data-action="reconnect" hidden>New shell</button>
                    <button type="button" data-action="close" title="Delete this test environment and everything in it">Close</button>
                </div>
                <div class="bc-terminal__notice" data-role="notice" hidden>
                    <span data-role="notice-text"></span>
                    <button type="button" data-action="keep" hidden>Keep it</button>
                    <button type="button" data-action="retry" hidden>Retry</button>
                    <button type="button" data-action="copy" hidden>Copy project in</button>
                </div>
                <div class="bc-terminal__screen" data-role="screen"></div>
            `;
            this.statusEl = this.mountEl.querySelector('[data-role="status"]');
            this.noticeEl = this.mountEl.querySelector('[data-role="notice"]');
            this.noticeTextEl = this.mountEl.querySelector('[data-role="notice-text"]');
            this.screenEl = this.mountEl.querySelector('[data-role="screen"]');
            this.keepBtn = this.mountEl.querySelector('[data-action="keep"]');
            this.retryBtn = this.mountEl.querySelector('[data-action="retry"]');
            this.reconnectBtn = this.mountEl.querySelector('[data-action="reconnect"]');
            this.copyBtn = this.mountEl.querySelector('[data-action="copy"]');
            this.copyBackBtn = this.mountEl.querySelector('[data-action="copy-back"]');
            this.fixBtn = this.mountEl.querySelector('[data-action="fix"]');
            this.fixBtn.addEventListener('click', () => this._fixThis());

            this.mountEl.querySelector('[data-action="close"]').addEventListener('click', () => this.close());
            this.keepBtn.addEventListener('click', () => this._keep());
            this.retryBtn.addEventListener('click', () => this.open());
            this.reconnectBtn.addEventListener('click', () => this._connect());
            this.copyBtn.addEventListener('click', () => this._copyIn());
            this.copyBackBtn.addEventListener('click', () => this._copyBack());
            this._wireResize(this.mountEl.querySelector('[data-role="resize"]'));

            const stored = parseInt(localStorage.getItem(HEIGHT_KEY) || '', 10);
            if (stored >= MIN_HEIGHT) this.mountEl.style.height = `${stored}px`;

            // Saved here -> sent into the sandbox (see the header).
            this.pendingSync = new Set();
            bus.on(EVENTS.FILE_SAVED, (e) => this._queueSync(e.detail && e.detail.path));
            bus.on(EVENTS.CHAT_COMMAND_EXECUTED, (e) => {
                const d = e.detail || {};
                if ((d.command === 'edit' || d.command === 'create') && d.result) this._queueSync(d.result.path);
            });

            // A test environment belongs to one project: switching closes it.
            bus.on(EVENTS.PROJECT_SELECTED, () => {
                if (this.project) this.close();
            });
            new ResizeObserver(() => this._fit()).observe(this.screenEl);
        }

        /** The "Terminal" button in the editor toolbar. */
        attachButton(toolbarEl) {
            if (!toolbarEl) return;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.action = 'terminal';
            btn.title = 'Open a terminal in a throwaway test environment for this project';
            btn.innerHTML = '&#9638; Terminal';
            btn.addEventListener('click', () => {
                if (this.mountEl.hidden || !this.project) this.open();
                else this.mountEl.hidden = true;   // hide only; it keeps running until Close or idle
                this._fit();
            });
            toolbarEl.appendChild(btn);
            this.button = btn;
        }

        async open() {
            if (this.busy) return;
            if (!global.Terminal || !global.FitAddon) {
                this._show();
                this._notice('The terminal could not load (js/vendor/xterm). Reload the page.');
                return;
            }
            if (!AppState.getProjectRoot()) {
                this._show();
                this._notice('Open a project first.');
                return;
            }
            this.busy = true;
            this._show();
            this._notice('');
            try {
                const project = await ProjectMemory.projectId(this.davClient);
                if (this.project && this.project !== project) await this.close();
                this.project = project;
                const label = AppState.getProjectRoot().split('/').filter(Boolean).pop() || 'project';
                this._apply(await BoudicaApi.postJson('/runner/open', { project, label }));
            } catch (err) {
                this._failed(err.message);
            } finally {
                this.busy = false;
            }
        }

        async close() {
            const project = this.project;
            this._stopTimer();
            this._disconnect();
            this.project = null;
            this.state = 'none';
            this.mountEl.hidden = true;
            this._notice('');
            this.copyBtn.hidden = true;
            if (this.term) this.term.reset();
            if (!project) return;
            try {
                await BoudicaApi.postJson('/runner/close', { project });
            } catch (err) {
                // The runner drops it by itself without heartbeats (about 2 minutes).
                console.warn('Boudica Code: closing the test environment failed:', err.message);
            }
        }

        // ── state from the runner ──────────────────────────────────────

        _apply(status) {
            const prev = this.state;
            this.state = status.state || 'none';
            this.retryBtn.hidden = true;
            this.keepBtn.hidden = true;
            this.reconnectBtn.hidden = true;
            switch (this.state) {
                case 'queued': {
                    const n = status.position || '?';
                    this._status('waiting');
                    this._notice(`All test environments are in use right now. Retry, or stay here: you are number ${n} in line. It starts by itself when one is free.`);
                    this.retryBtn.textContent = 'Retry';
                    this.retryBtn.hidden = false;
                    this._schedule(WAIT_POLL_MS);
                    break;
                }
                case 'starting':
                    this._status('starting…');
                    this._notice('Starting a fresh test environment…');
                    this._schedule(WAIT_POLL_MS);
                    break;
                case 'ready':
                    this.copied = status.copied === true;
                    this._status('running');
                    if (prev === 'ready' && !this.ws && !this.connecting && !this.copying) {
                        // The shell ended but the sandbox is still there: "New shell"
                        // reconnects (never the heartbeat by itself).
                        this._notice(`${this.endedReason || 'The terminal closed.'} Files you made are still there until the test environment closes.`, 'ended');
                        this.reconnectBtn.hidden = false;
                    } else if (typeof status.idle_left === 'number' && status.idle_left <= 60) {
                        this._idleWarning(status.idle_left);
                    } else if (prev !== 'ready' || this.noticeEl.dataset.kind === 'idle') {
                        this._notice('');
                    }
                    if (prev !== 'ready') this._becameReady(status);
                    this._schedule(HEARTBEAT_MS);
                    break;
                case 'error':
                    this._failed(status.message || 'The test environment could not start.');
                    break;
                default: // none: it was removed (idle, heartbeat, or closed elsewhere)
                    this._stopTimer();
                    this._disconnect();
                    this._status('closed');
                    if (this.project) {
                        this._notice(`${status.message || 'This test environment was closed.'} Open the terminal again for a fresh one.`);
                        this.retryBtn.textContent = 'Open again';
                        this.retryBtn.hidden = false;
                    }
                    this.project = null;
            }
        }

        _schedule(ms) {
            this._stopTimer();
            this.timer = setTimeout(() => this._poll(), ms);
        }

        _stopTimer() {
            if (this.timer) clearTimeout(this.timer);
            this.timer = null;
        }

        async _poll(keep = false) {
            const project = this.project;
            if (!project) return;
            try {
                const status = await BoudicaApi.postJson('/runner/status', keep ? { project, keep: true } : { project });
                if (project === this.project) this._apply(status);
            } catch (err) {
                // A missed heartbeat is not fatal (the runner allows ~2 min): try again.
                if (project === this.project) this._schedule(this.state === 'ready' ? HEARTBEAT_MS : WAIT_POLL_MS);
            }
        }

        _keep() {
            this.keepBtn.hidden = true;
            this._notice('');
            this._poll(true);
        }

        _idleWarning(seconds) {
            this._notice(`No terminal activity for a while: this test environment closes in about ${seconds} s and everything in it is deleted.`, 'idle');
            this.keepBtn.hidden = false;
        }

        _failed(message) {
            this._stopTimer();
            this._disconnect();
            this.state = 'error';
            this._status('not running');
            this._notice(message);
            this.retryBtn.textContent = 'Retry';
            this.retryBtn.hidden = false;
        }

        // ── copying the project in ─────────────────────────────────────

        /** A fresh sandbox gets the project first, then the terminal (so `ls` sees it). */
        async _becameReady(status) {
            if (!status.copied) await this._copyIn();
            if (this.state === 'ready' && !this.ws) this._connect();
        }

        /**
         * Packs the project in Nextcloud (the person's own files, server side)
         * and sends it to the runner. Only once per fresh sandbox by itself:
         * copying again would overwrite what was changed inside it.
         */
        async _copyIn() {
            const project = this.project;
            const root = AppState.getProjectRoot();
            if (!project || !root || this.copying) return;
            this.copying = true;
            this.copyBtn.hidden = true;
            this._notice('Copying your project in…', 'copy');
            try {
                const url = (global.OC && OC.generateUrl)
                    ? OC.generateUrl('/apps/boudicacode/project-archive')
                    : '/apps/boudicacode/project-archive';
                const res = await fetch(`${url}?path=${encodeURIComponent(root)}`, {
                    headers: { requesttoken: (global.OC && OC.requestToken) || '' },
                });
                if (!res.ok) {
                    const err = await res.json().catch(() => ({}));
                    throw new Error(err.error || `Packing the project failed (${res.status}).`);
                }
                const files = parseInt(res.headers.get('X-Files') || '0', 10);
                const skipped = parseInt(res.headers.get('X-Skipped') || '0', 10);
                const tar = await blobToBase64(await res.blob());
                if (project !== this.project) return;
                await BoudicaApi.postJson('/runner/files_in', { project, tar, gzip: true });
                if (project !== this.project) return;
                this.copied = true;
                this._status('running');
                const left = skipped ? ` (${skipped} left out: .git, node_modules, backups and the like)` : '';
                this._notice(`Copied ${files} file${files === 1 ? '' : 's'} into ~/project${left}. Changes you make here are not saved to your files.`, 'copy');
                setTimeout(() => {
                    if (this.noticeEl.dataset.kind === 'copy') this._notice('');
                }, 10000);
            } catch (err) {
                if (project === this.project) {
                    this._notice(`Your project was not copied in: ${err.message}`, 'copy');
                    this.copyBtn.hidden = false;
                }
            } finally {
                this.copying = false;
            }
        }

        _queueSync(path) {
            if (!path || this.state !== 'ready' || !this.copied || !this.project) return;
            this.pendingSync.add(path);
            clearTimeout(this.syncTimer);
            this.syncTimer = setTimeout(() => this._sync(), 500);
        }

        /** Sends the queued files (their saved content) into ~/project. */
        async _sync() {
            const project = this.project;
            if (this.copying || this.syncing) {           // after the copy in / the previous send
                this.syncTimer = setTimeout(() => this._sync(), 1000);
                return;
            }
            const paths = [...this.pendingSync];
            this.pendingSync.clear();
            if (!paths.length || !project || this.state !== 'ready') return;
            this.syncing = true;
            try {
                const files = [];
                for (const path of paths) {
                    let content = AppState.getOpenFilePaths().includes(path) ? AppState.getOpenFileContent(path) : null;
                    if (content === null || content === undefined) {
                        try { content = await this.davClient.readFile(path); } catch (err) { content = null; }
                    }
                    if (typeof content === 'string') files.push({ path, content });
                }
                const { bytes, skipped } = tarOf(files);
                const sent = files.filter((f) => !skipped.includes(f.path)).map((f) => f.path);
                if (!sent.length || project !== this.project) return;
                await BoudicaApi.postJson('/runner/files_in', { project, tar: await blobToBase64(bytes), gzip: false });
                if (project !== this.project) return;
                const names = sent.length === 1 ? sent[0] : `${sent.length} files`;
                this._notice(`Saved ${names} into the test environment too.`, 'sync');
                clearTimeout(this.syncNoticeTimer);
                this.syncNoticeTimer = setTimeout(() => {
                    if (this.noticeEl.dataset.kind === 'sync') this._notice('');
                }, 4000);
            } catch (err) {
                if (project === this.project) this._notice(`Saved in your files, but not in the test environment: ${err.message}`, 'sync');
            } finally {
                this.syncing = false;
            }
        }

        /** The last command's output (or the selection) -> waiting in the chat to go with the next message. */
        _fixThis() {
            const chat = BoudicaCode.chatPanel;
            if (!this.term || !chat) return;
            const selected = (this.term.getSelection() || '').replace(/\s+$/, '');
            const lines = selected ? selected.split('\n') : lastCommandOutput(bufferLines(this.term));
            if (!lines.some((l) => l.trim())) {
                this._notice('Nothing to send yet: run a command first, or select the output you mean.', 'fix');
                return;
            }
            const out = forBoudica(lines);
            chat.attachTerminalOutput({ text: out.text, lines: out.lines, selected: !!selected }, { send: true });
            this._notice('');
        }

        /** What changed in the sandbox -> a review card in the chat (nothing saved here). */
        async _copyBack() {
            const project = this.project;
            const chat = BoudicaCode.chatPanel;
            if (!project || !chat || this.copyBackBtn.disabled) return;
            this.copyBackBtn.disabled = true;
            const label = this.copyBackBtn.textContent;
            this.copyBackBtn.textContent = 'Reading changes…';
            try {
                const result = await BoudicaApi.postJson('/runner/files_out', { project });
                if (project !== this.project) return;
                const n = await chat.showTestEnvironmentChanges(result);
                this._notice(n ? `${n === 1 ? '1 changed file is' : `${n} changed files are`} in the chat for review. Nothing is saved until you apply.` : 'No changes to copy back (see the chat).', 'copy');
            } catch (err) {
                this._notice(`Couldn't read the changes: ${err.message}`, 'copy');
            } finally {
                this.copyBackBtn.disabled = false;
                this.copyBackBtn.textContent = label;
            }
        }

        // ── the terminal itself ────────────────────────────────────────

        _ensureTerm() {
            if (this.term) return;
            this.term = new global.Terminal({
                cursorBlink: true,
                fontSize: 13,
                fontFamily: 'Menlo, Consolas, "DejaVu Sans Mono", monospace',
                scrollback: 5000,
                theme: { background: '#1e1e1e', foreground: '#d4d4d4' },
            });
            this.fit = new global.FitAddon.FitAddon();
            this.term.loadAddon(this.fit);
            this.term.open(this.screenEl);
            this.term.onData((d) => this._send({ t: 'i', d }));
            this.term.onResize(({ cols, rows }) => this._send({ t: 'r', c: cols, r: rows }));
        }

        async _connect() {
            const project = this.project;
            if (!project || this.connecting) return;
            this.connecting = true;
            this.reconnectBtn.hidden = true;
            this._disconnect();
            this._ensureTerm();
            try {
                const { ticket } = await BoudicaApi.postJson('/runner/ticket', { project });
                if (project !== this.project) return;
                const ws = new WebSocket(wsUrl(ticket));
                ws.binaryType = 'arraybuffer';
                this.ws = ws;
                ws.onopen = () => {
                    if (this.noticeEl.dataset.kind === 'ended') this._notice('');   // "The shell ended."
                    this._fit();
                    this._send({ t: 'r', c: this.term.cols, r: this.term.rows });
                    this.term.focus();
                };
                ws.onmessage = (ev) => {
                    if (typeof ev.data !== 'string') {
                        this.term.write(new Uint8Array(ev.data));
                        return;
                    }
                    let m;
                    try { m = JSON.parse(ev.data); } catch (e) { return; }
                    if (m.t === 'warn') this._idleWarning(m.seconds);
                    else if (m.t === 'closed') this._shellEnded(m.reason);
                };
                ws.onclose = () => {
                    if (this.ws !== ws) return;    // replaced or closed on purpose
                    this.ws = null;
                    if (this.state === 'ready') this._shellEnded('The terminal connection was lost.');
                };
            } catch (err) {
                if (project === this.project) {
                    this._notice(`Could not connect the terminal: ${err.message}`);
                    this.reconnectBtn.hidden = false;
                }
            } finally {
                this.connecting = false;
            }
        }

        /**
         * The shell or its connection ended; the sandbox may still be there. The
         * runner says "closed" before it deletes a sandbox, so ask a moment later
         * (an immediate /status still saw it as ready, 12-04).
         */
        _shellEnded(reason) {
            const ws = this.ws;
            this.ws = null;
            if (ws) ws.close();
            this.endedReason = reason || 'The terminal closed.';
            this._notice(this.endedReason, 'ended');
            this._schedule(2000);
        }

        _disconnect() {
            const ws = this.ws;
            this.ws = null;
            if (ws) ws.close();
        }

        _send(msg) {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
        }

        _fit() {
            if (!this.fit || this.mountEl.hidden) return;
            try { this.fit.fit(); } catch (e) { /* not laid out yet */ }
        }

        // ── small view helpers ─────────────────────────────────────────

        _show() {
            this.mountEl.hidden = false;
            this._ensureTerm();
            requestAnimationFrame(() => this._fit());
        }

        _status(text) {
            this.statusEl.textContent = text;
            if (this.button) this.button.classList.toggle('is-active', this.state === 'ready');
            this.copyBackBtn.hidden = !(this.state === 'ready' && this.copied);
            this.fixBtn.hidden = this.state !== 'ready';
        }

        _notice(text, kind = '') {
            this.noticeTextEl.textContent = text;
            this.noticeEl.dataset.kind = text ? kind : '';
            this.noticeEl.hidden = !text;
            if (!text) this.keepBtn.hidden = true;
        }

        /** Drag the top edge to resize; the height is remembered. */
        _wireResize(handle) {
            let startY = 0;
            let startH = 0;
            const move = (e) => {
                const max = Math.max(MIN_HEIGHT, this.mountEl.parentElement.clientHeight - 120);
                const h = Math.min(max, Math.max(MIN_HEIGHT, startH + (startY - e.clientY)));
                this.mountEl.style.height = `${h}px`;
                this._fit();
            };
            const up = () => {
                global.removeEventListener('mousemove', move);
                global.removeEventListener('mouseup', up);
                document.body.style.userSelect = '';
                localStorage.setItem(HEIGHT_KEY, String(parseInt(this.mountEl.style.height, 10) || ''));
            };
            handle.addEventListener('mousedown', (e) => {
                startY = e.clientY;
                startH = this.mountEl.getBoundingClientRect().height;
                document.body.style.userSelect = 'none';
                global.addEventListener('mousemove', move);
                global.addEventListener('mouseup', up);
                e.preventDefault();
            });
        }
    }

    BoudicaCode.TerminalPanel = TerminalPanel;
})(window);
