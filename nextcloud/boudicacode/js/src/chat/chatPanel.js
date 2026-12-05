/**
 * chatPanel.js
 *
 * Right panel: chat + slash-commands. Classic script — see eventBus.js
 * for load-order rationale. Must load after eventBus.js, state.js,
 * webdavClient.js, boudicaApi.js, promptBuilder.js, projectScaffolder.js.
 *
 * Everything here runs client-side: prompts are built locally
 * (promptBuilder.js), sent straight to Boudica from the browser
 * (boudicaApi.js — see its docblock for why there's no PHP proxy),
 * and file writes go through the same WebDavClient the file tree and
 * editor already use. There is no more /api/command or /api/chat call
 * — those PHP-side placeholders were removed once boudicaApi.js
 * revealed the real production integration talks to Boudica directly.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const { bus, EVENTS, AppState, BoudicaApi, PromptBuilder, ProjectScaffolder, ProjectMemory, MemoryPanel, HandoffDialog, IntentRouter, ProposalCard, FileSearch, ProjectIndex, Planner, PlanCard, DocsWriter, Suggestions } = BoudicaCode;

    // A question in a project with more files than this that hasn't been
    // read yet (projectIndex.js) offers "Read the project".
    const INDEX_HINT_MIN_FILES = 12;

    // How much of the session "Save for next time" gives the model: the
    // latest messages, newest kept when it has to cut.
    const HANDOFF_MAX_MESSAGES = 40;
    const HANDOFF_MAX_CHARS = 12000;

    const EXTENSION_TO_STACK = {
        cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', hpp: 'cpp',
        py: 'python',
        js: 'nodejs', jsx: 'nodejs',
        ts: 'typescript', tsx: 'typescript',
        java: 'java',
        sh: 'bash',
        bat: 'batch', cmd: 'batch',
    };

    // Where a freshly-scaffolded project's "main" file lives per stack (see
    // projectScaffolder.js). Used as the default target for a free-text
    // "create/build me an app that..." with no file open and no explicit
    // path in the message. cpp/python don't scaffold a starter file, so a
    // request there becomes a genuine create; nodejs/typescript/java/bash/
    // batch DO ship a Hello-World stub at these paths, so it becomes an
    // edit that fills the stub in — which is the more useful behavior
    // either way.
    const DEFAULT_ENTRY_FILE = {
        cpp: 'src/main.cpp',
        python: 'main.py',
        nodejs: 'src/index.js',
        typescript: 'src/index.ts',
        java: 'src/main/java/com/example/App.java',
        bash: 'src/main.sh',
        batch: 'src/main.bat',
    };

    // Ported from parse_create_request()'s heuristic filepath matcher.
    const FILEPATH_RE = /(?:src\/|\.?\/?[\w-]+\/)*[\w-]+\.\w+/;

    // buildEditPrompt() (promptBuilder.js) inlines the ENTIRE current file
    // (with line numbers) into the prompt and asks for the entire updated
    // file back — no tokenizer here to estimate an exact budget, but "the
    // whole file round-trips through one prompt+response" stops being
    // sensible well before any hard token limit for a file this size
    // anyway. Sized for what this app targets (small scripts), not big
    // generated files — see _runEdit()'s guard.
    const MAX_EDIT_LINES = 800;
    const MAX_EDIT_CHARS = 40000;

    function extractFilePath(text) {
        const match = text.match(FILEPATH_RE);
        return match ? match[0] : null;
    }

    function dirname(path) {
        const idx = path.lastIndexOf('/');
        return idx === -1 ? '' : path.slice(0, idx);
    }

    function basename(path) {
        const idx = path.lastIndexOf('/');
        return idx === -1 ? path : path.slice(idx + 1);
    }

    /**
     * A whole-file reply that is plainly only part of the file (12-04: a
     * 13-line main.cpp came back as its one fixed line, after the server's
     * reasoning-budget retry, and Apply saved that over the file). Less than
     * half the lines of a file of 6 lines or more is never offered as its new
     * version: to remove most of a file, the person does it in the editor.
     * @returns {string} why it was refused, or '' when it looks whole
     */
    function partOfFile(before, after) {
        const b = String(before || '').replace(/\n+$/, '').split('\n').length;
        const a = String(after || '').replace(/\n+$/, '').split('\n').length;
        if (b < 6 || a >= b / 2) return '';
        return `Boudica sent back only part of the file (${a} of ${b} lines), so it was not offered. Try again; ` +
            `to remove most of a file, do it in the editor`;
    }

    function ensureTrailingNewline(text) {
        return text.endsWith('\n') ? text : text + '\n';
    }

    class ChatPanel {
        constructor(mountEl, davClient) {
            this.mountEl = mountEl;
            this.davClient = davClient; // rooted at the CURRENT project (kept in sync by main.js)
            // Set for the duration of one _handleSubmit() call so a Boudica
            // request (chat/create/edit) can be cancelled mid-flight — see
            // _setBusy()/the Stop button in _renderShell(). A submit may
            // make more than one sequential BoudicaApi.send() call (e.g.
            // clarify -> edit); one controller per submit covers all of them.
            this._activeController = null;
            this._onCompileResult = this._onCompileResult.bind(this);
            bus.on(EVENTS.COMPILE_RESULT, this._onCompileResult);

            // App-wide error surface. Previously EVENTS.ERROR only ever
            // reached the status bar (main.js's wireStatusBar) — a 22px
            // strip at the very bottom, easy to miss entirely, which is
            // exactly what happened with "Open a file before running a
            // compile check": it fired, updated the status bar, and
            // otherwise looked like nothing happened. `silent: true` skips
            // errors chatPanel already displayed inline itself (e.g.
            // updating an existing pending bubble reads better than a
            // second, separate message repeating the same thing).
            this._onGlobalError = this._onGlobalError.bind(this);
            bus.on(EVENTS.ERROR, this._onGlobalError);

            // Project memory: show where this person left the project last
            // time whenever a project is opened (see _showLastTime).
            bus.on(EVENTS.PROJECT_SELECTED, () => this._showLastTime());

            // The project's file list (given to intent.js) is read once and
            // kept until files are added, removed or renamed.
            this._fileListCache = null;
            const dropFileList = () => { this._fileListCache = null; };
            for (const ev of [EVENTS.PROJECT_SELECTED, EVENTS.FILE_CREATED, EVENTS.FILE_DELETED, EVENTS.FILE_RENAMED]) bus.on(ev, dropFileList);

            // The project index (projectIndex.js): read once per project, kept
            // until it is updated. Every update runs through one chain, so two
            // never write .boudica/index.json at the same time.
            this._indexCache = null;
            this._indexChain = Promise.resolve();
            bus.on(EVENTS.PROJECT_SELECTED, () => { this._indexCache = null; });
        }

        _onGlobalError(event) {
            if (event.detail.silent || !this.logEl) return; // logEl not built yet if this fires before init()
            this._appendMessage('bot', event.detail.message, false, 'error');
        }

        init() {
            this._renderShell();
            this._ensureBoudicaSession().then(() => this._showLastTime());
        }

        /** Fire the auto-signup (see boudicaAuth.js) as soon as the panel loads, and let the person know either way — rather than waiting for their first message to discover it silently failed. */
        async _ensureBoudicaSession() {
            if (!BoudicaCode.BoudicaAuth) return;
            const session = await BoudicaCode.BoudicaAuth.ensureSession();
            if (session && session.email) {
                this._appendMessage('bot', `Connected to Boudica as ${session.email}.`, false, 'success');
            } else if (!localStorage.getItem('boudica_api_key')) {
                this._appendMessage(
                    'bot',
                    "Couldn't auto-connect to Boudica. Set a key manually with /boudica-key <your key>, or check the console for details.",
                    false,
                    'error'
                );
            }
        }

        _renderShell() {
            this.mountEl.innerHTML = `
                <div class="bc-chat">
                    <div class="bc-chat__tools">
                        <button type="button" data-action="memory" title="Your rules, facts and outstanding items for this project">Project memory</button>
                        <button type="button" data-action="save" title="Save where you got to, so next time starts from here">Save for next time</button>
                        <button type="button" data-action="index" title="Boudica reads every file once and notes what it is for, so it can answer about, plan in and document the whole project">Read project</button>
                    </div>
                    <div class="bc-chat__log" data-role="log"></div>
                    <form class="bc-chat__form" data-role="form">
                        <div class="bc-chat__attachment" data-role="attachment" hidden>
                            <span data-role="attachment-label"></span>
                            <button type="button" data-action="drop-attachment" title="Don't send the terminal output">×</button>
                        </div>
                        <textarea data-role="input" rows="4"
                               placeholder="Ask a question, or ask for a change or a new file. You check every change before it is saved.&#10;(Enter to send, Shift+Enter for a new line)"></textarea>
                        <div class="bc-chat__form-actions">
                            <button type="button" data-role="stop" class="bc-chat__stop-btn" hidden>Stop</button>
                            <button type="submit" data-role="send">Send</button>
                        </div>
                    </form>
                </div>
            `;
            this.logEl = this.mountEl.querySelector('[data-role="log"]');
            this.inputEl = this.mountEl.querySelector('[data-role="input"]');
            this.sendBtn = this.mountEl.querySelector('[data-role="send"]');
            this.stopBtn = this.mountEl.querySelector('[data-role="stop"]');
            this.attachmentEl = this.mountEl.querySelector('[data-role="attachment"]');
            this.attachment = null;   // terminal output waiting to go with the next message (Fix this)
            this.mountEl.querySelector('[data-action="drop-attachment"]').addEventListener('click', () => this.attachTerminalOutput(null));
            // Output from one project's terminal never goes with another project's request.
            bus.on(EVENTS.PROJECT_SELECTED, () => this.attachTerminalOutput(null));

            this.stopBtn.addEventListener('click', () => this._activeController?.abort());
            this.mountEl.querySelector('[data-action="memory"]').addEventListener('click', () => this._cmdMemory());
            this.mountEl.querySelector('[data-action="save"]').addEventListener('click', () => {
                if (this._activeController) return;
                this._runWithLifecycle(() => this._cmdSave()).catch((err) => this._appendMessage('bot', err.message, false, 'error'));
            });

            this.mountEl.querySelector('[data-action="index"]').addEventListener('click', () => this._startIndex());

            this.mountEl.querySelector('[data-role="form"]').addEventListener('submit', (e) => {
                e.preventDefault();
                if (this._activeController) return; // a request is already in flight — use Stop, not another Send
                const text = this.inputEl.value.trim();
                if (!text) return;
                this.inputEl.value = '';
                this._handleSubmit(text);
            });

            // Enter sends; Shift+Enter (or any other modifier) inserts a
            // real newline, since the box is multiline now.
            this.inputEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    if (this._activeController) return;
                    const text = this.inputEl.value.trim();
                    if (!text) return;
                    this.inputEl.value = '';
                    this._handleSubmit(text);
                }
            });
        }

        /** Toggles the Send/Stop pair and disables input for the duration of one in-flight request. */
        _setBusy(busy) {
            if (this.sendBtn) this.sendBtn.disabled = busy;
            if (this.inputEl) this.inputEl.disabled = busy;
            if (this.stopBtn) this.stopBtn.hidden = !busy;
        }

        /**
         * Shared by every catch block downstream of a BoudicaApi.send()
         * call — distinguishes "the person hit Stop" (AbortError, expected,
         * not a failure) from a genuine error, so cancelling a request
         * doesn't read as though something broke.
         * @returns {{text: string, tone: 'warning'|'error'}}
         */
        _describeError(err, context) {
            if (err && err.name === 'AbortError') {
                return { text: 'Cancelled.', tone: 'warning' };
            }
            return { text: `${context}: ${err.message}`, tone: 'error' };
        }

        /**
         * @param {boolean} [pending] - true for an in-progress placeholder ("On it…", "Asking Boudica to…") — pulses via CSS until _setMessage() marks it settled.
         * @param {'neutral'|'success'|'error'|'warning'} [tone] - color-codes the bubble so success/failure/caution are scannable at a glance, not just readable.
         */
        _appendMessage(role, text, pending = false, tone = 'neutral') {
            const div = document.createElement('div');
            div.className = `bc-chat__message bc-chat__message--${role}`;
            div.textContent = text;
            div.classList.toggle('bc-chat__message--pending', pending);
            if (role === 'bot' && tone !== 'neutral') {
                div.classList.add(`bc-chat__message--${tone}`);
            }
            this.logEl.appendChild(div);
            this.logEl.scrollTop = this.logEl.scrollHeight;
            return div;
        }

        /** Updates an existing bubble's text, pending (pulsing), and tone together, so none of the three can drift out of sync. */
        _setMessage(bubble, text, pending = false, tone = 'neutral') {
            bubble.textContent = text;
            bubble.classList.toggle('bc-chat__message--pending', pending);
            bubble.classList.remove('bc-chat__message--success', 'bc-chat__message--error', 'bc-chat__message--warning');
            if (tone !== 'neutral') {
                bubble.classList.add(`bc-chat__message--${tone}`);
            }
            this.logEl.scrollTop = this.logEl.scrollHeight;
        }

        /**
         * Like _setMessage, but for a genuine failure — appends an inline
         * Retry action to the SAME bubble rather than requiring the person
         * to retype the whole request. `retryFn` is expected to be
         * `() => this._runWithLifecycle(() => <the original call again>)`
         * — re-running just the failed action, not the whole submit (which
         * would re-append a new "user said X" bubble above it).
         */
        _setMessageWithRetry(bubble, text, tone, retryFn) {
            bubble.textContent = '';
            bubble.classList.remove('bc-chat__message--pending', 'bc-chat__message--success', 'bc-chat__message--error', 'bc-chat__message--warning');
            if (tone !== 'neutral') {
                bubble.classList.add(`bc-chat__message--${tone}`);
            }
            bubble.appendChild(document.createTextNode(text));

            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'bc-chat__retry-btn';
            retryBtn.textContent = 'Retry';
            retryBtn.addEventListener('click', () => {
                retryBtn.remove();
                this._setMessage(bubble, 'Retrying…', true);
                retryFn();
            });
            bubble.appendChild(retryBtn);

            this.logEl.scrollTop = this.logEl.scrollHeight;
        }

        _onCompileResult(event) {
            const { path, success, output } = event.detail;
            const icon = success ? '✅' : '❌';
            this._appendMessage('bot', `${icon} Compile check — ${path}\n${output}`, false, success ? 'success' : 'error');
        }

        /**
         * Wraps one async action with the busy/cancel lifecycle (a fresh
         * AbortController, Send/Stop toggled for the duration) that used
         * to live directly in _handleSubmit(). Pulled out so a Retry
         * button (see _setMessageWithRetry) can re-run just the ONE failed
         * action through the same lifecycle, without going through
         * _handleSubmit() itself and re-appending a new user-message bubble.
         */
        async _runWithLifecycle(taskFn) {
            BoudicaApi.takeAuditIds();   // a proposal only names requests made for it
            this._activeController = new AbortController();
            this._setBusy(true);
            try {
                await taskFn();
            } finally {
                this._activeController = null;
                this._setBusy(false);
            }
        }

        async _handleSubmit(text) {
            const userBubble = this._appendMessage('user', text);
            bus.emit(EVENTS.CHAT_MESSAGE_SENT, { text });
            // Terminal output goes with the next free-text message (a /command keeps it waiting).
            let terminal = null;
            if (!text.startsWith('/') && this.attachment) {
                terminal = this.attachment.text;
                this._showAttached(userBubble, this.attachment);
                this.attachTerminalOutput(null);
            }

            try {
                await this._runWithLifecycle(() =>
                    text.startsWith('/') ? this._handleCommand(text) : this._handleFreeText(text, terminal)
                );
            } catch (err) {
                const { text: msg, tone } = this._describeError(err, 'Error');
                this._appendMessage('bot', msg, false, tone);
                if (tone !== 'warning') {
                    bus.emit(EVENTS.ERROR, { message: 'Chat/command failed', error: err, silent: true });
                }
            }
        }

        _parseCommand(text) {
            const [cmdRaw, ...rest] = text.slice(1).split(' ');
            return { command: (cmdRaw || '').toLowerCase(), argsRaw: rest.join(' ').trim() };
        }

        /**
         * Recognized slash-commands:
         *   /new <name> [stack]        scaffold a brand-new project (cpp,
         *                              python, nodejs, typescript, java,
         *                              bash, batch) and switch into it
         *   /create <path> <descr>     ask Boudica to write a new file
         *                              (shown for review, saved on Apply)
         *   /edit <change description> ask Boudica to change the file open
         *                              in the editor (shown for review)
         *   /restore <path> [N]        undo an AI edit — restores the Nth
         *                              most recent backup (default: 1,
         *                              the latest). See _backupFile().
         *   /status                    quick project summary
         *   /memory                    your rules, facts and outstanding
         *                              items for this project
         *   /save                      save where you got to for next time
         *   /remember <rule>           add a rule for this project
         *   /fact <fact>               add a fact about this project
         *   /boudica-key <key>         manual override for your Boudica API
         *                              key (rarely needed — see
         *                              boudicaAuth.js; auto-signup using
         *                              your Nextcloud identity is tried first)
         *   /help                      list commands
         */
        async _handleCommand(text) {
            const { command, argsRaw } = this._parseCommand(text);

            switch (command) {
                case 'new':
                    return this._cmdNew(argsRaw);
                case 'create':
                    return this._cmdCreate(argsRaw);
                case 'edit':
                    return this._cmdEdit(argsRaw);
                case 'restore':
                    return this._cmdRestore(argsRaw);
                case 'status':
                    return this._cmdStatus();
                case 'memory':
                    return this._cmdMemory();
                case 'index':
                    return this._cmdIndex();
                case 'docs':
                    if (!this._requireProject()) return;
                    return this._planDocs(argsRaw || 'Write documentation for the project.', [], null);
                case 'plan':
                    if (!this._requireProject()) return;
                    if (!argsRaw) {
                        this._appendMessage('bot', 'Usage: /plan <what you want done>: Boudica plans it file by file for you to check before anything is written.', false, 'warning');
                        return;
                    }
                    return this._planTask(argsRaw, [], argsRaw, null);
                case 'save':
                    return this._cmdSave();
                case 'remember':
                    return this._cmdRemember('rule', argsRaw);
                case 'fact':
                    return this._cmdRemember('fact', argsRaw);
                case 'boudica-key':
                    return this._cmdBoudicaKey(argsRaw);
                case 'help':
                case '':
                    this._appendMessage('bot', this._helpText());
                    return;
                default:
                    this._appendMessage('bot', `Unknown command "/${command}". ${this._helpText()}`, false, 'warning');
                    return;
            }
        }

        /**
         * Free text (no leading '/'): intent.js decides whether it is a
         * question (answered here, nothing written), a change to existing
         * files, or a new file — in any language. Changes and new files come
         * back as a review card (proposalCard.js): nothing is saved until the
         * person presses Apply. Before 2026-12-03 any message typed with a
         * file open rewrote that file, questions included.
         */
        async _handleFreeText(text, terminal = null) {
            const projectRoot = AppState.getProjectRoot();
            const bubble = this._appendMessage('bot', 'Reading your request…', true);
            if (!projectRoot) {
                const status = await this._quickStatus();
                return this._answerQuestion(text, { stack: 'general', status, bubble, terminal });
            }

            const openFile = AppState.getCurrentFilePath();
            const selection = this._selectionIn(openFile);
            const intent = await IntentRouter.classify(
                `${this._sessionKey()}:intent`,
                { message: text, openFile, selection, files: await this._projectFiles(), terminal },
                this._activeController?.signal
            );
            if (AppState.getProjectRoot() !== projectRoot) {
                this._setMessage(bubble, 'The project changed while I was reading your request. Send it again.', false, 'warning');
                return;
            }

            if (intent.intent === 'change') {
                const [isValid, error] = PromptBuilder.validateEditRequest(text);
                if (!isValid) {
                    this._setMessage(bubble, error, false, 'error');
                    return;
                }
                const instruction = PromptBuilder.cleanClarifiedResponse(intent.instruction, text);
                return this._proposeEdits(intent.files, text, instruction, bubble, terminal);
            }
            if (intent.intent === 'create') {
                return this._handleCreate(text, intent, bubble);
            }
            if (intent.intent === 'task') {
                return this._planTask(PromptBuilder.cleanClarifiedResponse(intent.instruction, text), intent.files, text, bubble, null, terminal);
            }
            if (intent.intent === 'docs') {
                return this._planDocs(PromptBuilder.cleanClarifiedResponse(intent.instruction, text), intent.files, bubble);
            }
            if (intent.noFile) {
                this._setMessage(bubble, "It sounds like you want code changed, but I couldn't tell which file. Open the file, or name it in your message, and ask again.", false, 'warning');
                return;
            }

            const path = intent.files[0] || openFile || null;
            const { stack: detectedStack } = await this._detectStack(path);
            const status = await this._quickStatus();
            return this._answerQuestion(text, {
                stack: detectedStack || 'general',
                status,
                bubble,
                path,
                selection: path && path === openFile ? selection : null,
                named: intent.files.slice(1),
                terminal,
            });
        }

        /**
         * Answers in the chat; writes nothing. Given the file the question is
         * about and the selected lines. With a file open, the answer offers
         * "Change <file> instead" in case the question was really a request.
         */
        async _answerQuestion(text, { stack, status, bubble, path = null, selection = null, named = [], terminal = null }) {
            const content = path ? await this._currentContent(path) : null;
            // The whole project is in view, not only the open file: its file
            // list, and the files that say what it is (README, build files,
            // the files the question names, main sources), within a budget.
            const files = AppState.getProjectRoot() ? await this._projectFiles() : null;
            const overview = [];
            let summaries = null;
            let ranked = [];
            if (files) {
                const index = await this._projectIndex();
                summaries = ProjectIndex.summaries(index, files);
                ranked = ProjectIndex.rank(index, files, `${text} ${path || ''}`);
                for (const p of PromptBuilder.pickOverviewFiles(files, { named, open: content !== null ? path : null, ranked })) {
                    const fileText = await this._currentContent(p);
                    if (typeof fileText === 'string' && !fileText.includes('\u0000')) overview.push({ path: p, content: fileText });
                }
            }
            const prompt = PromptBuilder.buildQuestionPrompt(stack, status, text, {
                path: content !== null ? path : undefined,
                content: content !== null ? content : undefined,
                selection: selection || undefined,
                files: files || undefined,
                overview,
                summaries: summaries || undefined,
                ranked,
                terminal: terminal || undefined,
            });
            this._setMessage(bubble, '…', true);
            try {
                const reply = await BoudicaApi.send(this._sessionKey(), prompt, {
                    temperature: 0.5,
                    maxTokens: 2048,
                    project: await this._projectContext(path ? [path] : [], text),
                    onToken: (partial) => this._setMessage(bubble, partial, true), // still pulsing — more tokens may still arrive
                    signal: this._activeController?.signal,
                });
                this._setMessage(bubble, reply || '(no response)', false);
                bus.emit(EVENTS.CHAT_MESSAGE_RECEIVED, { reply });
                const openFile = AppState.getCurrentFilePath();
                if (openFile && AppState.getProjectRoot()) this._offerChangeInstead(bubble, openFile, text, terminal);
                if (files && !Object.keys(summaries || {}).length) this._offerIndex(bubble, files);
            } catch (err) {
                const { text: msg, tone } = this._describeError(err, "Couldn't reach Boudica");
                if (tone === 'error') {
                    this._setMessageWithRetry(bubble, msg, tone, () => this._runWithLifecycle(() => this._answerQuestion(text, { stack, status, bubble, path, selection, named, terminal })));
                } else {
                    this._setMessage(bubble, msg, false, tone);
                }
                if (tone !== 'warning') {
                    bus.emit(EVENTS.ERROR, { message: 'Chat request failed', error: err, silent: true });
                }
            }
        }

        /** A small button under an answer: the same words as a change to `file`, shown for review like any other. */
        _offerChangeInstead(bubble, file, text, terminal = null) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'bc-chat__retry-btn bc-chat__instead-btn';
            button.textContent = `Change ${basename(file)} instead`;
            button.title = `Treat your message as a request to change ${file} (you see the change before anything is saved)`;
            button.addEventListener('click', () => {
                if (this._activeController) return;
                button.remove();
                const [isValid, error] = PromptBuilder.validateEditRequest(text);
                if (!isValid) {
                    this._appendMessage('bot', error, false, 'error');
                    return;
                }
                const next = this._appendMessage('bot', '', true);
                this._runWithLifecycle(() => this._proposeEdits([file], text, text, next, terminal))
                    .catch((err) => this._setMessage(next, err.message, false, 'error'));
            });
            bubble.appendChild(button);
        }

        /**
         * A new file or program. The path is the one intent.js found (or one
         * written in the message), else the stack's default entry file
         * (DEFAULT_ENTRY_FILE); when that already exists (a scaffolded stub,
         * typically) the request becomes a change that fills it in.
         */
        async _handleCreate(text, intent, bubble) {
            const explicitPath = intent.files[0] || extractFilePath(text);
            const stack = await this._resolveStack(explicitPath);
            const path = explicitPath || DEFAULT_ENTRY_FILE[stack] || 'main.txt';
            const description = PromptBuilder.cleanClarifiedResponse(intent.instruction, text);
            if (await this._existsInCurrentProject(path)) {
                return this._proposeEdits([path], text, description, bubble);
            }
            return this._routeCreate(path, description, stack, bubble);
        }

        /** Routes to _createCppPair for a .cpp/.cc/.cxx target when stack is cpp, else plain single-file _createNewFile. */
        _routeCreate(path, description, stack, bubble) {
            if (stack === 'cpp' && /\.(cpp|cc|cxx)$/i.test(path)) {
                return this._createCppPair(path, description, bubble);
            }
            return this._createNewFile(path, description, stack, bubble);
        }

        // ─── Commands ────────────────────────────────────────────────

        /** "/new <name> [stack]" — scaffold a brand-new project and switch into it. */
        async _cmdNew(argsRaw) {
            const [name, stack = 'python'] = argsRaw.split(/\s+/).filter(Boolean);

            if (!name) {
                this._appendMessage('bot', `Usage: /new <project-name> [stack]. Stacks: ${ProjectScaffolder.SUPPORTED_STACKS.join(', ')}`);
                return;
            }

            try {
                // Chat's /new always scaffolds at the top level of storage;
                // use the "+ New Project" button (editor toolbar) for a
                // folder picker if you want it somewhere else.
                const { projectRoot, fileCount } = await BoudicaCode.ProjectCreator.createProject('', name, stack);
                // Emitted before the switch attempt (not after) so the
                // project bar/file tree refresh their listings either way —
                // the project now exists on disk regardless of whether the
                // workspace actually switches into it below.
                bus.emit(EVENTS.CHAT_COMMAND_EXECUTED, { command: 'new', result: { projectRoot } });
                // setProjectRoot() confirms first if unsaved changes are
                // open elsewhere and returns false if the person declines —
                // the project is still created either way, just not entered.
                const switched = AppState.setProjectRoot(projectRoot); // triggers main.js's listener -> this.davClient.setProjectRoot + fileTree reload
                this._appendMessage(
                    'bot',
                    switched
                        ? `Created new ${stack} project "${projectRoot}" (${fileCount} files) and switched to it.`
                        : `Created new ${stack} project "${projectRoot}" (${fileCount} files). Save your current work, then switch to it from the project bar.`,
                    false,
                    'success'
                );
            } catch (err) {
                this._appendMessage('bot', err.message, false, 'error');
            }
        }

        /** "/create <path> <description...>" — generate a new file from a description. */
        async _cmdCreate(argsRaw) {
            if (!this._requireProject()) return;

            const spaceIdx = argsRaw.indexOf(' ');
            const path = spaceIdx === -1 ? argsRaw : argsRaw.slice(0, spaceIdx);
            const description = spaceIdx === -1 ? '' : argsRaw.slice(spaceIdx + 1).trim();

            if (!path || !description) {
                this._appendMessage('bot', 'Usage: /create <path/to/file.ext> <what it should do>');
                return;
            }

            if (await this._existsInCurrentProject(path)) {
                this._appendMessage('bot', `"${path}" already exists — use /edit on it instead, or pick a different name.`, false, 'warning');
                return;
            }
            const stack = await this._resolveStack(path);
            return this._routeCreate(path, description, stack);
        }

        /**
         * Shared by /create and free text — assumes `path` doesn't already
         * exist. Writes nothing: the new file comes back as a review card.
         * `bubble`, if given, is the chat message to replace.
         */
        async _createNewFile(path, description, knownStack, bubble) {
            const stack = knownStack || (await this._resolveStack(path));
            const prompt = PromptBuilder.buildCreatePrompt(stack, description);

            bubble = bubble || this._appendMessage('bot', '', true);
            this._setMessage(bubble, `Asking Boudica to write ${path}…`, true);
            try {
                const raw = await BoudicaApi.send(this._sessionKey(), prompt, {
                    temperature: 0.7,
                    maxTokens: 8192,
                    project: await this._projectContext([path], description),
                    signal: this._activeController?.signal,
                });
                const code = PromptBuilder.cleanCodeResponse(raw);
                if (!code.trim()) {
                    this._setMessage(bubble, 'Boudica returned an empty response — try rephrasing the description.', false, 'error');
                    return;
                }
                this._showProposal(bubble, {
                    title: `New file ${path}`,
                    instruction: description,
                    files: [{ path, before: null, after: ensureTrailingNewline(code) }],
                });
            } catch (err) {
                const { text: msg, tone } = this._describeError(err, `Couldn't write ${path}`);
                if (tone === 'error') {
                    this._setMessageWithRetry(bubble, msg, tone, () => this._runWithLifecycle(() => this._createNewFile(path, description, stack, bubble)));
                    return;
                }
                this._setMessage(bubble, msg, false, tone);
            }
        }

        /**
         * C++'s header/implementation pair: the header (interface) first,
         * then the .cpp written against it, so the two agree on signatures.
         * Both come back together in one review card. When the header
         * already exists it is left alone and only the .cpp is written.
         */
        async _createCppPair(cppPath, description, bubble) {
            const headerPath = cppPath.replace(/\.(cpp|cc|cxx)$/i, '.h');
            if (headerPath === cppPath || (await this._existsInCurrentProject(headerPath))) {
                return this._createNewFile(cppPath, description, 'cpp', bubble);
            }
            const headerFilename = basename(headerPath);

            bubble = bubble || this._appendMessage('bot', '', true);
            this._setMessage(bubble, `Designing the header ${headerPath}…`, true);
            try {
                const project = await this._projectContext([headerPath, cppPath], description);
                const headerRaw = await BoudicaApi.send(
                    this._sessionKey(),
                    PromptBuilder.buildHeaderPrompt('cpp', description, headerFilename),
                    { temperature: 0.5, maxTokens: 2048, signal: this._activeController?.signal, project }
                );
                const headerCode = PromptBuilder.cleanCodeResponse(headerRaw);
                if (!headerCode.trim()) {
                    this._setMessage(bubble, 'Boudica returned an empty header — try rephrasing the description.', false, 'error');
                    return;
                }

                this._setMessage(bubble, `Header ready — now writing ${cppPath} against it…`, true);
                const cppRaw = await BoudicaApi.send(
                    this._sessionKey(),
                    PromptBuilder.buildCreatePrompt('cpp', description, headerCode, headerFilename),
                    { temperature: 0.5, maxTokens: 8192, signal: this._activeController?.signal, project }
                );
                let cppCode = PromptBuilder.cleanCodeResponse(cppRaw);
                const files = [{ path: headerPath, before: null, after: ensureTrailingNewline(headerCode) }];
                if (cppCode.trim()) {
                    // The prompt names the real header file, but models still
                    // sometimes invent one from the class name; force it.
                    cppCode = PromptBuilder.normalizeLocalHeaderInclude(cppCode, headerFilename);
                    files.push({ path: cppPath, before: null, after: ensureTrailingNewline(cppCode) });
                }
                this._showProposal(bubble, {
                    title: files.length === 2 ? `New files ${headerPath} and ${cppPath}` : `New file ${headerPath}`,
                    instruction: description,
                    files,
                    note: files.length === 2 ? '' : `Boudica returned an empty implementation for ${cppPath}; only the header is here.`,
                });
            } catch (err) {
                const { text: msg, tone } = this._describeError(err, `Couldn't write ${headerPath}/${cppPath}`);
                if (tone === 'error') {
                    this._setMessageWithRetry(bubble, msg, tone, () => this._runWithLifecycle(() => this._createCppPair(cppPath, description, bubble)));
                    return;
                }
                this._setMessage(bubble, msg, false, tone);
            }
        }

        /** "/edit <description>" — rewrite the currently-open file. */
        async _cmdEdit(argsRaw) {
            if (!this._requireProject()) return;

            const currentFile = AppState.getCurrentFilePath();
            if (!currentFile) {
                this._appendMessage('bot', 'No file is open in the editor — open one first, or use /create <path> <description> for a new file.', false, 'error');
                return;
            }
            if (!argsRaw.trim()) {
                this._appendMessage('bot', 'Usage: /edit <description of the change>');
                return;
            }
            return this._runEdit(currentFile, argsRaw);
        }

        /**
         * Backs up whatever is CURRENTLY ON DISK at `path` before an AI
         * edit overwrites it — the safety net the original Python CLI had
         * (session_manager.py's file_backups table) that got dropped when
         * this app was ported and never replaced. Without this, a bad
         * Boudica edit destroys the previous version permanently unless
         * the file happened to be open in Monaco (undo) or Nextcloud's own
         * file versioning is enabled server-side.
         *
         * Backs up disk content specifically (not the possibly-unsaved
         * editor buffer used for the edit prompt) — that's what's actually
         * at risk of being lost forever; unsaved editor changes are a
         * separate, already-covered case (Monaco's own undo).
         *
         * Stored at .boudica_backups/<path>.<timestamp>, preserving the
         * original directory structure so same-named files in different
         * folders don't collide. Failure here is logged but never blocks
         * the edit — a missed backup shouldn't be worse than no edit at all.
         */
        async _backupFile(path) {
            try {
                const diskContent = await this.davClient.readFile(path);
                const backupPath = `.boudica_backups/${path}.${Date.now()}`;
                await this._ensureRemoteDir(this.davClient, dirname(backupPath));
                await this.davClient.writeFile(backupPath, diskContent, { origin: 'backup' });
                return backupPath;
            } catch (err) {
                console.warn('Boudica Code: backup failed, proceeding without one', err);
                return null;
            }
        }

        /** Lists available backups for `path`, most recent first. */
        async _listBackups(path) {
            const dir = dirname(`.boudica_backups/${path}`);
            const prefix = `${this._basenameOf(path)}.`;
            let entries;
            try {
                entries = await this.davClient.list(dir);
            } catch (err) {
                return [];
            }
            return entries
                .filter((e) => !e.isDirectory && e.name.startsWith(prefix))
                .map((e) => ({
                    name: e.name,
                    path: `${dir}/${e.name}`,
                    timestamp: Number(e.name.slice(prefix.length)) || 0,
                }))
                .sort((a, b) => b.timestamp - a.timestamp);
        }

        _basenameOf(path) {
            return path.split('/').pop();
        }

        /** "/restore <path> [N]" — restores a previous backup; defaults to the most recent (N=1). */
        async _cmdRestore(argsRaw) {
            if (!this._requireProject()) return;

            const [path, nRaw] = argsRaw.trim().split(/\s+/);
            if (!path) {
                this._appendMessage('bot', 'Usage: /restore <path> [N] — N=1 (default) is the most recent backup, 2 the one before that, etc.');
                return;
            }
            const n = Math.max(1, parseInt(nRaw, 10) || 1);

            const backups = await this._listBackups(path);
            if (backups.length === 0) {
                this._appendMessage('bot', `No backups found for ${path}. Backups are only made when Boudica edits an existing file, not on creation.`, false, 'warning');
                return;
            }
            if (n > backups.length) {
                this._appendMessage('bot', `Only ${backups.length} backup(s) exist for ${path} — try N between 1 and ${backups.length}.`, false, 'warning');
                return;
            }

            const chosen = backups[n - 1];
            try {
                const content = await this.davClient.readFile(chosen.path);
                await this.davClient.writeFile(path, content, { origin: 'restore' });
                const when = new Date(chosen.timestamp).toLocaleString();
                this._appendMessage('bot', `Restored ${path} from the backup made ${when}.`, false, 'success');

                if (AppState.getOpenFilePaths().includes(path)) {
                    bus.emit(EVENTS.FILE_EXTERNALLY_UPDATED, { path, content });
                } else {
                    bus.emit(EVENTS.FILE_OPEN_REQUESTED, { path });
                }
            } catch (err) {
                this._appendMessage('bot', `Couldn't restore ${path}: ${err.message}`, false, 'error');
            }
        }

        /**
         * /edit and the C++/stub paths: the request is first restated by a
         * short "clarify" call (free text gets its restatement from
         * intent.js instead), then proposed like any other change.
         */
        async _runEdit(targetFile, changeDescription, knownStack, bubble) {
            changeDescription = changeDescription.trim();
            bubble = bubble || this._appendMessage('bot', '', true);

            const [isValid, error] = PromptBuilder.validateEditRequest(changeDescription);
            if (!isValid) {
                this._setMessage(bubble, error, false, 'error');
                return;
            }
            const stack = knownStack || (await this._resolveStack(targetFile));
            this._setMessage(bubble, `Working out exactly what to change in ${targetFile}…`, true);
            let clarified = changeDescription;
            try {
                const clarifiedRaw = await BoudicaApi.send(
                    this._sessionKey(),
                    PromptBuilder.buildClarifyPrompt(changeDescription, stack),
                    { temperature: 0.3, maxTokens: 256, signal: this._activeController?.signal }
                );
                clarified = PromptBuilder.cleanClarifiedResponse(clarifiedRaw, changeDescription);
            } catch (err) {
                if (err && err.name === 'AbortError') throw err;
                // Restating is only a help: carry on with the person's own words.
            }
            return this._proposeEdits([targetFile], changeDescription, clarified, bubble);
        }

        /**
         * Asks Boudica for the changed version of each file (at most
         * IntentRouter.MAX_CHANGE_FILES, one call each) and shows them in one
         * review card. Writes nothing. The open file's text is the live
         * editor buffer, unsaved changes included; its selected lines are
         * named in the prompt.
         */
        async _proposeEdits(paths, originalText, instruction, bubble, terminal = null) {
            bubble = bubble || this._appendMessage('bot', '', true);
            const openFile = AppState.getCurrentFilePath();
            const files = [];
            const skipped = [];
            try {
                for (let i = 0; i < paths.length; i++) {
                    const path = paths[i];
                    this._setMessage(bubble, `Asking Boudica to change ${path}…${paths.length > 1 ? ` (${i + 1} of ${paths.length})` : ''}`, true);
                    const before = await this._currentContent(path);
                    if (before === null) {
                        skipped.push(`${path} (couldn't read it)`);
                        continue;
                    }
                    const lineCount = before.split('\n').length;
                    if (lineCount > MAX_EDIT_LINES || before.length > MAX_EDIT_CHARS) {
                        skipped.push(`${path} is ${lineCount.toLocaleString()} lines, too large for a whole-file edit — change a smaller part directly, or split the file`);
                        continue;
                    }
                    const stack = await this._resolveStack(path);
                    let code = '';
                    let partial = '';
                    for (let attempt = 0; attempt < 2; attempt++) {     // a part of the file: ask once more
                        const raw = await BoudicaApi.send(
                            this._sessionKey(),
                            PromptBuilder.buildEditPrompt(path, before, instruction, stack, {
                                selection: path === openFile ? this._selectionIn(path) : null,
                                otherFiles: paths.filter((p) => p !== path),
                                terminal: terminal || undefined,
                            }),
                            { temperature: 0.2, maxTokens: 8192, noThinking: true, signal: this._activeController?.signal,
                              project: await this._projectContext(paths, originalText) }
                        );
                        code = PromptBuilder.cleanCodeResponse(raw);
                        partial = code.trim() ? partOfFile(before, code) : '';
                        if (!partial) break;
                        this._setMessage(bubble, `Boudica sent back only part of ${path}; asking again…`, true);
                    }
                    if (!code.trim()) {
                        skipped.push(`${path} (Boudica returned nothing)`);
                        continue;
                    }
                    if (partial) {
                        skipped.push(`${path}: ${partial}`);
                        continue;
                    }
                    const after = ensureTrailingNewline(code);
                    if (after === ensureTrailingNewline(before)) {
                        skipped.push(`${path} (no changes)`);
                        continue;
                    }
                    files.push({ path, before, after });
                }
            } catch (err) {
                const { text: msg, tone } = this._describeError(err, `Couldn't change ${paths.join(', ')}`);
                if (tone === 'error') {
                    this._setMessageWithRetry(bubble, msg, tone, () => this._runWithLifecycle(() => this._proposeEdits(paths, originalText, instruction, bubble, terminal)));
                    return;
                }
                this._setMessage(bubble, msg, false, tone);
                return;
            }
            if (!files.length) {
                this._setMessage(bubble, `Nothing to change: ${skipped.join('; ')}.`, false, 'warning');
                return;
            }
            this._showProposal(bubble, {
                title: files.length === 1 ? `Proposed change to ${files[0].path}` : `Proposed changes to ${files.length} files`,
                instruction,
                files,
                note: skipped.length ? `Not changed: ${skipped.join('; ')}.` : '',
            });
        }

        /**
         * Replaces `bubble` with a review card for `files` (see
         * proposalCard.js). A single-file proposal also opens as a diff tab
         * in the editor (editorPanel.js openReview); several files open
         * there from the card's "Review in editor".
         */
        _showProposal(bubble, { title, instruction, files, note = '', refine = true, origin = 'ai', priorRequests = [] }) {
            const root = AppState.getProjectRoot();
            // Activity log: who made this change. "ai" cards name the
            // Boudica requests behind them (priorRequests: a revised card
            // keeps the original's).
            const requests = origin === 'ai' ? [...priorRequests, ...BoudicaApi.takeAuditIds()] : [];
            const card = new ProposalCard({
                title,
                instruction,
                files,
                origin,
                requests,
                onReview: (c) => this._reviewInEditor(c, root, true),
                onFinish: (c) => BoudicaCode.editorPanel && BoudicaCode.editorPanel.closeReviews(c.id),
                onApply: (c) => this._applyProposal(c, root, false),
                onDiscard: (c) => c.finish('discarded', 'Discarded. Nothing was saved.'),
                onRefine: !refine ? null : (c, request) => {
                    if (this._activeController) {
                        c.showNote('Boudica is busy with another request. Wait for it (or press Stop), then ask again.', 'warning');
                        return;
                    }
                    this._runWithLifecycle(() => this._refineProposal(c, root, request))
                        .catch((err) => this._appendMessage('bot', err.message, false, 'error'));
                },
            });
            bubble.replaceWith(card.el);
            if (note) card.showNote(note, 'neutral');
            this.logEl.scrollTop = this.logEl.scrollHeight;
            if (files.length === 1) this._reviewInEditor(card, root, false);
            return card;
        }

        /**
         * "Fix this" from the terminal (terminalPanel.js, 2026-12-04): the
         * output waits above the message box and goes with the next message,
         * through the normal route (intent.js: an answer, a change card or a
         * plan), so nothing is written without a review. Boudica never types
         * into the terminal. `null` drops it.
         * With `send`, "Fix this" goes at once (user decision 12-04: one
         * press, not Fix this + Send); while a request is still running the
         * output waits above the box instead. Whatever is typed in the box
         * stays there.
         * @param {{text: string, lines: number, selected: boolean}|null} output
         * @param {{send?: boolean}} [opts]
         */
        attachTerminalOutput(output, { send = false } = {}) {
            this.attachment = output && output.text ? output : null;
            this.attachmentEl.hidden = !this.attachment;
            if (!this.attachment) return;
            if (send && !this._activeController) {
                this._handleSubmit('Fix this');
                return;
            }
            const what = output.selected ? 'Selected terminal output' : 'Terminal output of the last command';
            this.attachmentEl.querySelector('[data-role="attachment-label"]').textContent =
                `${what} (${output.lines} line${output.lines === 1 ? '' : 's'}) goes with your message`;
            if (!this.inputEl.value.trim()) this.inputEl.value = 'Fix this';
            this.inputEl.focus();
            this.inputEl.select();
        }

        /** Under the person's message: the output that went with it, folded. */
        _showAttached(bubble, output) {
            const details = document.createElement('details');
            details.className = 'bc-chat__attached';
            const summary = document.createElement('summary');
            summary.textContent = `Terminal output (${output.lines} line${output.lines === 1 ? '' : 's'})`;
            const pre = document.createElement('pre');
            pre.textContent = output.text;
            details.append(summary, pre);
            bubble.appendChild(details);
        }

        /**
         * "Copy changes back" from the test environment (terminalPanel.js,
         * runner /files_out, 2026-12-04): what changed in the sandbox since
         * the project was copied in, as a normal review card. Each file is
         * compared with the project's current version here, so a file already
         * the same is left out (e.g. copied back before). Deleted files and
         * files that can't come back (built programs, too large) are only
         * listed: nothing is deleted here. Paths come from the sandbox, so
         * each is checked again before it can reach the card.
         * @returns {Promise<number>} files in the card (0 = nothing to copy back)
         */
        async showTestEnvironmentChanges(result) {
            const bubble = this._appendMessage('bot', 'Comparing the test environment with your files…', true);
            const safe = (p) => typeof p === 'string' && p.length > 0 && p.length < 1000 && !p.startsWith('/') &&
                !p.split('/').some((s) => s === '' || s === '.' || s === '..') && !/[\u0000-\u001f\\]/.test(p);
            const files = [];
            for (const f of [...(result.changed || []), ...(result.added || [])]) {
                if (!f || !safe(f.path) || typeof f.content !== 'string') continue;
                const before = await this._currentContent(f.path);
                if (before === f.content) continue;
                files.push({ path: f.path, before, after: f.content });
            }
            const list = (items, max = 8) => items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');
            const notes = [];
            const deleted = (result.deleted || []).filter(safe);
            if (deleted.length) notes.push(`Deleted in the test environment, not deleted here (delete them yourself if you meant to): ${list(deleted)}.`);
            const skipped = (result.skipped || []).filter((s) => s && safe(s.path)).map((s) => `${s.path} (${s.reason})`);
            const skippedMore = (result.skipped_more || 0) + Math.max(0, skipped.length - 8);
            if (skipped.length) notes.push(`Not copied back: ${skipped.slice(0, 8).join(', ')}${skippedMore ? ` and ${skippedMore} more` : ''}.`);
            if (!files.length) {
                this._setMessage(bubble, `No changes to copy back: your files already match the test environment.${notes.length ? ' ' + notes.join(' ') : ''}`, false, 'neutral');
                return 0;
            }
            this._showProposal(bubble, {
                title: files.length === 1 ? `Change from the test environment: ${files[0].path}` : `Changes from the test environment (${files.length} files)`,
                instruction: 'Made in the terminal. Nothing is saved until you apply it.',
                files,
                note: notes.join(' '),
                refine: false,
                origin: 'test_environment',
            });
            return files.length;
        }

        /** Opens each file of the card as a review tab in the editor; `all` = every file, else just the first. */
        _reviewInEditor(card, root, all) {
            const editor = BoudicaCode.editorPanel;
            if (!editor || card.state !== 'pending' || AppState.getProjectRoot() !== root) return;
            const files = all ? card.files : card.files.slice(0, 1);
            files.forEach((file, i) => {
                editor.openReview({
                    cardId: card.id,
                    file,
                    title: card.opts.title,
                    onApply: (force) => this._applyProposal(card, root, force),
                    onDiscard: () => card.finish('discarded', 'Discarded. Nothing was saved.'),
                    onEdit: () => card.refreshFile(file),
                    activate: i === 0,
                });
            });
        }

        /**
         * Saves every file in the card. Checks first that nothing changed
         * since the proposal (the editor buffer, or the file on disk, or a
         * new file that now exists): if it did, the person chooses. Existing
         * files are backed up first (/restore undoes it).
         */
        async _applyProposal(card, root, force) {
            if (AppState.getProjectRoot() !== root) {
                card.showNote(`This was proposed in another project (${root || 'home'}). Open that project to apply it.`, 'warning');
                return;
            }
            card.setBusy(true, 'Saving…');
            try {
                if (!force) {
                    const changed = [];
                    for (const f of card.files) {
                        const now = await this._currentContent(f.path);
                        if (f.before === null ? now !== null : now !== f.before) changed.push(f.path);
                    }
                    if (changed.length) {
                        const el = BoudicaCode.memoryEl;
                        card.el.scrollIntoView({ block: 'nearest' });
                        card.setBusy(false, 'Not saved yet.');
                        const why = `${changed.join(', ')} changed since this was proposed. Apply anyway replaces ${changed.length === 1 ? 'it' : 'them'} with the proposed version.`;
                        if (BoudicaCode.editorPanel) BoudicaCode.editorPanel.setReviewNote(card.id, why, true);
                        card.showNote(
                            why,
                            'warning',
                            [
                                el('button', { type: 'button', class: 'bc-proposal__apply', onclick: () => this._applyProposal(card, root, true) }, 'Apply anyway'),
                                el('button', { type: 'button', onclick: () => card.finish('discarded', 'Discarded. Nothing was saved.') }, 'Discard'),
                                el('button', { type: 'button', onclick: () => this._reviewInEditor(card, root, true) }, 'Review in editor'),
                            ]
                        );
                        return;
                    }
                }
                const restorable = [];
                for (const f of card.files) {
                    const existed = await this._existsInCurrentProject(f.path);
                    if (existed) {
                        await this._backupFile(f.path);
                        restorable.push(f.path);
                    } else {
                        await this._ensureRemoteDir(this.davClient, dirname(f.path));
                    }
                    await this.davClient.writeFile(f.path, f.after, { origin: card.opts.origin || 'ai', requests: card.opts.requests || [] });
                    bus.emit(EVENTS.CHAT_COMMAND_EXECUTED, { command: existed ? 'edit' : 'create', result: { path: f.path } });
                    if (AppState.getOpenFilePaths().includes(f.path)) {
                        bus.emit(EVENTS.FILE_EXTERNALLY_UPDATED, { path: f.path, content: f.after });
                    }
                }
                this._fileListCache = null;
                this._reindexInBackground(card.files.map((f) => f.path));
                // The review tabs close (finish -> onFinish); show the saved result in its normal tab.
                const first = card.files[0].path;
                const n = card.files.length;
                card.finish('applied',
                    `Saved ${n === 1 ? card.files[0].path : `${n} files`}.` +
                    (restorable.length ? ` To undo: /restore ${restorable[0]}${restorable.length > 1 ? ' (and the same for the others)' : ''}.` : ''),
                    'success');
                bus.emit(EVENTS.FILE_OPEN_REQUESTED, { path: first });
                this._suggestNext(card.files, root);
            } catch (err) {
                card.setBusy(false, 'Not saved yet.');
                card.showNote(`Couldn't save: ${err.message}. Apply tries every file again.`, 'error');
                if (BoudicaCode.editorPanel) BoudicaCode.editorPanel.setReviewNote(card.id, `Couldn't save: ${err.message}. Apply tries again.`, false);
            }
        }

        /** "Ask for changes": each file revised from its proposed version; a new card replaces the old one. */
        async _refineProposal(card, root, request) {
            if (AppState.getProjectRoot() !== root) {
                card.showNote(`This was proposed in another project (${root || 'home'}). Open that project to change it.`, 'warning');
                return;
            }
            this._appendMessage('user', request);
            const bubble = this._appendMessage('bot', 'Revising the proposal…', true);
            const paths = card.files.map((f) => f.path);
            const files = [];
            try {
                for (const f of card.files) {
                    const stack = await this._resolveStack(f.path);
                    const raw = await BoudicaApi.send(
                        this._sessionKey(),
                        PromptBuilder.buildEditPrompt(f.path, f.after, request, stack, { otherFiles: paths.filter((p) => p !== f.path) }),
                        { temperature: 0.2, maxTokens: 8192, noThinking: true, signal: this._activeController?.signal,
                          project: await this._projectContext(paths, request) }
                    );
                    const code = PromptBuilder.cleanCodeResponse(raw);
                    const partial = code.trim() ? partOfFile(f.after, code) : '';
                    if (partial) throw new Error(`${f.path}: ${partial}`);
                    files.push({ path: f.path, before: f.before, after: code.trim() ? ensureTrailingNewline(code) : f.after });
                }
            } catch (err) {
                const { text: msg, tone } = this._describeError(err, "Couldn't revise it");
                this._setMessage(bubble, `${msg}. The proposal above is unchanged.`, false, tone);
                return;
            }
            card.finish('replaced', 'Replaced by the revised version below.');
            this._showProposal(bubble, {
                title: card.opts.title,
                instruction: card.opts.instruction ? `${card.opts.instruction} Then: ${request}` : request,
                files,
                priorRequests: card.opts.requests || [],
            });
        }

        // ─── Plan -> check -> do (step 4, planner.js) and docs (step 5, docsWriter.js) ───

        /** Files worth reading whole for a plan or a document: their contents, binary files left out. */
        async _readFiles(paths) {
            const out = [];
            for (const p of paths) {
                const content = await this._currentContent(p);
                if (content !== null && !content.includes('\u0000')) out.push({ path: p, content });
            }
            return out;
        }

        /** The plan for `request` as a plan card (Planner): nothing is written before Go, nothing saved before Apply. */
        async _planTask(request, named, originalText, bubble, previous = null, terminal = null) {
            bubble = bubble || this._appendMessage('bot', '', true);
            const root = AppState.getProjectRoot();
            this._setMessage(bubble, 'Planning the work…', true);
            let plan;
            let stack;
            try {
                const files = await this._projectFiles();
                const index = await this._projectIndex();
                const ranked = ProjectIndex.rank(index, files, request);
                stack = await this._resolveStack(named[0] || null);
                const read = await this._readFiles(PromptBuilder.pickOverviewFiles(files, { named, ranked }).slice(0, 6));
                const asked = previous ? `${request}\n\nThe previous plan was:\n${previous}` : request;
                const raw = await BoudicaApi.send(
                    `${this._sessionKey()}:plan`,
                    Planner.buildPlanPrompt({ stack, request: asked, files, summaries: ProjectIndex.summaries(index, files), ranked, read, terminal: terminal || '' }),
                    { temperature: 0.2, maxTokens: 2000, signal: this._activeController?.signal,
                      project: await this._projectContext(named, originalText) }
                );
                plan = Planner.parsePlan(raw, { files });
            } catch (err) {
                const { text: msg, tone } = this._describeError(err, "Couldn't plan it");
                if (tone === 'error') {
                    this._setMessageWithRetry(bubble, msg, tone, () => this._runWithLifecycle(() => this._planTask(request, named, originalText, bubble, previous, terminal)));
                } else {
                    this._setMessage(bubble, msg, false, tone);
                }
                return;
            }
            if (AppState.getProjectRoot() !== root) {
                this._setMessage(bubble, 'The project changed while Boudica was planning. Ask again.', false, 'warning');
                return;
            }
            if (plan.unreadable || !plan.steps.length) {
                this._setMessageWithRetry(bubble, "Boudica didn't return a plan it could use. Try again, or say which files should change.", 'warning',
                    () => this._runWithLifecycle(() => this._planTask(request, named, originalText, bubble, previous, terminal)));
                return;
            }
            const notes = [];
            if (plan.note) notes.push(plan.note);
            if (plan.cut) notes.push(`The plan had ${plan.cut} more step${plan.cut === 1 ? '' : 's'} than shown; do these first, then ask for the rest.`);
            if (plan.dropped.length) notes.push(`Left out (not a usable path inside the project): ${plan.dropped.join(', ')}.`);
            const steps = plan.steps.map((s, i) => ({ ...s, ticked: i < Planner.MAX_RUN_STEPS }));
            this._showPlan(bubble, {
                title: 'Plan',
                request,
                steps,
                note: notes.join(' '),
                onRefine: (card, change) => {
                    this._appendMessage('user', change);
                    const before = card.rows.filter((r) => r.path).map((r) => `- ${r.path}: ${r.what}`).join('\n');
                    card.finish('replaced', 'Replaced by the new plan below.');
                    return this._planTask(`${request}\nChanges to the plan: ${change}`, named, change, null, before);
                },
                writeOne: async ({ row, current, written, steps: all }) => {
                    const raw = await BoudicaApi.send(
                        this._sessionKey(),
                        Planner.buildStepPrompt({ stack, request, step: { action: row.action, path: row.path, what: row.what }, steps: all, written, current }),
                        { temperature: 0.2, maxTokens: 8192, noThinking: typeof current === 'string', signal: this._activeController?.signal,
                          project: await this._projectContext([row.path], request) }
                    );
                    const code = PromptBuilder.cleanCodeResponse(raw);
                    const partial = typeof current === 'string' && code.trim() ? partOfFile(current, code) : '';
                    if (partial) throw new Error(partial);
                    return code;
                },
            });
        }

        /** Documentation: the documents from the project's folders (DocsWriter.planDocs) as a plan card. */
        async _planDocs(request, scope, bubble) {
            bubble = bubble || this._appendMessage('bot', '', true);
            this._setMessage(bubble, 'Looking at how the project is laid out…', true);
            const files = await this._projectFiles();
            const index = await this._projectIndex();
            const docs = DocsWriter.planDocs(files, { scope });
            const max = Planner.MAX_RUN_STEPS;
            // Too many to write at once: the README and ARCHITECTURE stay ticked, the smallest modules wait.
            const keep = new Set(docs.filter((d) => d.kind !== 'module').map((d) => d.path));
            for (const d of docs.filter((x) => x.kind === 'module')) if (keep.size < max) keep.add(d.path);
            const notes = [];
            const cov = ProjectIndex.coverage(index, files);
            if (cov.indexable > INDEX_HINT_MIN_FILES && cov.indexed < cov.indexable / 2) {
                notes.push(`Boudica hasn't read most of this project yet (${cov.indexed} of ${cov.indexable} files). The documents will be better after Read project.`);
            }
            if (keep.size < docs.length) notes.push(`At most ${max} documents at a time: the others are unticked, for a second round.`);
            const card = this._showPlan(bubble, {
                title: 'Documentation plan',
                request,
                steps: docs.map((d) => ({ ...d, ticked: keep.has(d.path) })),
                note: notes.join(' '),
                writeOne: async ({ row, current, written }) => {
                    const doc = DocsWriter.docFor(row.path, row.what);
                    const now = await this._projectFiles();
                    const idx = await this._projectIndex();
                    const ranked = ProjectIndex.rank(idx, now, `${doc.folder || ''} ${row.what}`);
                    const read = await this._readFiles(DocsWriter.pickDocFiles(doc, now, ranked).slice(0, 6));
                    const raw = await BoudicaApi.send(
                        `${this._sessionKey()}:docs`,
                        DocsWriter.buildDocPrompt({
                            stack: (await this._resolveStack(null)) || 'general', request, doc, files: now,
                            summaries: ProjectIndex.summaries(idx, now), read, current,
                            written: written.filter((w) => /\.md$/i.test(w.path)),
                        }),
                        { temperature: 0.3, maxTokens: 4096, signal: this._activeController?.signal,
                          project: await this._projectContext([row.path], request) }
                    );
                    return DocsWriter.cleanDoc(raw);
                },
            });
            if (cov.indexable > INDEX_HINT_MIN_FILES && cov.indexed < cov.indexable / 2) {
                const button = BoudicaCode.memoryEl('button', { type: 'button', class: 'bc-chat__retry-btn bc-chat__instead-btn',
                    onclick: () => { button.remove(); this._startIndex(); } }, 'Read the project first');
                card.el.appendChild(button);
            }
        }

        /**
         * Replaces `bubble` with a plan card. Go writes the ticked files in
         * order, each given the files already written for the task, then shows
         * them all in one review card.
         * @param {object} o - title, request, steps, note, writeOne({row, current, written, steps}) -> text, onRefine?
         */
        _showPlan(bubble, o) {
            const root = AppState.getProjectRoot();
            const written = [];   // across rounds of the same plan
            const card = new PlanCard({
                title: o.title,
                request: o.request,
                steps: o.steps,
                note: o.note,
                maxRun: Planner.MAX_RUN_STEPS,
                onGo: (c, rows) => {
                    if (this._activeController) {
                        c.showNote('Boudica is busy with another request. Wait for it (or press Stop), then Go.', 'warning');
                        return;
                    }
                    this._runWithLifecycle(() => this._runPlan(c, rows, root, written, o.writeOne))
                        .catch((err) => this._appendMessage('bot', err.message, false, 'error'));
                },
                onRefine: o.onRefine ? (c, change) => {
                    if (this._activeController) {
                        c.showNote('Boudica is busy with another request. Wait for it (or press Stop), then ask again.', 'warning');
                        return;
                    }
                    this._runWithLifecycle(() => o.onRefine(c, change))
                        .catch((err) => this._appendMessage('bot', err.message, false, 'error'));
                } : null,
            });
            bubble.replaceWith(card.el);
            this.logEl.scrollTop = this.logEl.scrollHeight;
            return card;
        }

        async _runPlan(card, rows, root, written, writeOne) {
            if (AppState.getProjectRoot() !== root) {
                card.showNote(`This plan is for another project (${root || 'home'}). Open that project to run it.`, 'warning');
                return;
            }
            card.showNote('');
            card.setBusy(true, `Writing ${rows.length} file${rows.length === 1 ? '' : 's'}… Nothing is saved before you Apply.`);
            const all = card.rows.filter((r) => r.path).map((r) => ({ path: r.path, what: r.what }));
            const results = [];
            let stopped = false;
            for (const row of rows) {
                if (AppState.getProjectRoot() !== root) {
                    stopped = true;
                    break;
                }
                const current = await this._currentContent(row.path);
                card.setAction(row, current !== null ? 'change' : 'create');
                if (current !== null && (current.split('\n').length > MAX_EDIT_LINES || current.length > MAX_EDIT_CHARS)) {
                    card.setRowStatus(row, 'skipped: too large to rewrite whole', 'failed');
                    continue;
                }
                card.setRowStatus(row, 'writing…', 'working');
                let text;
                try {
                    text = await writeOne({ row, current, written, steps: all });
                } catch (err) {
                    if (err && err.name === 'AbortError') {
                        card.setRowStatus(row, 'stopped', 'neutral');
                        stopped = true;
                        break;
                    }
                    card.setRowStatus(row, `failed: ${err.message}`, 'failed');
                    continue;
                }
                if (!text || !text.trim()) {
                    card.setRowStatus(row, 'failed: Boudica returned nothing', 'failed');
                    continue;
                }
                const after = ensureTrailingNewline(text);
                if (current !== null && after === ensureTrailingNewline(current)) {
                    card.setRowStatus(row, 'no change needed', 'done');
                    continue;
                }
                results.push({ path: row.path, before: current, after });
                written.push({ path: row.path, content: after });
                card.setRowStatus(row, 'written', 'done');
            }
            const n = results.length;
            const summary = n
                ? `${n} file${n === 1 ? '' : 's'} written${stopped ? ' before it stopped' : ''}, shown for review below. Nothing is saved before Apply.`
                : stopped ? 'Stopped before any file was written.' : 'No file was written.';
            card.afterRun(summary);
            if (!n) return;
            const bubble = this._appendMessage('bot', '', true);
            this._showProposal(bubble, {
                title: n === 1 ? `Proposed: ${results[0].path}` : `Proposed: ${n} files`,
                instruction: card.opts.request,
                files: results,
            });
        }

        // ─── After Apply: one suggestion (step 6, suggestions.js) ─────

        async _suggestNext(saved, root) {
            let suggestion = null;
            try {
                const files = await this._projectFiles();
                const readme = files.includes('README.md') ? await this._currentContent('README.md') : null;
                suggestion = await Suggestions.suggest({
                    saved,
                    files,
                    readme,
                    mentionedElsewhere: async (query, path) => {
                        const r = await FileSearch.searchProject(this.davClient, query, { maxMatches: 20, maxMatchesPerFile: 1 });
                        return r.matches.some((m) => m.path !== path && !m.path.startsWith('.boudica/'));
                    },
                });
            } catch (err) {
                return;   // a suggestion is a nicety: never an error
            }
            if (!suggestion || AppState.getProjectRoot() !== root) return;
            const el = BoudicaCode.memoryEl;
            const msg = this._appendMessage('bot', `${suggestion.text} `, false);
            msg.dataset.transcript = `Suggested next: ${suggestion.text}`;
            msg.classList.add('bc-chat__suggestion');
            const actions = el('span', { class: 'bc-chat__suggestion-actions' },
                el('button', { type: 'button', class: 'bc-chat__retry-btn', title: suggestion.request, onclick: () => {
                    if (this._activeController) return;
                    actions.remove();
                    this._handleSubmit(suggestion.request);
                } }, 'Do it'),
                el('button', { type: 'button', class: 'bc-chat__retry-btn', onclick: () => msg.remove() }, 'Not now'));
            msg.appendChild(actions);
            this.logEl.scrollTop = this.logEl.scrollHeight;
        }

        // ─── Project index (step 3, projectIndex.js) ──────────────────

        async _projectIndex() {
            const root = AppState.getProjectRoot();
            if (!root) return { version: 1, files: {} };
            if (this._indexCache && this._indexCache.root === root) return this._indexCache.index;
            const index = await ProjectIndex.load(this.davClient);
            if (AppState.getProjectRoot() === root) this._indexCache = { root, index };
            return index;
        }

        /** The "Read project" button: like /index, unless Boudica is busy. */
        _startIndex() {
            if (this._activeController) return;
            if (!this._requireProject()) return;
            this._appendMessage('user', 'Read the project');
            this._runWithLifecycle(() => this._cmdIndex()).catch((err) => this._appendMessage('bot', err.message, false, 'error'));
        }

        /** "/index": summarise new and changed files, with progress; Stop keeps what is done. */
        async _cmdIndex() {
            if (!this._requireProject()) return;
            const root = AppState.getProjectRoot();
            const bubble = this._appendMessage('bot', 'Listing the project…', true);
            const files = await this._projectFiles();
            const run = () => ProjectIndex.update(this.davClient, files, {
                sessionKey: `${this._sessionKey()}:index`,
                signal: this._activeController?.signal,
                onProgress: ({ done, total, path }) => {
                    if (path) this._setMessage(bubble, `Reading the project: ${done + 1} of ${total} files (${path})…`, true);
                },
            });
            let result;
            try {
                result = await (this._indexChain = this._indexChain.catch(() => {}).then(run));
            } catch (err) {
                this._indexCache = null;
                const { text, tone } = this._describeError(err, "Couldn't read the project");
                this._setMessage(bubble, tone === 'warning' ? 'Stopped. What was read so far is kept; Read project carries on from there.' : text, false, tone);
                return;
            }
            if (AppState.getProjectRoot() === root) this._indexCache = { root, index: result.index };
            const n = (x) => x.toLocaleString();
            const parts = [`Read the project: ${n(result.summarised)} file${result.summarised === 1 ? '' : 's'} summarised, ${n(result.unchanged)} unchanged since last time.`];
            if (result.failed.length) parts.push(`Couldn't summarise ${result.failed.length}: ${result.failed.slice(0, 8).join(', ')}${result.failed.length > 8 ? ', …' : ''}. Read project tries them again.`);
            if (result.skipped.length) parts.push(`Too large or not text, listed only: ${result.skipped.slice(0, 8).join(', ')}${result.skipped.length > 8 ? ', …' : ''}.`);
            parts.push('Questions, plans and documentation now use what each file is for. Files Boudica changes are read again by themselves; after changing files yourself, press Read project again.');
            this._setMessage(bubble, parts.join('\n'), false, result.failed.length ? 'warning' : 'success');
        }

        /** Files Boudica just saved: read again in the background when the project has an index. */
        _reindexInBackground(paths) {
            const root = AppState.getProjectRoot();
            const dav = this.davClient;
            this._indexChain = this._indexChain.catch(() => {}).then(async () => {
                if (AppState.getProjectRoot() !== root) return;
                const index = await ProjectIndex.load(dav);
                if (!Object.keys(index.files).length) return;   // never read: nothing to keep up to date
                const files = await this._projectFiles();
                const result = await ProjectIndex.update(dav, files, { sessionKey: `${this._sessionKey()}:index`, only: paths });
                if (AppState.getProjectRoot() === root) this._indexCache = { root, index: result.index };
            }).catch(() => {});
        }

        /** Under an answer in a larger project that hasn't been read yet. */
        _offerIndex(bubble, files) {
            const count = files.filter(ProjectIndex.indexable).length;
            if (count <= INDEX_HINT_MIN_FILES) return;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'bc-chat__retry-btn bc-chat__instead-btn';
            button.textContent = `Read the project (${count} files)`;
            button.title = 'Boudica reads each file once and notes what it is for, so answers can draw on the whole project, not only the files shown';
            button.addEventListener('click', () => { button.remove(); this._startIndex(); });
            bubble.appendChild(document.createElement('br'));
            bubble.appendChild(button);
        }

        /** Refuses to run project/file commands against the raw home directory — see the setProjectRoot persistence note in state.js. */
        _requireProject() {
            if (AppState.getProjectRoot()) return true;
            this._appendMessage(
                'bot',
                'No project is open. Use /new <name> <stack>, the "+ New Project" button, or open one from the file tree first.',
                false,
                'error'
            );
            return false;
        }

        async _cmdStatus() {
            const status = await this._quickStatus();
            const languages = status.languages.length ? status.languages.join(', ') : 'unknown';
            this._appendMessage('bot', `Project "${status.name}" — ${status.files} top-level files, language: ${languages}.`);
        }

        _cmdBoudicaKey(argsRaw) {
            const key = argsRaw.trim();
            if (!key) {
                this._appendMessage('bot', 'Usage: /boudica-key <your Boudica API key>. Stored in this browser only (localStorage), never sent to Nextcloud.');
                return;
            }
            localStorage.setItem('boudica_api_key', key);
            this._appendMessage('bot', 'Boudica API key saved for this browser.', false, 'success');
        }

        _helpText() {
            return (
                `Commands: /new <name> <stack> (${ProjectScaffolder.SUPPORTED_STACKS.join('|')}), ` +
                `/create <path> <description>, /edit <description> (edits the open file), ` +
                `/restore <path> [N] (undo an AI edit), /status, ` +
                `/memory (your rules and outstanding items for this project), /save (save where you got to for next time), ` +
                `/index (read the project: what each file is for), /plan <task> (plan work across several files, check it, then do it), ` +
                `/docs [what] (write documentation for the project), ` +
                `/remember <rule>, /fact <fact>, ` +
                `/boudica-key <key>. Or just type: questions are answered in the chat, and changes or new files ` +
                `are shown for you to check and Apply before anything is saved.`
            );
        }

        // ─── Project memory ──────────────────────────────────────────
        // See projectMemory.js. Everything here is per person: on a shared
        // project nobody else sees these items.

        /** Project memory for one request: the files it is about and the person's own words. */
        _projectContext(files, query) {
            if (!AppState.getProjectRoot()) return Promise.resolve(null);
            return ProjectMemory.requestContext(this.davClient, files, query);
        }

        _cmdMemory() {
            if (!this._requireProject()) return;
            new MemoryPanel(this.davClient, {
                onStart: (task) => this._startOn(task),
                onChange: () => this._showLastTime(),
            }).open();
        }

        async _cmdRemember(kind, argsRaw) {
            if (!this._requireProject()) return;
            const text = argsRaw.trim();
            if (!text) {
                this._appendMessage('bot', kind === 'rule'
                    ? 'Usage: /remember <how you want things done in this project>, e.g. /remember use pytest for tests'
                    : 'Usage: /fact <something true about this project>, e.g. /fact the database is Postgres 16');
                return;
            }
            try {
                await ProjectMemory.add(this.davClient, kind, text);
                this._appendMessage('bot',
                    kind === 'rule'
                        ? `I'll follow this in this project from now on: "${text}". To limit it to some files, edit it in Project memory.`
                        : `Noted for this project: "${text}".`,
                    false, 'success');
            } catch (err) {
                this._appendMessage('bot', `Couldn't save that: ${err.message}`, false, 'error');
            }
        }

        /** The visible conversation, oldest first, for "Save for next time". */
        _transcript() {
            const lines = Array.from(this.logEl.querySelectorAll('.bc-chat__message'))
                .filter((m) => !m.classList.contains('bc-chat__message--pending') && !m.dataset.noTranscript)
                // A review card's line says what was proposed and whether it was applied (not the whole diff).
                .map((m) => `${m.classList.contains('bc-chat__message--user') ? 'Person' : 'Boudica'}: ${(m.dataset.transcript || m.textContent).trim()}`)
                .filter((line) => line.length > 9)
                .slice(-HANDOFF_MAX_MESSAGES);
            let text = lines.join('\n\n');
            if (text.length > HANDOFF_MAX_CHARS) text = text.slice(text.length - HANDOFF_MAX_CHARS);
            return text;
        }

        /** "Save for next time": Boudica drafts, the person checks and saves (HandoffDialog). */
        async _cmdSave() {
            if (!this._requireProject()) return;
            const bubble = this._appendMessage('bot', 'Drafting where things stand…', true);
            bubble.dataset.noTranscript = '1';
            let openTasks = [];
            try {
                openTasks = (await ProjectMemory.list(this.davClient)).filter((i) => i.kind === 'task' && i.status === 'active');
            } catch (err) {
                this._setMessage(bubble, `Couldn't read this project's memory: ${err.message}`, false, 'error');
                return;
            }
            const transcript = this._transcript();
            const draft = { summary: '', openTasks, newItems: [], notes: [] };
            if (transcript.split('\n').filter((l) => l.startsWith('Person: ')).length) {
                try {
                    const result = await ProjectMemory.draftHandoff(
                        `${this._sessionKey()}:handoff`, transcript, openTasks, this._activeController?.signal);
                    draft.summary = result.summary;
                    draft.newItems = result.items;
                    if (result.unreadable) draft.notes.push("Boudica's draft couldn't be read, so write where things stand yourself.");
                    if (result.dropped) draft.notes.push(`${result.dropped} suggested item(s) were left out because they couldn't be found in this session.`);
                } catch (err) {
                    const { text, tone } = this._describeError(err, "Couldn't draft it");
                    if (tone === 'warning') {   // Stop pressed
                        this._setMessage(bubble, text, false, tone);
                        return;
                    }
                    draft.notes.push(`${text}. Write where things stand yourself.`);
                }
            } else {
                draft.notes.push('Nothing has been said in this session yet, so there is no draft. You can still write where things stand.');
            }
            bubble.remove();
            new HandoffDialog(this.davClient, draft, {
                onSaved: (count) => {
                    const msg = this._appendMessage('bot',
                        `Saved for next time: ${count} item${count === 1 ? '' : 's'} outstanding. When you open this project again it starts from here.`,
                        false, 'success');
                    msg.dataset.noTranscript = '1';
                },
            }).open();
        }

        /** "Start on this": the item goes into the message box for the person to send or adjust. */
        _startOn(task) {
            const files = (task.applies_to || '').trim();
            this.inputEl.value = files ? `${task.content} (files: ${files})` : task.content;
            this.inputEl.focus();
        }

        /**
         * When a project opens: where this person left it last time (summary
         * and outstanding items, each with "Start on this"). Nothing runs by
         * itself. Shown once per project per page load, replaced when the
         * project changes or the memory panel closes.
         */
        /**
         * After an import (importProjectDialog.js): what came in, what was
         * left out and why, and what to do next. Plain text, kept in the
         * session transcript.
         */
        showImportSummary(result, { mode, switched }) {
            if (!this.logEl) return;
            const n = (count) => Number(count || 0).toLocaleString();
            const stackName = { cpp: 'C/C++', python: 'Python', nodejs: 'Node.js', typescript: 'TypeScript', java: 'Java', bash: 'Bash', batch: 'Windows batch' }[result.stack] || null;
            const lines = [];
            if (mode === 'folder') {
                lines.push(result.alreadyProject
                    ? `${result.projectRoot} was already a project; opened it.`
                    : `Opened ${result.projectRoot} as a project (${n(result.files)}${result.filesCapped ? '+' : ''} files). Nothing in it was changed; Boudica Code added .boudica_project.json.`);
            } else {
                const where = result.projectRoot === result.name ? '' : ` into ${result.projectRoot}`;
                lines.push(`Imported ${result.name}${where}: ${n(result.files)} file${result.files === 1 ? '' : 's'}.` +
                    (result.stripped ? ` (The .zip held one folder, ${result.stripped}; its contents are the project.)` : ''));
                const skipped = Object.entries(result.skipped || {});
                if (skipped.length) lines.push(`Left out: ${skipped.map(([name, count]) => `${name} (${n(count)} file${count === 1 ? '' : 's'})`).join(', ')}.`);
                if (result.links) lines.push(`Left out ${n(result.links)} symbolic link${result.links === 1 ? '' : 's'}.`);
                if (result.failedCount) lines.push(`Couldn't write ${n(result.failedCount)} file${result.failedCount === 1 ? '' : 's'} (names this server doesn't allow, or a quota): ${(result.failed || []).join(', ')}${result.failedCount > (result.failed || []).length ? ', …' : ''}.`);
            }
            lines.push(stackName ? `Looks like a ${stackName} project.` : 'Couldn\'t tell the language from the files; Boudica Code will go by each file\'s extension.');
            lines.push(switched
                ? 'Open a file and ask about it, or ask for a change. Every change is shown to you before it is saved.'
                : 'It wasn\'t opened because files here have unsaved changes; pick it from the project list when ready.');
            const msg = this._appendMessage('bot', lines.join('\n'), false, result.failedCount ? 'warning' : 'success');
            if (switched) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'bc-chat__retry-btn bc-chat__instead-btn';
                button.textContent = 'Read the project now';
                button.title = 'Boudica reads each file once and notes what it is for, so it can answer about, plan in and document the whole project';
                button.addEventListener('click', () => { button.remove(); this._startIndex(); });
                msg.appendChild(document.createElement('br'));
                msg.appendChild(button);
            }
        }

        async _showLastTime() {
            const root = AppState.getProjectRoot();
            if (this._lastTimeEl) {
                this._lastTimeEl.remove();
                this._lastTimeEl = null;
            }
            if (!root || !this.logEl) return;
            let items;
            try {
                items = await ProjectMemory.list(this.davClient);
            } catch (err) {
                return; // memory unreachable: say nothing here, the panel shows the error
            }
            if (AppState.getProjectRoot() !== root) return; // switched again meanwhile
            const handoff = items.find((i) => i.kind === 'handoff');
            const open = items.filter((i) => i.kind === 'task' && i.status === 'active');
            if (!handoff && !open.length) return;

            const el = BoudicaCode.memoryEl;
            const list = el('ol', { class: 'bc-lasttime__list' });
            for (const task of open) {
                const stale = el('span', { class: 'bc-memory__stale' });
                ProjectMemory.staleReason(this.davClient, task).then((why) => { if (why) stale.textContent = `May be out of date: ${why}`; });
                list.appendChild(el('li', {},
                    el('span', {}, task.content),
                    task.applies_to ? el('span', { class: 'bc-memory__meta' }, task.applies_to) : null,
                    stale,
                    el('button', { type: 'button', class: 'bc-lasttime__start', onclick: () => this._startOn(task) }, 'Start on this')));
            }
            const card = el('div', { class: 'bc-lasttime', 'data-no-transcript': '1' },
                el('div', { class: 'bc-lasttime__title' }, handoff ? `Last time (${handoff.created})` : 'Outstanding in this project'),
                handoff ? el('p', { class: 'bc-lasttime__summary' }, handoff.content) : null,
                open.length ? list : el('p', { class: 'bc-memory__meta' }, 'Nothing outstanding.'),
                el('button', { type: 'button', class: 'bc-lasttime__more', onclick: () => this._cmdMemory() }, 'Project memory'));
            this.logEl.appendChild(card);
            this._lastTimeEl = card;
            this.logEl.scrollTop = this.logEl.scrollHeight;
        }

        // ─── Helpers ─────────────────────────────────────────────────

        /** Stable per-project session id; boudicaApi.js layers "No Memory" isolation on top per-call. */
        _sessionKey() {
            return `boudicacode:${AppState.getProjectRoot() || 'home'}`;
        }

        /** The project's files for intent.js (cached; see the constructor). */
        async _projectFiles() {
            const root = AppState.getProjectRoot();
            if (this._fileListCache && this._fileListCache.root === root && Date.now() - this._fileListCache.at < 120000) {
                return this._fileListCache.files;
            }
            let files = [];
            try {
                files = await FileSearch.listProjectFiles(this.davClient, 300);
            } catch (err) {
                // no list: intent.js still works from the open file and the message
            }
            this._fileListCache = { root, files, at: Date.now() };
            return files;
        }

        /** Lines selected in `path` in the editor, or null. */
        _selectionIn(path) {
            const editor = BoudicaCode.editorPanel;
            return path && editor && typeof editor.getSelection === 'function' ? editor.getSelection(path) : null;
        }

        /** What `path` holds now: the editor buffer when it is open (unsaved changes included), else the file; null when it can't be read or doesn't exist. */
        async _currentContent(path) {
            if (AppState.getOpenFilePaths().includes(path)) return AppState.getOpenFileContent(path) ?? '';
            try {
                return (await this.davClient.readFile(path)) ?? '';
            } catch (err) {
                return null;
            }
        }

        async _existsInCurrentProject(path) {
            try {
                return await this.davClient.exists(path);
            } catch (err) {
                return false;
            }
        }

        /**
         * Three-step stack detection, each a fallback for the last:
         *  1. .boudica_project.json — authoritative, written by the scaffolder.
         *  2. The target path's extension, if one was given.
         *  3. Marker files in the project root (CMakeLists.txt, pom.xml,
         *     etc.) — covers projects with no .boudica_project.json (made
         *     before the scaffolder wrote one, or created outside this
         *     app entirely) and a message with no explicit filename.
         * @returns {Promise<{stack: string|null, guessed: boolean}>}
         *   guessed=true means step 3 fired, or nothing worked at all —
         *   i.e. the caller is about to silently default to Python and
         *   the person should be told that's a guess, not a detection.
         */
        async _detectStack(path) {
            try {
                const raw = await this.davClient.readFile('.boudica_project.json');
                const config = JSON.parse(raw);
                if (config && config.stack) return { stack: config.stack, guessed: false };
            } catch (err) {
                // no config file yet, or not JSON — fall through
            }
            if (path) {
                const ext = path.split('.').pop().toLowerCase();
                if (EXTENSION_TO_STACK[ext]) return { stack: EXTENSION_TO_STACK[ext], guessed: false };
            }
            const fromFiles = await this._detectStackFromProjectFiles();
            return { stack: fromFiles, guessed: true };
        }

        /** Last-resort fallback: infer the stack from characteristic files sitting in the project root. */
        async _detectStackFromProjectFiles() {
            let entries;
            try {
                entries = await this.davClient.list('');
            } catch (err) {
                return null;
            }
            const names = new Set(entries.map((e) => e.name));
            if (names.has('CMakeLists.txt')) return 'cpp';
            if (names.has('pom.xml')) return 'java';
            if (names.has('tsconfig.json')) return 'typescript';
            if (names.has('package.json')) return 'nodejs';
            if (names.has('requirements.txt') || names.has('setup.py')) return 'python';
            return null; // bash/batch have no distinctive root-level marker file to key off
        }

        /**
         * Resolves a stack for a create/edit call and, if it had to guess
         * (see _detectStack), tells the person so in the chat log —
         * silently defaulting to Python for a non-Python project was
         * exactly the bug this replaces.
         */
        async _resolveStack(path) {
            const { stack, guessed } = await this._detectStack(path);
            if (stack && !guessed) return stack;
            const finalStack = stack || 'python';
            this._appendMessage(
                'bot',
                `(Couldn't tell this project's stack — no .boudica_project.json and no recognizable project ` +
                `files. Assuming ${finalStack}; name the file with its real extension, e.g. "build src/main.cpp ` +
                `that...", to override this.)`,
                false,
                'warning'
            );
            return finalStack;
        }

        async _quickStatus() {
            const projectRoot = AppState.getProjectRoot();
            const name = projectRoot ? projectRoot.split('/').pop() : '(home)';
            // Every file in the project (the same list intent.js gets). It used
            // to count only the top folder's files, and on ts-1 (2026-12-03)
            // reported 0 for a project with three, so the model said the
            // project was empty.
            let files = '?';
            if (projectRoot) {
                const list = await this._projectFiles();
                if (list.length) files = list.length;
            }
            const { stack } = await this._detectStack(null);
            return { name, files, languages: stack ? [stack] : [] };
        }

        /** WebDAV's MKCOL can only create one level at a time and needs the parent to already exist. */
        async _ensureRemoteDir(client, relativeDirPath) {
            const segments = relativeDirPath.split('/').filter(Boolean);
            let current = '';
            for (const segment of segments) {
                current = current ? `${current}/${segment}` : segment;
                try {
                    await client.makeDirectory(current);
                } catch (err) {
                    // Already exists (405) — expected and fine; anything else
                    // surfaces naturally when the subsequent write fails.
                }
            }
        }
    }

    BoudicaCode.ChatPanel = ChatPanel;
})(window);
