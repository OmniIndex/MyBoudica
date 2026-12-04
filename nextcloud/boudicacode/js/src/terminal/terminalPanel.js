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

            this.mountEl.querySelector('[data-action="close"]').addEventListener('click', () => this.close());
            this.keepBtn.addEventListener('click', () => this._keep());
            this.retryBtn.addEventListener('click', () => this.open());
            this.reconnectBtn.addEventListener('click', () => this._connect());
            this.copyBtn.addEventListener('click', () => this._copyIn());
            this._wireResize(this.mountEl.querySelector('[data-role="resize"]'));

            const stored = parseInt(localStorage.getItem(HEIGHT_KEY) || '', 10);
            if (stored >= MIN_HEIGHT) this.mountEl.style.height = `${stored}px`;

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
