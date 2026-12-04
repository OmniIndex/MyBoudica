/**
 * proposalCard.js
 *
 * The review card for a proposed change (step 1 of the 2026-12-03 "more
 * intuitive" work): Boudica never writes a file by itself any more. Every
 * new file and every edit arrives as a card in the chat with its diff, and
 * nothing is saved until the person presses Apply.
 *
 *   Apply            save every file in the card (chatPanel does the
 *                    writing, backups and checks; see _applyProposal)
 *   Discard          nothing is saved
 *   Ask for changes  a short request; Boudica revises the proposal and a
 *                    new card replaces this one
 *   Review in editor each file opens as a diff tab in the editor
 *                    (editorPanel.js openReview), where the proposed side
 *                    can be edited before Apply; a single-file proposal
 *                    opens there by itself. The card and the tab share the
 *                    same file objects, so an edit there is what Apply saves.
 *
 * The card's line in the session transcript ("Save for next time") says
 * what was proposed and whether it was applied, so an unapplied change
 * can become an outstanding item.
 *
 * Classic script — load after diffUtil.js and memoryDialogs.js (uses
 * BoudicaCode.memoryEl), before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const { DiffUtil } = BoudicaCode;

    const MAX_SHOWN_LINES_PER_FILE = 400;
    const OPEN_FILES_AT_MOST = 2;   // more files than this start folded

    function el(...args) {
        return BoudicaCode.memoryEl(...args);
    }

    function fileStats(file, diff) {
        if (file.before === null) {
            const n = String(file.after).replace(/\n$/, '').split('\n').length;
            return `new file, ${n} line${n === 1 ? '' : 's'}`;
        }
        if (diff.tooLarge) return 'large change';
        return `+${diff.added} −${diff.removed}`;
    }

    function renderDiff(file) {
        const diff = DiffUtil.hunks(file.before, file.after, 3);
        const body = el('div', { class: 'bc-diff' });
        if (diff.tooLarge) {
            body.appendChild(el('div', { class: 'bc-diff__note' }, 'Too large to show here. Apply it, then compare with the backup (/restore undoes it).'));
            return { diff, body };
        }
        if (!diff.hunks.length) {
            body.appendChild(el('div', { class: 'bc-diff__note' }, 'No changes.'));
            return { diff, body };
        }
        let shown = 0;
        let hidden = 0;
        diff.hunks.forEach((hunk, index) => {
            if (index > 0) body.appendChild(el('div', { class: 'bc-diff__gap' }, '⋯'));
            for (const op of hunk.lines) {
                if (shown >= MAX_SHOWN_LINES_PER_FILE) {
                    hidden++;
                    continue;
                }
                shown++;
                const sign = op.type === 'add' ? '+' : op.type === 'remove' ? '−' : ' ';
                body.appendChild(el('div', { class: `bc-diff__line bc-diff__line--${op.type}` },
                    el('span', { class: 'bc-diff__no' }, String(op.type === 'remove' ? op.oldNo : op.newNo)),
                    el('span', { class: 'bc-diff__sign' }, sign),
                    el('span', { class: 'bc-diff__text' }, op.line)));
            }
        });
        if (hidden) body.appendChild(el('div', { class: 'bc-diff__note' }, `… ${hidden} more line(s), visible in the editor after Apply.`));
        return { diff, body };
    }

    class ProposalCard {
        /**
         * @param {object} opts
         * @param {string} opts.title - e.g. "Proposed change" (shown with "not saved yet")
         * @param {string} [opts.instruction] - what was asked, shown under the title
         * @param {Array<{path: string, before: string|null, after: string}>} opts.files - before null = new file
         * @param {(card: ProposalCard) => void} opts.onApply
         * @param {(card: ProposalCard) => void} opts.onDiscard
         * @param {(card: ProposalCard, request: string) => void} [opts.onRefine] - none = no "Ask for changes"
         * @param {(card: ProposalCard) => void} [opts.onReview] - "Review in editor"
         * @param {(card: ProposalCard) => void} [opts.onFinish] - applied, discarded or replaced
         */
        constructor(opts) {
            ProposalCard._next = (ProposalCard._next || 0) + 1;
            this.id = `p${ProposalCard._next}`;
            this.opts = opts;
            this.fileEls = new Map();   // path -> { details, summaryStats, body }
            this.files = opts.files;
            this.state = 'pending';
            this.el = this._render();
            this._setTranscript();
        }

        _render() {
            const fold = this.files.length > OPEN_FILES_AT_MOST;
            const fileBlocks = this.files.map((file) => {
                const { diff, body } = renderDiff(file);
                const stats = el('span', { class: 'bc-proposal__stats' }, fileStats(file, diff));
                const details = el('details', { class: 'bc-proposal__file' },
                    el('summary', {},
                        el('span', { class: 'bc-proposal__path' }, file.path),
                        stats),
                    body);
                if (!fold) details.open = true;
                this.fileEls.set(file.path, { details, stats, body });
                return details;
            });

            this.statusEl = el('div', { class: 'bc-proposal__status' }, 'Not saved yet. Check it, then Apply.');
            this.noteEl = el('div', { class: 'bc-proposal__note', hidden: true });
            this.applyBtn = el('button', { type: 'button', class: 'bc-proposal__apply', onclick: () => this.opts.onApply(this) }, 'Apply');
            this.discardBtn = el('button', { type: 'button', onclick: () => this.opts.onDiscard(this) }, 'Discard');
            this.refineBtn = this.opts.onRefine
                ? el('button', { type: 'button', onclick: () => this._toggleRefine(true) }, 'Ask for changes')
                : null;
            this.reviewBtn = this.opts.onReview
                ? el('button', { type: 'button', onclick: () => this.opts.onReview(this) }, 'Review in editor')
                : null;
            this.actionsEl = el('div', { class: 'bc-proposal__actions' }, ...this._defaultActions());

            this.refineInput = el('textarea', { rows: '2', placeholder: 'What should be different? (Enter to send)' });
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

            return el('div', { class: 'bc-chat__message bc-chat__message--bot bc-proposal' },
                el('div', { class: 'bc-proposal__title' }, this.opts.title),
                this.opts.instruction ? el('div', { class: 'bc-proposal__instruction' }, this.opts.instruction) : null,
                ...fileBlocks,
                this.statusEl,
                this.noteEl,
                this.actionsEl,
                this.refineEl);
        }

        _defaultActions() {
            return [this.applyBtn, this.discardBtn, this.refineBtn, this.reviewBtn].filter(Boolean);
        }

        /**
         * `file.after` was edited in the editor's review tab: redraw its diff
         * here so the card shows what Apply will save.
         */
        refreshFile(file) {
            const entry = this.fileEls.get(file.path);
            if (!entry || this.state !== 'pending') return;
            const { diff, body } = renderDiff(file);
            entry.body.replaceWith(body);
            entry.body = body;
            entry.stats.textContent = `${fileStats(file, diff)} · edited by you`;
            this.edited = true;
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

        _setTranscript() {
            const paths = this.files.map((f) => f.path).join(', ');
            const what = this.files.every((f) => f.before === null) ? `Proposed new file(s) ${paths}` : `Proposed changes to ${paths}`;
            const state = {
                pending: 'not applied yet',
                applied: 'applied',
                discarded: 'discarded by the person, not applied',
                replaced: 'replaced by a revised proposal',
            }[this.state];
            this.el.dataset.transcript = `${what}${this.opts.instruction ? `: ${this.opts.instruction}` : ''}${this.edited ? ' (the person edited it)' : ''} (${state}).`;
        }

        /** Shows a note under the diff; `actions` (buttons) replace Apply/Discard/Ask while it is shown. */
        showNote(text, tone = 'warning', actions = null) {
            this.noteEl.hidden = !text;
            this.noteEl.textContent = text || '';
            this.noteEl.className = `bc-proposal__note bc-proposal__note--${tone}`;
            if (actions) {
                this.actionsEl.replaceChildren(...actions);
            } else {
                this.actionsEl.replaceChildren(...this._defaultActions());
            }
        }

        setBusy(busy, text) {
            for (const b of this.actionsEl.querySelectorAll('button')) b.disabled = busy;
            if (text) this.statusEl.textContent = text;
        }

        /** Final state: buttons go, the status says what happened. */
        finish(state, text, tone = 'neutral') {
            this.state = state;
            this.statusEl.textContent = text;
            this.statusEl.className = `bc-proposal__status bc-proposal__status--${tone}`;
            this.actionsEl.remove();
            this.refineEl.remove();
            this.noteEl.hidden = true;
            this.el.classList.add(`bc-proposal--${state}`);
            if (state !== 'applied') {
                for (const d of this.el.querySelectorAll('details')) d.open = false;
            }
            this._setTranscript();
            if (this.opts.onFinish) this.opts.onFinish(this);
        }
    }

    BoudicaCode.ProposalCard = ProposalCard;
})(window);
