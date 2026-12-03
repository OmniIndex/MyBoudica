/**
 * importProjectDialog.js
 *
 * Bring existing code into Boudica Code (step 2 of the 2026-12-03 "more
 * intuitive" work). Three ways in, one dialog:
 *
 *   A .zip from this computer        uploaded, unpacked by the server
 *   A .zip already in your files     unpacked by the server
 *   A folder already in your files   becomes a project where it is; only
 *                                    .boudica_project.json is written
 *
 * The server (ProjectImportController.php) does the unpacking, with limits
 * and without folders nobody edits (.git, node_modules, ...), and works out
 * the stack. Afterwards the workspace switches to the project, its README
 * opens if it has one, and the chat says what was imported and what was
 * left out.
 *
 * Classic script — depends on PathPicker and ProjectCreator (sanitizeName);
 * load after both, before editorPanel.js (which opens this from its toolbar).
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const { bus, EVENTS, AppState, PathPicker, ProjectCreator } = BoudicaCode;

    const MAX_ZIP_BYTES = 200 * 1024 * 1024;   // same as the server's limit
    const ZIP_TYPES = ['application/zip', 'application/x-zip-compressed', 'application/x-zip'];

    function url(path) {
        return (global.OC && OC.generateUrl) ? OC.generateUrl(`/apps/boudicacode${path}`) : `/apps/boudicacode${path}`;
    }

    function token() {
        return (global.OC && OC.requestToken) || '';
    }

    function nameFromFile(fileName) {
        return ProjectCreator.sanitizeName(String(fileName || '').split('/').pop().replace(/\.zip$/i, ''));
    }

    /** POST with upload progress (fetch has none). Resolves with the parsed JSON, rejects with an Error carrying the server's message. */
    function post(path, body, onProgress) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', url(path));
            xhr.setRequestHeader('requesttoken', token());
            if (!(body instanceof FormData)) xhr.setRequestHeader('Content-Type', 'application/json');
            if (onProgress && xhr.upload) {
                xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
                xhr.upload.onload = () => onProgress(1);
            }
            xhr.onload = () => {
                let data = null;
                try { data = JSON.parse(xhr.responseText); } catch (err) { /* not JSON */ }
                if (xhr.status >= 200 && xhr.status < 300 && data) return resolve(data);
                if (xhr.status === 413 && !(data && data.error)) {
                    return reject(new Error('That .zip is larger than this server accepts.'));
                }
                reject(new Error((data && data.error) || `The server answered ${xhr.status}.`));
            };
            xhr.onerror = () => reject(new Error('The server could not be reached.'));
            xhr.send(body instanceof FormData ? body : JSON.stringify(body));
        });
    }

    class ImportProjectDialog {
        constructor() {
            this.el = null;
        }

        open() {
            if (this.el) return;
            this.mode = 'upload';
            this.file = null;          // File from this computer
            this.source = '';          // .zip in Nextcloud
            this.folder = '';          // folder in Nextcloud
            this.destination = '';
            this._render();
        }

        _close() {
            if (this.busy) return;
            if (this.el) this.el.remove();
            this.el = null;
        }

        _render() {
            const pickers = PathPicker.available();
            const overlay = document.createElement('div');
            overlay.className = 'bc-modal-overlay';
            overlay.innerHTML = `
                <div class="bc-modal bc-import" role="dialog" aria-label="Import a project">
                    <h2>Import a project</h2>
                    <div class="bc-import__modes" role="radiogroup">
                        <label><input type="radio" name="bc-import-mode" value="upload" checked> A .zip from this computer</label>
                        <label ${pickers ? '' : 'hidden'}><input type="radio" name="bc-import-mode" value="zip"> A .zip in your files</label>
                        <label ${pickers ? '' : 'hidden'}><input type="radio" name="bc-import-mode" value="folder"> A folder in your files</label>
                    </div>
                    <div class="bc-modal__field" data-show="upload">
                        <span>File</span>
                        <input type="file" accept=".zip,${ZIP_TYPES.join(',')}" data-role="file">
                    </div>
                    <div class="bc-modal__field" data-show="zip">
                        <span>File</span>
                        <div class="bc-modal__location">
                            <span data-role="source-label">None chosen</span>
                            <button type="button" data-action="choose-zip">Choose .zip…</button>
                        </div>
                    </div>
                    <div class="bc-modal__field" data-show="folder">
                        <span>Folder</span>
                        <div class="bc-modal__location">
                            <span data-role="folder-label">None chosen</span>
                            <button type="button" data-action="choose-dir">Choose folder…</button>
                        </div>
                    </div>
                    <label class="bc-modal__field" data-show="upload zip">
                        <span>Project name</span>
                        <input type="text" data-role="name" placeholder="my-app">
                    </label>
                    <div class="bc-modal__field" data-show="upload zip">
                        <span>Location</span>
                        <div class="bc-modal__location">
                            <span data-role="destination-label">/ (top level)</span>
                            <button type="button" data-action="choose-dest" ${pickers ? '' : 'hidden'}>Choose folder…</button>
                        </div>
                    </div>
                    <p class="bc-import__hint" data-role="hint"></p>
                    <p class="bc-modal__error" data-role="error" hidden></p>
                    <div class="bc-modal__actions">
                        <button type="button" data-action="cancel">Cancel</button>
                        <button type="button" data-action="import" class="is-primary">Import</button>
                    </div>
                </div>
            `;
            document.body.appendChild(overlay);
            this.el = overlay;
            const q = (sel) => overlay.querySelector(sel);
            this.nameEl = q('[data-role="name"]');
            this.fileEl = q('[data-role="file"]');
            this.errorEl = q('[data-role="error"]');
            this.hintEl = q('[data-role="hint"]');
            this.importBtn = q('[data-action="import"]');

            overlay.addEventListener('click', (e) => { if (e.target === overlay) this._close(); });
            overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') this._close(); });
            q('[data-action="cancel"]').addEventListener('click', () => this._close());
            this.importBtn.addEventListener('click', () => this._submit());
            for (const radio of overlay.querySelectorAll('input[name="bc-import-mode"]')) {
                radio.addEventListener('change', () => { this.mode = radio.value; this._showMode(); });
            }
            this.fileEl.addEventListener('change', () => {
                this.file = this.fileEl.files && this.fileEl.files[0] ? this.fileEl.files[0] : null;
                if (this.file && !this.nameEl.dataset.touched) this.nameEl.value = nameFromFile(this.file.name);
                this._hideError();
            });
            this.nameEl.addEventListener('input', () => { this.nameEl.dataset.touched = '1'; });
            this.nameEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') this._submit(); });
            q('[data-action="choose-zip"]').addEventListener('click', async () => {
                const path = await PathPicker.pick({ title: 'Choose a .zip to import', mimeTypes: ZIP_TYPES, hide: this.el });
                if (path === null || !this.el) return;
                if (!/\.zip$/i.test(path)) return this._showError('Choose a file ending in .zip.');
                this.source = path;
                q('[data-role="source-label"]').textContent = `/${path}`;
                if (!this.nameEl.dataset.touched) this.nameEl.value = nameFromFile(path);
                this._hideError();
            });
            q('[data-action="choose-dir"]').addEventListener('click', async () => {
                const path = await PathPicker.pick({ title: 'Choose the folder with your code', folder: true, hide: this.el });
                if (path === null || !this.el) return;
                this.folder = path;
                q('[data-role="folder-label"]').textContent = path ? `/${path}` : '/ (top level)';
                this._hideError();
            });
            q('[data-action="choose-dest"]').addEventListener('click', async () => {
                const path = await PathPicker.pick({ title: 'Where should the project go?', folder: true, hide: this.el });
                if (path === null || !this.el) return;
                this.destination = path;
                q('[data-role="destination-label"]').textContent = path ? `/${path}` : '/ (top level)';
            });
            this._showMode();
        }

        _showMode() {
            for (const node of this.el.querySelectorAll('[data-show]')) {
                node.hidden = !node.dataset.show.split(' ').includes(this.mode);
            }
            this.hintEl.textContent = this.mode === 'folder'
                ? 'The folder stays where it is and nothing in it is changed; Boudica Code adds one small file, .boudica_project.json.'
                : 'The .zip is unpacked into a new folder. Left out: .git, node_modules, virtual environments and caches. Up to 5,000 files, 200 MB zipped.';
            this.importBtn.textContent = this.mode === 'folder' ? 'Open as project' : 'Import';
            this._hideError();
        }

        _showError(message) {
            this.errorEl.textContent = message;
            this.errorEl.hidden = false;
        }

        _hideError() {
            this.errorEl.hidden = true;
        }

        _setBusy(busy, label) {
            this.busy = busy;
            for (const b of this.el.querySelectorAll('button, input')) b.disabled = busy;
            this.importBtn.textContent = busy ? label : (this.mode === 'folder' ? 'Open as project' : 'Import');
        }

        async _submit() {
            if (this.busy) return;
            let request;
            if (this.mode === 'folder') {
                if (!this.folder) return this._showError('Choose the folder with your code.');
                request = () => post('/open-folder', { path: this.folder });
            } else {
                const name = ProjectCreator.sanitizeName(this.nameEl.value.trim());
                if (this.mode === 'upload' && !this.file) return this._showError('Choose a .zip file.');
                if (this.mode === 'zip' && !this.source) return this._showError('Choose a .zip in your files.');
                if (!name) return this._showError('Give the project a name (letters, numbers, dashes).');
                if (this.mode === 'upload') {
                    if (!/\.zip$/i.test(this.file.name)) return this._showError('Choose a file ending in .zip.');
                    if (this.file.size > MAX_ZIP_BYTES) return this._showError('That .zip is larger than 200 MB.');
                    const form = new FormData();
                    form.append('zip', this.file, this.file.name);
                    form.append('name', name);
                    form.append('parent', this.destination);
                    request = () => post('/import-zip', form, (share) => {
                        this.importBtn.textContent = share < 1 ? `Uploading ${Math.round(share * 100)}%…` : 'Unpacking…';
                    });
                } else {
                    request = () => post('/import-zip', { name, parent: this.destination, source: this.source });
                }
            }

            this._hideError();
            this._setBusy(true, this.mode === 'folder' ? 'Opening…' : this.mode === 'zip' ? 'Unpacking…' : 'Uploading…');
            let result;
            try {
                result = await request();
            } catch (err) {
                this._setBusy(false);
                return this._showError(err.message);
            }
            this._setBusy(false);
            this._close();

            // Lists (switcher, file tree) refresh either way; the switch can
            // be declined when files elsewhere have unsaved changes.
            bus.emit(EVENTS.CHAT_COMMAND_EXECUTED, { command: 'new', result: { projectRoot: result.projectRoot } });
            const switched = AppState.getProjectRoot() === result.projectRoot || AppState.setProjectRoot(result.projectRoot);
            if (BoudicaCode.chatPanel) BoudicaCode.chatPanel.showImportSummary(result, { mode: this.mode, switched });
            if (switched && result.readme) bus.emit(EVENTS.FILE_OPEN_REQUESTED, { path: result.readme });
        }
    }

    BoudicaCode.ImportProjectDialog = new ImportProjectDialog();
})(window);
