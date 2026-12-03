/**
 * memoryDialogs.js
 *
 * The two project-memory dialogs (see projectMemory.js):
 *   MemoryPanel   "Project memory": outstanding items (tick off, edit,
 *                 remove, start on one), rules (optionally for some files
 *                 only), facts, and recently done items. Each rule and fact
 *                 says when it was last used, and is flagged when it hasn't
 *                 been for a long while, so the list can be kept tidy.
 *   HandoffDialog "Save for next time": Boudica's draft of where things
 *                 stand plus the outstanding list, for the person to edit
 *                 before anything is saved.
 *
 * Everything the person or the model wrote is put in with textContent /
 * value, never as HTML.
 *
 * Classic script — load after projectMemory.js, before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const { ProjectMemory } = BoudicaCode;

    /** Small DOM helper: el('button', { class: 'x', onclick: fn }, 'text', child, ...). */
    function el(tag, attrs = {}, ...children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs || {})) {
            if (value === undefined || value === null || value === false) continue;
            if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
            else if (key === 'class') node.className = value;
            else if (key === 'value') node.value = value;
            else node.setAttribute(key, value === true ? '' : value);
        }
        for (const child of children.flat()) {
            if (child === null || child === undefined || child === false) continue;
            node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
        }
        return node;
    }

    function openOverlay(label, onClose) {
        const overlay = el('div', { class: 'bc-modal-overlay' });
        const card = el('div', { class: 'bc-modal bc-modal--wide', role: 'dialog', 'aria-label': label, tabindex: '-1' });
        overlay.appendChild(card);
        document.body.appendChild(overlay);
        let closed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            overlay.remove();
            if (onClose) onClose();
        };
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
        overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
        return { overlay, card, close };
    }

    // ─── Project memory panel ─────────────────────────────────────────

    class MemoryPanel {
        /**
         * @param {WebDavClient} davClient - rooted at the current project
         * @param {{onStart: (task) => void, onChange: () => void}} hooks
         */
        constructor(davClient, hooks = {}) {
            this.davClient = davClient;
            this.hooks = hooks;
            this.items = [];
        }

        async open() {
            const { card, close } = openOverlay('Project memory', () => this.hooks.onChange && this.hooks.onChange());
            this.card = card;
            this.close = close;
            card.focus();
            card.appendChild(el('p', { class: 'bc-memory__hint' }, 'Loading…'));
            await this._reload();
        }

        async _reload() {
            try {
                this.items = await ProjectMemory.list(this.davClient);
                this.error = '';
            } catch (err) {
                this.error = err.message;
            }
            this._render();
        }

        async _act(fn) {
            try {
                await fn();
                await this._reload();
            } catch (err) {
                this.error = err.message;
                this._render();
            }
        }

        _render() {
            const card = this.card;
            card.textContent = '';
            const byKind = (kind, status) => this.items.filter((i) => i.kind === kind && (!status || status.includes(i.status)));
            const open = byKind('task', ['active']);
            const done = byKind('task', ['retired']).reverse();
            const rules = byKind('rule', ['active', 'rejected']);
            const facts = byKind('fact', ['active', 'rejected']);
            const handoff = byKind('handoff', ['active'])[0];

            card.appendChild(el('div', { class: 'bc-memory__head' },
                el('h2', {}, 'Project memory'),
                el('button', { type: 'button', class: 'bc-memory__close', 'aria-label': 'Close', onclick: () => this.close() }, '×')));
            card.appendChild(el('p', { class: 'bc-memory__hint' },
                'Only you see these, even on a shared project. Rules and facts are given to Boudica with your requests in this project.'));
            if (this.error) card.appendChild(el('p', { class: 'bc-modal__error' }, this.error));

            const body = el('div', { class: 'bc-memory__body' });
            card.appendChild(body);

            // Outstanding
            body.appendChild(el('h3', {}, 'Outstanding'));
            if (handoff) {
                body.appendChild(el('p', { class: 'bc-memory__handoff' },
                    el('strong', {}, `Last saved ${handoff.created}: `), handoff.content));
            }
            const openList = el('ul', { class: 'bc-memory__list' });
            if (!open.length) openList.appendChild(el('li', { class: 'bc-memory__empty' }, 'Nothing outstanding.'));
            for (const task of open) openList.appendChild(this._taskRow(task));
            body.appendChild(openList);
            body.appendChild(this._addForm('task', 'Add something still to do…', true));

            // Rules
            body.appendChild(el('h3', {}, 'Rules for this project'));
            const ruleList = el('ul', { class: 'bc-memory__list' });
            if (!rules.length) ruleList.appendChild(el('li', { class: 'bc-memory__empty' }, 'No rules yet, e.g. "Use pytest for tests" or "Indent with tabs".'));
            for (const rule of rules) ruleList.appendChild(this._itemRow(rule, true));
            body.appendChild(ruleList);
            body.appendChild(this._addForm('rule', 'Add a rule…', true));

            // Facts
            body.appendChild(el('h3', {}, 'Facts about this project'));
            const factList = el('ul', { class: 'bc-memory__list' });
            if (!facts.length) factList.appendChild(el('li', { class: 'bc-memory__empty' }, 'No facts yet, e.g. "The database is Postgres 16".'));
            for (const fact of facts) factList.appendChild(this._itemRow(fact, false));
            body.appendChild(factList);
            body.appendChild(this._addForm('fact', 'Add a fact…', false));

            // Done
            if (done.length) {
                const details = el('details', { class: 'bc-memory__done' }, el('summary', {}, `Done recently (${done.length})`));
                const doneList = el('ul', { class: 'bc-memory__list' });
                for (const task of done) {
                    doneList.appendChild(el('li', { class: 'bc-memory__row is-done' },
                        el('span', { class: 'bc-memory__text' }, task.content),
                        el('span', { class: 'bc-memory__actions' },
                            el('button', { type: 'button', onclick: () => this._act(() => ProjectMemory.setTaskDone(task.id, false)) }, 'Reopen'))));
                }
                details.appendChild(doneList);
                body.appendChild(details);
            }
        }

        _taskRow(task) {
            const row = el('li', { class: 'bc-memory__row' });
            const files = task.applies_to ? el('span', { class: 'bc-memory__meta' }, task.applies_to) : null;
            const stale = el('span', { class: 'bc-memory__stale' });
            ProjectMemory.staleReason(this.davClient, task).then((why) => {
                if (why) stale.textContent = `May be out of date: ${why}`;
            });
            row.append(
                el('input', {
                    type: 'checkbox',
                    title: 'Done',
                    'aria-label': 'Done',
                    onchange: () => this._act(() => ProjectMemory.setTaskDone(task.id, true)),
                }),
                el('span', { class: 'bc-memory__text' }, task.content, files, stale),
                el('span', { class: 'bc-memory__actions' },
                    el('button', { type: 'button', class: 'is-primary', onclick: () => { this.close(); this.hooks.onStart && this.hooks.onStart(task); } }, 'Start on this'),
                    el('button', { type: 'button', onclick: () => this._edit(row, task, true) }, 'Edit'),
                    el('button', { type: 'button', onclick: () => this._act(() => ProjectMemory.remove(task.id)) }, 'Remove')));
            return row;
        }

        _itemRow(item, withFiles) {
            const row = el('li', { class: 'bc-memory__row' });
            const notes = [];
            if (item.status === 'rejected') {
                notes.push(el('span', { class: 'bc-memory__stale' }, 'Not used: it did not pass the safety check. Edit or remove it.'));
            } else if (item.last_used) {
                notes.push(el('span', { class: 'bc-memory__meta' }, `last used ${item.last_used}`));
            } else {
                notes.push(el('span', { class: 'bc-memory__meta' }, 'not used yet'));
            }
            if (item.status !== 'rejected' && ProjectMemory.unusedFor(item)) {
                notes.push(el('span', { class: 'bc-memory__stale' }, 'Not used for over 60 days: still needed?'));
            }
            row.append(
                el('span', { class: 'bc-memory__text' }, item.content,
                    withFiles && item.applies_to ? el('span', { class: 'bc-memory__meta' }, `only for ${item.applies_to}`) : null,
                    notes),
                el('span', { class: 'bc-memory__actions' },
                    el('button', { type: 'button', onclick: () => this._edit(row, item, withFiles) }, 'Edit'),
                    el('button', { type: 'button', onclick: () => this._act(() => ProjectMemory.remove(item.id)) }, 'Remove')));
            return row;
        }

        _edit(row, item, withFiles) {
            const text = el('input', { type: 'text', value: item.content, maxlength: '600' });
            const files = withFiles ? el('input', { type: 'text', value: item.applies_to || '', placeholder: filesPlaceholder(item.kind) }) : null;
            const save = () => this._act(() => ProjectMemory.update(item.id, text.value, files ? files.value : ''));
            text.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
            row.textContent = '';
            row.append(el('span', { class: 'bc-memory__edit' }, text, files),
                el('span', { class: 'bc-memory__actions' },
                    el('button', { type: 'button', class: 'is-primary', onclick: save }, 'Save'),
                    el('button', { type: 'button', onclick: () => this._render() }, 'Cancel')));
            text.focus();
        }

        _addForm(kind, placeholder, withFiles) {
            const text = el('input', { type: 'text', placeholder, maxlength: '600' });
            const files = withFiles ? el('input', { type: 'text', placeholder: filesPlaceholder(kind) }) : null;
            const add = () => {
                if (!text.value.trim()) return;
                this._act(() => ProjectMemory.add(this.davClient, kind, text.value, files ? files.value : ''));
            };
            text.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
            return el('div', { class: 'bc-memory__add' }, text, files,
                el('button', { type: 'button', onclick: add }, 'Add'));
        }
    }

    function filesPlaceholder(kind) {
        return kind === 'task' ? 'Files it is about (optional)' : 'Only for files (optional), e.g. src/api/**';
    }

    // ─── Save for next time ───────────────────────────────────────────

    class HandoffDialog {
        /**
         * @param {WebDavClient} davClient
         * @param {{summary: string, openTasks: object[], newItems: {content, files}[], notes: string[]}} draft
         * @param {{onSaved: () => void}} hooks
         */
        constructor(davClient, draft, hooks = {}) {
            this.davClient = davClient;
            this.draft = draft;
            this.hooks = hooks;
        }

        open() {
            const { card, close } = openOverlay('Save for next time');
            this.close = close;
            card.appendChild(el('div', { class: 'bc-memory__head' },
                el('h2', {}, 'Save for next time'),
                el('button', { type: 'button', class: 'bc-memory__close', 'aria-label': 'Close', onclick: close }, '×')));
            card.appendChild(el('p', { class: 'bc-memory__hint' },
                'Check Boudica\'s draft. Edit anything, remove what is not outstanding, add what is missing. ' +
                'Next time you open this project it starts from here. Only you see it.'));
            for (const note of this.draft.notes || []) card.appendChild(el('p', { class: 'bc-memory__note' }, note));

            this.summaryEl = el('textarea', { rows: '3', maxlength: '600', placeholder: 'Where things stand' });
            this.summaryEl.value = this.draft.summary || '';
            card.appendChild(el('label', { class: 'bc-modal__field' }, el('span', {}, 'Where things stand'), this.summaryEl));

            card.appendChild(el('div', { class: 'bc-modal__field' }, el('span', {}, 'Still to do')));
            this.listEl = el('ul', { class: 'bc-memory__list' });
            for (const task of this.draft.openTasks || []) this._addRow({ id: task.id, content: task.content, files: task.applies_to || '' });
            for (const item of this.draft.newItems || []) this._addRow({ id: 0, content: item.content, files: item.files, isNew: true });
            card.appendChild(this.listEl);
            card.appendChild(el('button', { type: 'button', class: 'bc-memory__add-row', onclick: () => this._addRow({ id: 0, content: '', files: '' }, true) }, '+ Add an item'));

            this.errorEl = el('p', { class: 'bc-modal__error', hidden: true });
            card.appendChild(this.errorEl);
            this.saveBtn = el('button', { type: 'button', class: 'is-primary', onclick: () => this._save() }, 'Save');
            card.appendChild(el('div', { class: 'bc-modal__actions' },
                el('button', { type: 'button', onclick: close }, 'Cancel'), this.saveBtn));
            this.summaryEl.focus();
        }

        _addRow(item, focus = false) {
            const text = el('input', { type: 'text', value: item.content, maxlength: '600', placeholder: 'What to pick up' });
            const files = el('input', { type: 'text', value: item.files, placeholder: 'Files (optional)' });
            const row = el('li', { class: 'bc-memory__row' },
                el('span', { class: 'bc-memory__edit' }, text, files),
                item.isNew ? el('span', { class: 'bc-memory__badge' }, 'new') : null,
                el('span', { class: 'bc-memory__actions' },
                    el('button', { type: 'button', 'aria-label': 'Remove', onclick: () => row.remove() }, 'Remove')));
            row._item = { id: item.id, text, files };
            this.listEl.appendChild(row);
            if (focus) text.focus();
        }

        async _save() {
            const tasks = Array.from(this.listEl.children)
                .map((row) => row._item)
                .filter((i) => i && i.text.value.trim())
                .map((i) => ({ id: i.id || 0, content: i.text.value.trim(), files: i.files.value.trim() }));
            const summary = this.summaryEl.value.trim();
            if (!summary && !tasks.length) {
                this._error('Write where things stand, or add at least one item.');
                return;
            }
            this.saveBtn.disabled = true;
            try {
                await ProjectMemory.saveHandoff(this.davClient, summary, tasks);
                this.close();
                this.hooks.onSaved && this.hooks.onSaved(tasks.length);
            } catch (err) {
                this.saveBtn.disabled = false;
                this._error(err.message);
            }
        }

        _error(text) {
            this.errorEl.textContent = text;
            this.errorEl.hidden = false;
        }
    }

    BoudicaCode.MemoryPanel = MemoryPanel;
    BoudicaCode.HandoffDialog = HandoffDialog;
    BoudicaCode.memoryEl = el;
})(window);
