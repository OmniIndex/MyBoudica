/**
 * planCard.js
 *
 * The checklist for plan -> check -> do (step 4) and for a documentation
 * plan (step 5): one row per file, each with a tick box, the file's path
 * and what it gets, both editable. The person unticks what they don't want,
 * edits a line, adds a file, then presses Go. While it runs each row shows
 * its progress; afterwards unticked rows stay, with "Do the rest".
 *
 * Nothing here writes files: Go hands the ticked rows to chatPanel.js,
 * which writes each file and shows them all in one review card.
 *
 * The card's line in the session transcript says what was planned and
 * what was done, so "Save for next time" can turn the rest into
 * outstanding items.
 *
 * Classic script — load after memoryDialogs.js (BoudicaCode.memoryEl),
 * before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    function el(...args) {
        return BoudicaCode.memoryEl(...args);
    }

    class PlanCard {
        /**
         * @param {object} opts
         * @param {string} opts.title - e.g. "Plan" or "Documentation plan"
         * @param {string} opts.request - what was asked
         * @param {Array<{action: string, path: string, what: string, ticked?: boolean}>} opts.steps
         * @param {string} [opts.note] - shown under the title
         * @param {number} opts.maxRun - most rows Go runs at once
         * @param {(card: PlanCard, rows: object[]) => void} opts.onGo
         * @param {(card: PlanCard, request: string) => void} [opts.onRefine]
         * @param {string} [opts.goLabel] - default "Go"
         */
        constructor(opts) {
            this.opts = opts;
            this.rows = [];
            this.state = 'pending';
            this.el = this._render();
            for (const s of opts.steps) this._addRow(s);
            this._update();
        }

        _render() {
            this.listEl = el('ol', { class: 'bc-plan__list' });
            this.noteEl = el('div', { class: 'bc-proposal__note', hidden: true });
            this.statusEl = el('div', { class: 'bc-proposal__status' }, 'Nothing is written yet. Untick or edit lines, then Go.');
            this.goBtn = el('button', { type: 'button', class: 'bc-proposal__apply', onclick: () => this._go() }, 'Go');
            this.addBtn = el('button', { type: 'button', onclick: () => { this._addRow({ action: 'create', path: '', what: '', ticked: true }, true); this._update(); } }, 'Add a file');
            this.refineBtn = this.opts.onRefine
                ? el('button', { type: 'button', onclick: () => this._toggleRefine(true) }, 'Ask for changes')
                : null;
            this.discardBtn = el('button', { type: 'button', onclick: () => this.finish('discarded', 'Plan discarded. Nothing was written.') }, 'Discard');
            this.actionsEl = el('div', { class: 'bc-proposal__actions' }, this.goBtn, this.addBtn, this.refineBtn, this.discardBtn);

            this.refineInput = el('textarea', { rows: '2', placeholder: 'What should be different in the plan? (Enter to send)' });
            this.refineInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    this._sendRefine();
                }
            });
            this.refineEl = el('div', { class: 'bc-proposal__refine', hidden: true },
                this.refineInput,
                el('div', { class: 'bc-proposal__actions' },
                    el('button', { type: 'button', class: 'bc-proposal__apply', onclick: () => this._sendRefine() }, 'Send'),
                    el('button', { type: 'button', onclick: () => this._toggleRefine(false) }, 'Cancel')));

            const card = el('div', { class: 'bc-chat__message bc-chat__message--bot bc-proposal bc-plan' },
                el('div', { class: 'bc-proposal__title' }, this.opts.title),
                el('div', { class: 'bc-proposal__instruction' }, this.opts.request),
                this.opts.note ? el('div', { class: 'bc-plan__note' }, this.opts.note) : null,
                this.listEl,
                this.statusEl,
                this.noteEl,
                this.actionsEl,
                this.refineEl);
            return card;
        }

        _addRow(step, focus = false) {
            const row = { action: step.action, path: step.path, what: step.what, status: '', done: false };
            const box = el('input', { type: 'checkbox' });
            box.checked = step.ticked !== false;
            const action = el('span', { class: `bc-plan__action bc-plan__action--${step.action}` }, step.action === 'change' ? 'change' : 'new');
            const path = el('input', { type: 'text', class: 'bc-plan__path', value: step.path, placeholder: 'path/to/file.ext', 'aria-label': 'File' });
            const what = el('input', { type: 'text', class: 'bc-plan__what', value: step.what, placeholder: 'What this file gets', 'aria-label': 'What it gets' });
            const status = el('span', { class: 'bc-plan__status' });
            const remove = el('button', { type: 'button', class: 'bc-plan__remove', title: 'Remove this line', onclick: () => {
                this.rows = this.rows.filter((r) => r !== row);
                li.remove();
                this._update();
            } }, '×');
            const li = el('li', { class: 'bc-plan__row' },
                el('label', { class: 'bc-plan__tick' }, box, action),
                el('div', { class: 'bc-plan__fields' }, path, what),
                status, remove);
            box.addEventListener('change', () => this._update());
            path.addEventListener('input', () => { row.path = path.value.trim(); this._update(); });
            what.addEventListener('input', () => { row.what = what.value.trim(); });
            Object.assign(row, { li, box, actionEl: action, pathEl: path, whatEl: what, statusEl: status, removeEl: remove });
            this.rows.push(row);
            this.listEl.appendChild(li);
            if (focus) path.focus();
            return row;
        }

        /** Rows that Go would run now. */
        ticked() {
            return this.rows.filter((r) => r.box.checked && !r.done && r.path);
        }

        _update() {
            const n = this.ticked().length;
            const max = this.opts.maxRun;
            this.goBtn.textContent = `${this.opts.goLabel || 'Go'}${n ? ` (${n} file${n === 1 ? '' : 's'})` : ''}`;
            this.goBtn.disabled = n === 0 || n > max;
            if (n > max) {
                this.showNote(`At most ${max} files at a time: untick ${n - max}, then Go. The rest stay here for a second round.`, 'warning');
            } else if (this.noteEl.dataset.kind === 'limit') {
                this.showNote('');
            }
            if (n > max) this.noteEl.dataset.kind = 'limit';
            this._setTranscript();
        }

        _toggleRefine(show) {
            this.refineEl.hidden = !show;
            this.actionsEl.hidden = show;
            if (show) this.refineInput.focus();
        }

        _sendRefine() {
            const request = this.refineInput.value.trim();
            if (!request) return;
            this._toggleRefine(false);
            this.opts.onRefine(this, request);
        }

        _go() {
            const rows = this.ticked();
            if (!rows.length || rows.length > this.opts.maxRun) return;
            for (const r of rows) r.action = r.actionEl.textContent === 'change' ? 'change' : 'create';
            this.opts.onGo(this, rows);
        }

        /** While running: buttons and fields locked; `text` as the status. */
        setBusy(busy, text) {
            for (const b of this.actionsEl.querySelectorAll('button')) b.disabled = busy;
            for (const r of this.rows) {
                r.box.disabled = busy || r.done;
                r.pathEl.disabled = busy || r.done;
                r.whatEl.disabled = busy || r.done;
                r.removeEl.disabled = busy || r.done;
            }
            if (text) this.statusEl.textContent = text;
            if (!busy) this._update();
        }

        /** The row's action as the app found it ("change" when the file exists). */
        setAction(row, action) {
            row.action = action;
            row.actionEl.textContent = action === 'change' ? 'change' : 'new';
            row.actionEl.className = `bc-plan__action bc-plan__action--${action}`;
        }

        /** tone: working | done | failed | neutral */
        setRowStatus(row, text, tone = 'neutral') {
            row.status = text;
            row.statusEl.textContent = text;
            row.statusEl.className = `bc-plan__status bc-plan__status--${tone}`;
            if (tone === 'done') {
                row.done = true;
                row.box.checked = true;
                row.box.disabled = true;
                row.pathEl.disabled = true;
                row.whatEl.disabled = true;
                row.removeEl.disabled = true;
            }
            this._setTranscript();
        }

        showNote(text, tone = 'neutral') {
            this.noteEl.hidden = !text;
            this.noteEl.textContent = text || '';
            this.noteEl.className = `bc-proposal__note bc-proposal__note--${tone}`;
            delete this.noteEl.dataset.kind;
        }

        /** After a run: the rest (unticked or failed) can still be done. */
        afterRun(text) {
            const left = this.rows.filter((r) => !r.done && r.path);
            this.statusEl.textContent = text;
            if (!left.length) {
                this.finish('done', text, 'success');
                return;
            }
            for (const r of left) r.box.checked = true;
            this.goBtn.dataset.rest = '1';
            this.opts.goLabel = 'Do the rest';
            this.setBusy(false);
        }

        finish(state, text, tone = 'neutral') {
            this.state = state;
            this.statusEl.textContent = text;
            this.statusEl.className = `bc-proposal__status bc-proposal__status--${tone}`;
            this.actionsEl.remove();
            this.refineEl.remove();
            for (const r of this.rows) {
                r.box.disabled = true;
                r.pathEl.disabled = true;
                r.whatEl.disabled = true;
                r.removeEl.remove();
            }
            this.el.classList.add(`bc-proposal--${state}`);
            this._setTranscript();
        }

        _setTranscript() {
            const parts = this.rows.filter((r) => r.path).map((r) => {
                const what = r.what ? `: ${r.what}` : '';
                const state = r.done ? 'written, shown for review'
                    : r.status && /fail|couldn|skip/i.test(r.status) ? `not done (${r.status})`
                    : this.state === 'discarded' ? 'not done (plan discarded)'
                    : r.box.checked ? 'not done yet' : 'not done (unticked by the person)';
                return `${r.path}${what} [${state}]`;
            });
            this.el.dataset.transcript = `${this.opts.title} for "${this.opts.request}": ${parts.join('; ')}.`;
        }
    }

    BoudicaCode.PlanCard = PlanCard;
})(window);
