/**
 * editorPanel.js
 *
 * Wraps Monaco Editor and adds tab support. Classic script — see
 * eventBus.js for load-order rationale. Must load after eventBus.js
 * and state.js.
 *
 * Tabs = AppState.getOpenFilePaths() (insertion-ordered) plus an
 * always-present 'home' tab, plus review tabs: a change Boudica proposed,
 * shown in Monaco's diff editor (original | proposed, the proposed side
 * editable) with Apply/Discard — see openReview(). Each open file gets its own Monaco
 * model, kept alive in this.models so switching tabs is instant and
 * doesn't lose scroll position/undo history. The Home tab fetches a
 * markdown doc and renders it via markdownFormatter.js.
 *
 * By default this fetches from this app's own docs/ folder (see
 * DocsController.php and docs/README.md) — same-origin, so no CSP or
 * CORS considerations apply. homeMarkdownUrl() below is the one place
 * to change if the doc should come from somewhere else instead (an
 * external URL needs its own connect-src CSP entry and CORS support
 * from that server — see _loadHomeContent()'s docblock).
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const { bus, EVENTS } = BoudicaCode;
    const { AppState } = BoudicaCode;

    const HOME_DOC_PATH = 'USER-GUIDE.md'; // filename inside docs/ — see docs/README.md

    function homeMarkdownUrl() {
        const path = `/apps/boudicacode/docs/${HOME_DOC_PATH}`;
        return (global.OC && OC.generateUrl) ? OC.generateUrl(path) : path;
    }

    function escapeForAttribute(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    const LANGUAGE_MAP = {
        py: 'python',
        js: 'javascript',
        ts: 'typescript',
        jsx: 'javascript',
        tsx: 'typescript',
        cpp: 'cpp',
        cc: 'cpp',
        cxx: 'cpp',
        h: 'cpp',
        hpp: 'cpp',
        c: 'c',
        java: 'java',
        json: 'json',
        md: 'markdown',
        html: 'html',
        css: 'css',
        sh: 'shell',
        yml: 'yaml',
        yaml: 'yaml',
        txt: 'plaintext',
    };

    function languageForPath(path) {
        const ext = path.split('.').pop().toLowerCase();
        return LANGUAGE_MAP[ext] || 'plaintext';
    }

    function basename(path) {
        return path.split('/').pop();
    }

    class EditorPanel {
        constructor(mountEl, davClient) {
            this.mountEl = mountEl;
            this.davClient = davClient;
            this.editor = null;
            this.models = new Map(); // path -> monaco.editor.ITextModel
            this.homeLoaded = false;
            // Review tabs: "review:<card id>:<path>" -> { tabId, cardId, path, file, title,
            // original, modified (Monaco models), onApply, onDiscard, onEdit }.
            this.reviews = new Map();
            this.diffEditor = null;
            this.sideBySide = true;

            this._onFileOpenRequested = this._onFileOpenRequested.bind(this);
            this._onFileOpened = this._onFileOpened.bind(this);
            this._onTabActivated = this._onTabActivated.bind(this);
            this._onFileClosed = this._onFileClosed.bind(this);
            this._onDirtyOrSaved = this._onDirtyOrSaved.bind(this);
            this._onFileExternallyUpdated = this._onFileExternallyUpdated.bind(this);
            this._onFileRenamed = this._onFileRenamed.bind(this);

            bus.on(EVENTS.FILE_OPEN_REQUESTED, this._onFileOpenRequested);
            bus.on(EVENTS.FILE_OPENED, this._onFileOpened);
            bus.on(EVENTS.TAB_ACTIVATED, this._onTabActivated);
            bus.on(EVENTS.FILE_CLOSED, this._onFileClosed);
            bus.on(EVENTS.FILE_DIRTY, this._onDirtyOrSaved);
            bus.on(EVENTS.FILE_EXTERNALLY_UPDATED, this._onFileExternallyUpdated);
            bus.on(EVENTS.FILE_SAVED, this._onDirtyOrSaved);
            bus.on(EVENTS.FILE_RENAMED, this._onFileRenamed);
            // A proposal belongs to the project it was made in; so do open
            // files (AppState already forgot them, after asking about unsaved
            // ones). Models are keyed by path relative to the project, so a
            // kept model would show the OLD project's README.md when the new
            // project's README.md is opened (12-04).
            bus.on(EVENTS.PROJECT_SELECTED, () => {
                this.closeReviews(null);
                if (this.editor) this.editor.setModel(null);
                for (const model of this.models.values()) model.dispose();
                this.models.clear();
                this._renderTabs();
                this._syncVisibleContent();
            });
        }

        async init() {
            this._renderShell();
            this._renderTabs();

            return new Promise((resolve) => {
                if (!global.require) {
                    console.error(
                        'Boudica Code: Monaco AMD loader (window.require) not found. ' +
                        'Check that vendor/monaco/vs/loader.js is being served and loaded ' +
                        'before this script.'
                    );
                    this.monacoMountEl.innerHTML =
                        '<div class="bc-editor-placeholder">Editor failed to load — Monaco\'s loader.js did not run.</div>';
                    resolve();
                    return;
                }

                const vsBase = (global.OC && OC.generateUrl)
                    ? OC.generateUrl('/apps/boudicacode/vendor-assets')
                    : '/apps/boudicacode/vendor-assets';

                global.MonacoEnvironment = {
                    getWorkerUrl: function (moduleId, label) {
                        return `data:text/javascript;charset=utf-8,${encodeURIComponent(`
                            self.MonacoEnvironment = { baseUrl: '${vsBase}/../' };
                            importScripts('${vsBase}/base/worker/workerMain.js');
                        `)}`;
                    },
                };

                global.require.config({ paths: { vs: vsBase } });
                global.require(['vs/editor/editor.main'], () => {
                    this._createEditor();
                    resolve();
                }, (err) => {
                    console.error('Boudica Code: Monaco failed to load', err);
                    this.monacoMountEl.innerHTML =
                        '<div class="bc-editor-placeholder">Editor failed to load — see console for details.</div>';
                    resolve();
                });
            });
        }

        _renderShell() {
            this.mountEl.innerHTML = `
                <div class="bc-editor">
                    <div class="bc-editor-tabs" data-role="tabs"></div>
                    <div class="bc-editor-toolbar">
                        <button data-action="new-project" title="Create a new project">+ New Project</button>
                        <button data-action="import-project" title="Bring in existing code: a .zip, or a folder in your files">&#8615; Import</button>
                        <button data-action="save" title="Save the current file (Ctrl/Cmd+S)">&#128190; Save</button>
                        <button data-action="compile-check" title="Syntax/compile check the current file">&#9654; Check</button>
                    </div>
                    <div class="bc-editor-body">
                        <div class="bc-editor-monaco-mount" data-role="monaco-mount"></div>
                        <div class="bc-editor-home" data-role="home-content"></div>
                        <div class="bc-review" data-role="review" style="display:none">
                            <div class="bc-review__bar">
                                <div class="bc-review__title" data-role="review-title"></div>
                                <div class="bc-review__hint">Not saved yet. You can edit the right-hand side before applying.</div>
                                <div class="bc-review__note" data-role="review-note" hidden></div>
                                <div class="bc-review__actions">
                                    <button type="button" data-action="review-next" title="Go to the next change">Next change</button>
                                    <button type="button" data-action="review-mode"></button>
                                    <button type="button" data-action="review-discard">Discard</button>
                                    <button type="button" data-action="review-apply" class="bc-review__apply">Apply</button>
                                </div>
                            </div>
                            <div class="bc-review__diff" data-role="diff-mount"></div>
                        </div>
                    </div>
                </div>
            `;
            this.tabsEl = this.mountEl.querySelector('[data-role="tabs"]');
            this.monacoMountEl = this.mountEl.querySelector('[data-role="monaco-mount"]');
            this.homeContentEl = this.mountEl.querySelector('[data-role="home-content"]');
            this.saveBtn = this.mountEl.querySelector('[data-action="save"]');
            this.reviewEl = this.mountEl.querySelector('[data-role="review"]');
            this.reviewTitleEl = this.mountEl.querySelector('[data-role="review-title"]');
            this.diffMountEl = this.mountEl.querySelector('[data-role="diff-mount"]');
            this.reviewModeBtn = this.mountEl.querySelector('[data-action="review-mode"]');
            this.reviewNoteEl = this.mountEl.querySelector('[data-role="review-note"]');
            this.reviewApplyBtn = this.mountEl.querySelector('[data-action="review-apply"]');
            this.reviewModeBtn.addEventListener('click', () => {
                this.sideBySide = !this.sideBySide;
                if (this.diffEditor) this.diffEditor.updateOptions({ renderSideBySide: this.sideBySide });
                this._updateReviewBar();
            });
            this.mountEl.querySelector('[data-action="review-next"]').addEventListener('click', () => {
                if (this.diffEditor) this.diffEditor.goToDiff('next');
            });
            this.mountEl.querySelector('[data-action="review-apply"]').addEventListener('click', () => {
                const review = this.reviews.get(AppState.getActiveTab());
                if (review) review.onApply(!!review.force);
            });
            this.mountEl.querySelector('[data-action="review-discard"]').addEventListener('click', () => {
                const review = this.reviews.get(AppState.getActiveTab());
                if (review) review.onDiscard();
            });
            this.mountEl.querySelector('[data-action="compile-check"]')
                .addEventListener('click', () => this._runCompileCheck());
            this.mountEl.querySelector('[data-action="new-project"]')
                .addEventListener('click', () => BoudicaCode.NewProjectDialog.open());
            this.mountEl.querySelector('[data-action="import-project"]')
                .addEventListener('click', () => BoudicaCode.ImportProjectDialog.open());
            this.saveBtn.addEventListener('click', () => this.saveCurrentFile());
            this._updateSaveButton();
        }

        /**
         * Ctrl/Cmd+S was previously the ONLY way to save — no visible
         * button, so saving was undiscoverable unless you already knew the
         * shortcut. Reflects dirty state too, so there's a visible cue
         * that a file even has unsaved changes beyond the small tab dot.
         */
        _updateSaveButton() {
            if (!this.saveBtn) return;
            const path = AppState.getCurrentFilePath();
            const dirty = path ? AppState.isDirty(path) : false;
            this.saveBtn.disabled = !path;
            this.saveBtn.classList.toggle('is-dirty', dirty);
            this.saveBtn.innerHTML = dirty ? '&#128190; Save*' : '&#128190; Save';
        }

        _createEditor() {
            this.editor = global.monaco.editor.create(this.monacoMountEl, {
                value: '',
                language: 'plaintext',
                theme: 'vs-dark',
                automaticLayout: true,
                minimap: { enabled: true },
                fontSize: 13,
            });

            this.editor.onDidChangeModelContent(() => {
                const path = AppState.getCurrentFilePath();
                if (!path) return;
                AppState.updateFileContent(path, this.editor.getValue());
            });

            this.editor.addCommand(
                global.monaco.KeyMod.CtrlCmd | global.monaco.KeyCode.KeyS,
                () => this.saveCurrentFile()
            );

            // In case tabs/files were opened before Monaco finished loading.
            for (const path of AppState.getOpenFilePaths()) {
                if (!this.models.has(path)) {
                    const content = AppState.getOpenFileContent(path);
                    this.models.set(path, global.monaco.editor.createModel(content, languageForPath(path)));
                }
            }
            this._syncVisibleContent();
        }

        _renderTabs() {
            const activeTab = AppState.getActiveTab();
            const openPaths = AppState.getOpenFilePaths();

            this.tabsEl.innerHTML = '';

            const homeTab = document.createElement('div');
            homeTab.className = `bc-editor-tab ${activeTab === 'home' ? 'is-active' : ''}`;
            homeTab.textContent = '🏠 Home';
            homeTab.tabIndex = 0;
            homeTab.addEventListener('click', () => AppState.setActiveTab('home'));
            homeTab.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); AppState.setActiveTab('home'); }
            });
            this.tabsEl.appendChild(homeTab);

            for (const path of openPaths) {
                const isActive = activeTab === path;
                const isDirty = AppState.isDirty(path);

                const tab = document.createElement('div');
                tab.className = `bc-editor-tab ${isActive ? 'is-active' : ''}`;
                tab.title = path;
                tab.tabIndex = 0;

                const label = document.createElement('span');
                label.className = 'bc-editor-tab__label';
                label.textContent = basename(path);
                tab.appendChild(label);

                if (isDirty) {
                    const dot = document.createElement('span');
                    dot.className = 'bc-editor-tab__dirty-dot';
                    dot.title = 'Unsaved changes';
                    tab.appendChild(dot);
                }

                const closeBtn = document.createElement('span');
                closeBtn.className = 'bc-editor-tab__close';
                closeBtn.textContent = '×';
                closeBtn.title = 'Close';
                closeBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    // Used to close (and discard) unsaved changes with zero
                    // warning — same class of bug as setProjectRoot() used
                    // to have (see state.js). Confirm first, same pattern
                    // as fileTree.js's own delete confirmation.
                    if (AppState.isDirty(path) && !global.confirm(`"${basename(path)}" has unsaved changes. Close without saving?`)) {
                        return;
                    }
                    AppState.closeFile(path);
                });
                tab.appendChild(closeBtn);

                tab.addEventListener('click', () => AppState.setActiveTab(path));
                tab.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); AppState.setActiveTab(path); }
                });
                this.tabsEl.appendChild(tab);
            }

            for (const review of this.reviews.values()) {
                const tab = document.createElement('div');
                tab.className = `bc-editor-tab bc-editor-tab--review ${activeTab === review.tabId ? 'is-active' : ''}`;
                tab.title = `Proposed change to ${review.path} (not saved yet)`;
                tab.tabIndex = 0;
                const label = document.createElement('span');
                label.className = 'bc-editor-tab__label';
                label.textContent = `⇄ ${basename(review.path)}`;
                tab.appendChild(label);
                const closeBtn = document.createElement('span');
                closeBtn.className = 'bc-editor-tab__close';
                closeBtn.textContent = '×';
                closeBtn.title = 'Close this view (the proposal stays in the chat)';
                closeBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this._closeReview(review.tabId);
                });
                tab.appendChild(closeBtn);
                tab.addEventListener('click', () => AppState.setActiveTab(review.tabId));
                tab.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); AppState.setActiveTab(review.tabId); }
                });
                this.tabsEl.appendChild(tab);
            }

            this._updateSaveButton();
        }

        // ─── Review tabs ─────────────────────────────────────────────

        /**
         * Shows a proposed change (chat/proposalCard.js) as a diff tab:
         * the file as it is now (or empty, for a new file) beside the
         * proposed version. The proposed side is editable; every edit is
         * written straight into `file.after` (the object the chat card
         * holds), so Apply saves what is on screen. Apply/Discard here do
         * exactly what the card's buttons do. Opening the same file of the
         * same proposal again just switches to its tab.
         * @param {object} opts
         * @param {string} opts.cardId
         * @param {{path: string, before: string|null, after: string}} opts.file
         * @param {string} opts.title
         * @param {(force: boolean) => void} opts.onApply - force after the person saw a "changed since" note
         * @param {() => void} opts.onDiscard
         * @param {() => void} [opts.onEdit] - after `file.after` changed here
         * @param {boolean} [opts.activate=true]
         * @returns {boolean} false when the editor isn't loaded (the card still works)
         */
        openReview({ cardId, file, title, onApply, onDiscard, onEdit, activate = true }) {
            if (!global.monaco || !this.editor) return false;
            const tabId = `review:${cardId}:${file.path}`;
            if (!this.reviews.has(tabId)) {
                const language = languageForPath(file.path);
                const original = global.monaco.editor.createModel(file.before === null ? '' : file.before, language);
                const modified = global.monaco.editor.createModel(file.after, language);
                const review = { tabId, cardId, path: file.path, file, title, original, modified, onApply, onDiscard, note: '', force: false };
                let timer = null;
                modified.onDidChangeContent(() => {
                    file.after = modified.getValue();
                    clearTimeout(timer);
                    timer = setTimeout(() => onEdit && onEdit(), 400);
                });
                this.reviews.set(tabId, review);
            }
            if (activate) AppState.setActiveTab(tabId);
            else this._renderTabs();
            return true;
        }

        /** Closes the review tabs of one proposal (or of all, with null): applied, discarded, replaced or another project. */
        closeReviews(cardId) {
            for (const review of Array.from(this.reviews.values())) {
                if (cardId === null || review.cardId === cardId) this._closeReview(review.tabId);
            }
        }

        _closeReview(tabId) {
            const review = this.reviews.get(tabId);
            if (!review) return;
            const wasActive = AppState.getActiveTab() === tabId;
            // Never dispose a model still attached to the diff editor (it may be showing even when another tab was active last).
            const shown = this.diffEditor && this.diffEditor.getModel();
            if (shown && shown.original === review.original) this.diffEditor.setModel(null);
            this.reviews.delete(tabId);
            review.original.dispose();
            review.modified.dispose();
            if (wasActive) {
                const openFiles = AppState.getOpenFilePaths();
                const next = openFiles.includes(review.path)
                    ? review.path
                    : Array.from(this.reviews.keys()).pop() || openFiles[openFiles.length - 1] || 'home';
                AppState.setActiveTab(next);
            } else {
                this._renderTabs();
            }
        }

        /**
         * A note on every review tab of one proposal, e.g. "setup.py changed
         * since this was proposed"; with `force`, the bar's Apply becomes
         * "Apply anyway". Empty text clears it.
         */
        setReviewNote(cardId, text, force = false) {
            for (const review of this.reviews.values()) {
                if (review.cardId !== cardId) continue;
                review.note = text || '';
                review.force = !!(text && force);
            }
            this._updateReviewBar();
        }

        _ensureDiffEditor() {
            if (this.diffEditor || !global.monaco) return;
            this.sideBySide = this.diffMountEl.clientWidth === 0 || this.diffMountEl.clientWidth >= 700;
            this.diffEditor = global.monaco.editor.createDiffEditor(this.diffMountEl, {
                theme: 'vs-dark',
                automaticLayout: true,
                fontSize: 13,
                originalEditable: false,
                readOnly: false,
                renderSideBySide: this.sideBySide,
                // Monaco switches to one column by itself below this width.
                useInlineViewWhenSpaceIsLimited: true,
                renderSideBySideInlineBreakpoint: 700,
                minimap: { enabled: false },
            });
        }

        _updateReviewBar() {
            const review = this.reviews.get(AppState.getActiveTab());
            if (!review) return;
            this.reviewTitleEl.textContent = `${review.file.before === null ? 'New file' : 'Proposed change to'} ${review.path}`;
            this.reviewNoteEl.hidden = !review.note;
            this.reviewNoteEl.textContent = review.note;
            this.reviewApplyBtn.textContent = review.force ? 'Apply anyway' : 'Apply';
            this.reviewModeBtn.textContent = this.sideBySide ? 'Inline' : 'Side by side';
            this.reviewModeBtn.title = this.sideBySide ? 'Show the changes in one column' : 'Show the file before and after side by side';
        }

        /**
         * The lines selected in the open file, for the chat (a question or a
         * change about "this part"): null when nothing is selected, or the
         * selection is in another file than `path`. Whole lines, 1-based.
         */
        getSelection(path) {
            if (!this.editor || !path || AppState.getCurrentFilePath() !== path) return null;
            const sel = this.editor.getSelection();
            if (!sel || sel.isEmpty()) return null;
            const model = this.editor.getModel();
            if (!model) return null;
            const startLine = sel.startLineNumber;
            // A selection that ends at column 1 of the next line does not include that line.
            const endLine = sel.endColumn === 1 && sel.endLineNumber > startLine ? sel.endLineNumber - 1 : sel.endLineNumber;
            const lines = [];
            for (let n = startLine; n <= endLine; n++) lines.push(model.getLineContent(n));
            return { startLine, endLine, text: lines.join('\n') };
        }

        /** Shows the Monaco mount, the rendered Home content, or a review (diff), matching the active tab. */
        _syncVisibleContent() {
            const activeTab = AppState.getActiveTab();

            const review = this.reviews.get(activeTab);
            if (review) {
                this.monacoMountEl.style.display = 'none';
                this.homeContentEl.style.display = 'none';
                this.reviewEl.style.display = 'flex';
                this._ensureDiffEditor();
                if (this.diffEditor) {
                    this.diffEditor.setModel({ original: review.original, modified: review.modified });
                }
                this._updateReviewBar();
                return;
            }
            this.reviewEl.style.display = 'none';

            if (activeTab === 'home') {
                this.monacoMountEl.style.display = 'none';
                this.homeContentEl.style.display = 'block';
                if (!this.homeLoaded) {
                    this.homeLoaded = true;
                    this._loadHomeContent();
                }
                return;
            }

            this.homeContentEl.style.display = 'none';
            this.monacoMountEl.style.display = 'block';

            if (this.editor && this.models.has(activeTab)) {
                this.editor.setModel(this.models.get(activeTab));
            }
        }

        /**
         * Fetches homeMarkdownUrl() and renders it via MarkdownFormatter.
         *
         * Same-origin by default (see homeMarkdownUrl()) — no CSP/CORS
         * considerations. If this ever points at an EXTERNAL url
         * instead, two things change: it needs connect-src (not
         * frame-src — a fetch() is governed by a different CSP
         * directive than the old iframe embed was), and the source
         * server needs to send Access-Control-Allow-Origin permitting
         * this Nextcloud's origin, which is outside this app's control
         * entirely. Either way, a failed fetch falls back to a short
         * message with a direct link rather than a blank pane.
         */
        async _loadHomeContent() {
            this.homeContentEl.innerHTML = '<p class="bc-editor-home__status">Loading…</p>';
            const url = homeMarkdownUrl();
            try {
                const res = await fetch(url);
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`);
                }
                const markdown = await res.text();
                this.homeContentEl.innerHTML = BoudicaCode.MarkdownFormatter.render(markdown);
            } catch (err) {
                this.homeContentEl.innerHTML =
                    `<p class="bc-editor-home__status bc-editor-home__status--error">Couldn't load this page ` +
                    `(${escapeForAttribute(err.message)}). <a href="${url}" target="_blank" rel="noopener noreferrer">` +
                    `Open it directly instead ↗</a></p>`;
            }
        }

        async _onFileOpenRequested(event) {
            const { path, line } = event.detail;

            // Already open — just switch to its tab, no need to re-fetch.
            if (AppState.getOpenFilePaths().includes(path)) {
                AppState.setActiveTab(path);
                this._revealLine(line);
                return;
            }

            try {
                const content = await this.davClient.readFile(path);
                AppState.setCurrentFile(path, content); // emits FILE_OPENED + TAB_ACTIVATED
                this._revealLine(line);
            } catch (err) {
                bus.emit(EVENTS.ERROR, { message: `Could not open ${path}`, error: err });
            }
        }

        /**
         * Jumps the cursor/viewport to a specific line — used when a file
         * is opened from a "Find in files" search result (fileTree.js).
         * By the time this runs, AppState.setActiveTab()/setCurrentFile()
         * above have already synchronously dispatched FILE_OPENED/
         * TAB_ACTIVATED, which this same class handles synchronously too
         * (_onFileOpened/_onTabActivated -> _syncVisibleContent ->
         * editor.setModel()) — so the right model is already active here.
         * No-op if no line was given, or Monaco hasn't finished loading.
         */
        _revealLine(line) {
            if (!line || !this.editor) return;
            this.editor.revealLineInCenter(line);
            this.editor.setPosition({ lineNumber: line, column: 1 });
            this.editor.focus();
        }

        _onFileOpened(event) {
            const { path, content } = event.detail;
            if (this.editor && !this.models.has(path)) {
                const model = global.monaco.editor.createModel(content, languageForPath(path));
                this.models.set(path, model);
            }
            this._renderTabs();
        }

        _onTabActivated() {
            this._renderTabs();
            this._syncVisibleContent();
        }

        _onFileClosed(event) {
            const { path } = event.detail;
            const model = this.models.get(path);
            if (model) {
                model.dispose();
                this.models.delete(path);
            }
            this._renderTabs();
        }

        _onDirtyOrSaved() {
            this._renderTabs();
        }

        /**
         * The AI agent (via chatPanel.js -> /api/command or /api/chat)
         * wrote `path` directly to disk — e.g. a freshly generated file,
         * or an auto-applied edit to the file currently open. If it's
         * open as a tab, push the new content into its live Monaco
         * model (without clobbering the user's undo stack by replacing
         * the model) and mark it clean, since it's already on disk.
         */
        _onFileExternallyUpdated(event) {
            const { path, content } = event.detail;
            const model = this.models.get(path);
            if (model && model.getValue() !== content) {
                model.setValue(content);
            }
            AppState.setFileContentFromDisk(path, content);
        }

        /**
         * A file (or a folder containing open files) was renamed on disk
         * — see fileTree.js's "Rename" context-menu item and
         * AppState.renameOpenFile()'s docblock. The Monaco model itself
         * doesn't need to change (same content, same undo stack), only
         * the key it's stored under in this.models, so re-keying it here
         * is enough to keep tabs/saves pointed at the right path.
         */
        _onFileRenamed(event) {
            const { renames } = event.detail;
            for (const [from, to] of renames) {
                const model = this.models.get(from);
                if (model) {
                    this.models.delete(from);
                    this.models.set(to, model);
                }
            }
            this._renderTabs();
            this._syncVisibleContent();
        }

        /** Public entry point used by fileTree.js / chatPanel.js — kept for backward compatibility. */
        loadFile(path, content) {
            AppState.setCurrentFile(path, content);
        }

        async saveCurrentFile() {
            const path = AppState.getCurrentFilePath();
            if (!path || !this.editor) return;
            const content = this.editor.getValue();
            try {
                await this.davClient.writeFile(path, content);
                AppState.markFileSaved(path);
            } catch (err) {
                bus.emit(EVENTS.ERROR, { message: `Could not save ${path}`, error: err });
            }
        }

        async _runCompileCheck() {
            const path = AppState.getCurrentFilePath();
            if (!path || !this.editor) {
                bus.emit(EVENTS.ERROR, { message: 'Open a file before running a compile check.' });
                return;
            }

            const content = this.editor.getValue();
            const base = (global.OC && OC.generateUrl)
                ? OC.generateUrl('/apps/boudicacode/compile-check')
                : '/apps/boudicacode/compile-check';

            try {
                const res = await fetch(base, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        requesttoken: (global.OC && OC.requestToken) || '',
                    },
                    body: JSON.stringify({ filename: path, content }),
                });
                const data = await res.json();
                bus.emit(EVENTS.COMPILE_RESULT, { path, ...data });
            } catch (err) {
                bus.emit(EVENTS.ERROR, { message: `Compile check failed for ${path}`, error: err });
            }
        }
    }

    BoudicaCode.EditorPanel = EditorPanel;
})(window);
