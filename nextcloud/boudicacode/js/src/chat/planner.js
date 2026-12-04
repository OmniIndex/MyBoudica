/**
 * planner.js
 *
 * Plan -> check -> do (step 4 of the 2026-12-03 "more intuitive" work):
 * work that needs several files is first a plan, one line per file, that the
 * person checks (tick, untick, edit) before anything is written. Then each
 * ticked file is written in order, and every later file is given the files
 * already written for the task, so names and signatures agree (the C++
 * header/implementation method, for every language). Everything written
 * comes back as one review card (proposalCard.js): nothing is saved before
 * Apply.
 *
 * Pure functions over strings; chatPanel.js makes the calls.
 * Classic script — load after promptBuilder.js (filesPart), before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    const MAX_PLAN_STEPS = 10;        // a longer plan is cut, and says so
    const MAX_RUN_STEPS = 6;          // files written in one go (the 8B's limit)
    const MAX_PLAN_LIST_CHARS = 8000; // file list with summaries in the plan prompt
    const MAX_PLAN_FILE_CHARS = 8000; // whole files read for the plan
    const MAX_WRITTEN_CHARS = 12000;  // earlier files given to a later one
    const EXTENSIONLESS_NAMES = new Set(['Makefile', 'Dockerfile', 'LICENSE', 'Procfile']);

    /** A relative path inside the project: no "..", no hidden parts, a file name with an extension. */
    function pathOk(path) {
        if (!path || path.startsWith('/') || path.length > 300) return false;
        const parts = path.split('/');
        if (parts.some((part) => !part || part.startsWith('.') || !/^[\w@+=,.~ -]+$/.test(part))) return false;
        const name = parts[parts.length - 1];
        return /\.[A-Za-z0-9]+$/.test(name) || EXTENSIONLESS_NAMES.has(name);
    }

    function pf(text) {
        return BoudicaCode.PromptBuilder.filesPart(text);
    }

    function numbered(text) {
        return text.split('\n').map((line, i) => `${String(i + 1).padStart(3, ' ')}: ${line}`).join('\n');
    }

    /**
     * @param {object} ctx
     * @param {string} ctx.stack
     * @param {string} ctx.request - the person's request (restated by intent.js)
     * @param {string[]} ctx.files - the project's files
     * @param {Object<string,string>} [ctx.summaries] - projectIndex.js
     * @param {string[]} [ctx.ranked] - most related files first
     * @param {Array<{path: string, content: string}>} [ctx.read] - whole files worth seeing
     */
    function buildPlanPrompt({ stack, request, files, summaries = {}, ranked = [], read = [], terminal = '' }) {
        const order = ranked.filter((p) => files.includes(p)).concat(files.filter((p) => !ranked.includes(p)));
        const lines = [];
        let used = 0;
        for (const p of order.slice(0, 200)) {
            const line = summaries[p] && used < MAX_PLAN_LIST_CHARS ? `  ${p}: ${summaries[p]}` : `  ${p}`;
            used += line.length;
            lines.push(line);
        }
        let room = MAX_PLAN_FILE_CHARS;
        const shown = [];
        if (terminal) {
            shown.push(BoudicaCode.PromptBuilder.terminalBlock(terminal).trim());
            room -= terminal.length;
        }
        for (const f of read) {
            if (room < 400) break;
            const text = f.content.length <= room ? f.content : `${f.content.slice(0, room)}\n[... the rest is not shown]`;
            room -= text.length;
            shown.push(`=== ${f.path} ===\n${text}`);
        }
        return (
            `No Memory\n\n` +
            `Plan the work for this request in a ${stack} project, one step per file. Do not write any code yet.\n\n` +
            `Files in the project${Object.keys(summaries).length ? ', with what each is for where known' : ''}:\n` +
            `${lines.length ? lines.join('\n') : '  (none yet)'}\n` +
            (shown.length ? pf(`\nContents of some of them:\n${shown.join('\n\n')}\n`) : '') +
            `\nRequest:\n"""\n${request}\n"""\n\n` +
            `Reply with JSON only, no other text:\n` +
            `{"steps": [{"action": "create" or "change", "path": "...", "what": "..."}], "note": "..."}\n` +
            `- One step per file. "change" only for a file in the list above; "create" only for a new file, with ` +
            `its full path from the project folder, following where similar files already are.\n` +
            `- Order the steps so a file comes after the files it uses (definitions before their callers, the code ` +
            `before its tests).\n` +
            `- "what": one sentence: what this file gets or what changes in it, for this request only.\n` +
            `- Only what the request needs: no extra features, files or dependencies. Tests only when asked for or ` +
            `when the project already has tests. At most ${MAX_PLAN_STEPS} steps.\n` +
            `- "note": anything the person must know or decide first (in the language of the request), or "".`
        );
    }

    function normalizePath(p) {
        return String(p || '').trim().replace(/^[`'"]+|[`'",;:]+$/g, '').replace(/^\.\//, '').replace(/\\/g, '/');
    }

    /**
     * The model's plan, checked against the project: a "change" only to a
     * file that exists (else it becomes a create), a "create" of an existing
     * file becomes a change, each path at most once, safe relative paths only.
     * @returns {{steps: Array<{action: 'create'|'change', path: string, what: string}>, note: string, cut: number, dropped: string[], unreadable: boolean}}
     */
    function parsePlan(raw, { files }) {
        const text = String(raw || '');
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        const empty = { steps: [], note: '', cut: 0, dropped: [], unreadable: true };
        if (start === -1 || end <= start) return empty;
        let parsed;
        try {
            parsed = JSON.parse(text.slice(start, end + 1));
        } catch (err) {
            return empty;
        }
        const known = new Set(files || []);
        const seen = new Set();
        const steps = [];
        const dropped = [];
        for (const s of Array.isArray(parsed.steps) ? parsed.steps : []) {
            if (!s || typeof s !== 'object') continue;
            const path = normalizePath(s.path);
            const what = typeof s.what === 'string' ? s.what.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
            if (!pathOk(path)) {
                if (path) dropped.push(path);
                continue;
            }
            if (seen.has(path)) continue;
            seen.add(path);
            steps.push({ action: known.has(path) ? 'change' : 'create', path, what: what || '(no description)' });
        }
        const cut = Math.max(0, steps.length - MAX_PLAN_STEPS);
        return {
            steps: steps.slice(0, MAX_PLAN_STEPS),
            note: typeof parsed.note === 'string' ? parsed.note.trim().slice(0, 600) : '',
            cut,
            dropped,
            unreadable: false,
        };
    }

    /**
     * One file of the plan. `written` are the files already written for
     * this task (in plan order), given whole while they fit.
     * @param {object} ctx
     * @param {string} ctx.stack
     * @param {string} ctx.request
     * @param {{action: string, path: string, what: string}} ctx.step
     * @param {Array<{path: string, what: string}>} ctx.steps - the whole plan being run
     * @param {Array<{path: string, content: string}>} ctx.written
     * @param {string|null} ctx.current - the file now (change), null (create)
     */
    function buildStepPrompt({ stack, request, step, steps, written, current }) {
        const plan = steps.map((s) => `- ${s.path}: ${s.what}${s.path === step.path ? '   <- this file' : ''}`).join('\n');
        let room = MAX_WRITTEN_CHARS;
        const before = [];
        for (const f of written) {
            if (room < 300) {
                before.push(`=== ${f.path} === (not shown: too long)`);
                continue;
            }
            const text = f.content.length <= room ? f.content : `${f.content.slice(0, room)}\n[... the rest is not shown]`;
            room -= text.length;
            before.push(`=== ${f.path} ===\n${text}`);
        }
        const filesText =
            (before.length ? `Files already written for this task (use their names, signatures and paths exactly):\n${before.join('\n\n')}\n\n` : '') +
            (current !== null ? `Current contents of ${step.path} (line numbers for reference only, do not include them):\n${numbered(current)}\n` : '');
        return (
            `No Memory\n\n` +
            `You are writing one file of a ${stack} project as part of a larger task.\n\n` +
            `The whole task:\n${request}\n\n` +
            `The plan, one file per step:\n${plan}\n\n` +
            (step.action === 'change'
                ? `Change ${step.path}: ${step.what}\nChange only what this step needs; keep the rest of the file as it is.\n`
                : `Write the new file ${step.path}: ${step.what}\n`) +
            `Only this file: the other files of the plan are written separately. Where this file uses another file ` +
            `of the plan, use the names and paths that file has (or will have).\n` +
            `You are ONLY writing source code: do not browse the web, fetch URLs or perform any of the program's actions.\n\n` +
            (filesText ? pf(filesText) + '\n' : '') +
            (step.action === 'change'
                ? `Output ONLY the complete contents of ${step.path}: all of it, from its first line to its last, even ` +
                  `when only a few lines change. Never only the changed lines. `
                : `Output ONLY the complete contents of ${step.path}. `) +
            `No markdown, no explanations, no code fences, no line numbers.`
        );
    }

    BoudicaCode.Planner = { buildPlanPrompt, parsePlan, buildStepPrompt, pathOk, MAX_RUN_STEPS, MAX_PLAN_STEPS };
})(window);
