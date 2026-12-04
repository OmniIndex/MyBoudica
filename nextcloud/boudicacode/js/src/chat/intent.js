/**
 * intent.js
 *
 * What the person wants from a message typed without a /command (step 1 of
 * the 2026-12-03 "more intuitive" work): an answer, a change to existing
 * files, or a new file. Decided by one short model call, in whatever
 * language the person writes — never by word lists (the old English-only
 * "create|build|make..." regex is gone).
 *
 *   question  explanation, advice, review, information — even about the open
 *             file. Nothing is written.
 *   change    existing files to change (default: the open file), at most 3.
 *   create    one new file or program.
 *   task      several files created or changed together, or a plan asked
 *             for first: plan -> check -> do (planner.js, step 4).
 *   docs      documentation of the project or part of it (docsWriter.js,
 *             step 5).
 *
 * The same call restates the request as one clear instruction, which the
 * edit prompt uses (it replaced the separate "clarify" call for free text,
 * so an edit costs no more requests than before).
 *
 * When the model can't tell, or its reply can't be read, the message is
 * answered as a question: answering never changes a file, and the answer
 * offers "Change <file> instead".
 *
 * Classic script — load after boudicaApi.js, before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    const MAX_LISTED_FILES = 120;
    const MAX_CHANGE_FILES = 3;   // one request changes at most this many files (multi-file plans are a later step)

    // The intent call only needs to see what the output points at.
    const MAX_INTENT_TERMINAL_CHARS = 3000;

    function buildIntentPrompt({ message, openFile, selection, files, terminal }) {
        const listed = (files || []).slice(0, MAX_LISTED_FILES);
        const more = (files || []).length > listed.length ? `\n(and ${files.length - listed.length} more)` : '';
        return (
            `No Memory\n\n` +
            `Decide what the person wants from Boudica Code, a code editor with an assistant. ` +
            `Their message can be in any language.\n\n` +
            `Open file: ${openFile || 'none'}\n` +
            `Selected lines: ${selection ? `${selection.startLine}-${selection.endLine}` : 'none'}\n` +
            `Files in the project:\n${listed.length ? listed.join('\n') : '(none)'}${more}\n\n` +
            `Message:\n"""\n${message}\n"""\n\n` +
            (terminal
                ? BoudicaCode.PromptBuilder.filesPart(BoudicaCode.PromptBuilder.terminalBlock(
                    terminal.length <= MAX_INTENT_TERMINAL_CHARS ? terminal : `${terminal.slice(0, MAX_INTENT_TERMINAL_CHARS)}\n[... more output]`)) + '\n\n'
                : '') +
            `Reply with JSON only, no other text:\n` +
            `{"intent": "question" or "change" or "create" or "task" or "docs", "files": [...], "sure": true or false, "instruction": "..."}\n\n` +
            `- "question": they want an answer: an explanation, advice, a review, an opinion or ` +
            `information, including about the open file or the selected lines. Nothing gets written. Asking ` +
            `whether something could or should be changed, or how to do it, is a question.\n` +
            `- "change": they ask for code in existing files to be changed: fix, add to, remove, rename, ` +
            `refactor, reformat, comment. "files": the existing files that would be written, exactly as in the ` +
            `list (tests go in a test file, not in the code they test); when they name none, the open file.\n` +
            `- "create": they ask for one new file or a small program in one file that does not exist yet. ` +
            `"files": the new file's path if they name one or it is clear from the project, else [].\n` +
            `- "task": the work needs several files created or changed together (for example a feature with ` +
            `its tests, or a new module and the code that uses it), or they ask for a plan before anything is ` +
            `written. "files": the existing files it is about, if any.\n` +
            `- "docs": they ask for documentation FILES to be written or updated in the project: a README, an ` +
            `ARCHITECTURE.md, a guide to the code saved as files. "files": the files or folders it is about, if any. ` +
            `A summary, overview or explanation of the project to read in the chat is a "question", even when ` +
            `they say "create" or "write" a summary.\n` +
            (terminal
                ? `- Terminal output is attached: asking to fix what it shows (an error, a failing test, a warning) is a ` +
                  `"change", and "files" are the project files the output points to (for example the file and line in a ` +
                  `compiler error), else the open file. Asking why it happens or what it means is a "question".\n`
                : '') +
            `- "sure": false when the message could reasonably be read two ways.\n` +
            `- "instruction": for change, create, task or docs, the request restated as one clear instruction in the ` +
            `language of the message, keeping every detail they gave and adding nothing they did not ask for; ` +
            `for a question, "".`
        );
    }

    function parseJsonObject(raw) {
        const text = String(raw || '');
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start === -1 || end <= start) return null;
        try {
            const value = JSON.parse(text.slice(start, end + 1));
            return value && typeof value === 'object' ? value : null;
        } catch (err) {
            return null;
        }
    }

    function normalizePath(p) {
        return String(p || '').trim().replace(/^[`'"]+|[`'",.;:]+$/g, '').replace(/^\.\//, '').replace(/^\/+/, '');
    }

    /**
     * Turns the model's reply into a decision the app can act on, checking
     * every path against the project: a "change" only to files that exist,
     * a "create" only of a file that doesn't (else it is a change).
     * @returns {{intent: 'question'|'change'|'create', files: string[], sure: boolean, instruction: string, unreadable: boolean, noFile?: boolean}}
     */
    function parseIntent(raw, { openFile, files }) {
        const parsed = parseJsonObject(raw);
        const asQuestion = { intent: 'question', files: [], sure: false, instruction: '', unreadable: !parsed };
        if (!parsed) return asQuestion;

        const known = new Set(files || []);
        if (openFile) known.add(openFile);
        const intent = String(parsed.intent || '').toLowerCase().trim();
        const sure = parsed.sure !== false && parsed.sure !== 'false';
        const instruction = typeof parsed.instruction === 'string' ? parsed.instruction.trim() : '';
        let named = (Array.isArray(parsed.files) ? parsed.files : typeof parsed.files === 'string' ? parsed.files.split(',') : [])
            .map(normalizePath)
            .filter((p) => p && !/\s/.test(p) && p.length < 300);
        named = Array.from(new Set(named));

        if (intent === 'task' || intent === 'docs') {
            return { intent, files: named.filter((p) => known.has(p)), sure, instruction, unreadable: false };
        }
        if (intent === 'change') {
            let existing = named.filter((p) => known.has(p));
            if (existing.length > MAX_CHANGE_FILES) {
                // More files than one review card takes: plan it instead.
                return { intent: 'task', files: existing, sure, instruction, unreadable: false };
            }
            if (!existing.length && openFile && !named.some((p) => !known.has(p))) existing = [openFile];
            if (!existing.length) {
                // A path that doesn't exist yet: the person may really be asking for a new file.
                const fresh = named.find((p) => !known.has(p) && /\.\w+$/.test(p));
                if (fresh) return { intent: 'create', files: [fresh], sure: false, instruction, unreadable: false };
                return { ...asQuestion, unreadable: false, noFile: true };
            }
            return { intent: 'change', files: existing.slice(0, MAX_CHANGE_FILES), sure, instruction, unreadable: false };
        }
        if (intent === 'create') {
            const target = named.find((p) => /\.\w+$/.test(p)) || '';
            if (target && known.has(target)) {
                return { intent: 'change', files: [target], sure, instruction, unreadable: false };
            }
            return { intent: 'create', files: target ? [target] : [], sure, instruction, unreadable: false };
        }
        return { intent: 'question', files: named.filter((p) => known.has(p)).slice(0, MAX_CHANGE_FILES), sure, instruction: '', unreadable: intent !== 'question' };
    }

    /** One model call; never throws except when the person presses Stop. */
    async function classify(sessionKey, ctx, signal) {
        let raw;
        try {
            raw = await BoudicaCode.BoudicaApi.send(sessionKey, buildIntentPrompt(ctx), {
                temperature: 0,
                maxTokens: 400,
                signal,
            });
        } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            return { intent: 'question', files: [], sure: false, instruction: '', unreadable: true };
        }
        return parseIntent(raw, ctx);
    }

    BoudicaCode.IntentRouter = { buildIntentPrompt, parseIntent, classify, MAX_CHANGE_FILES };
})(window);
