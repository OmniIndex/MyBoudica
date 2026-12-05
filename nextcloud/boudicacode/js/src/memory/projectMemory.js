/**
 * projectMemory.js
 *
 * Project memory (2026-12-03): what one person keeps for one project, in
 * Boudica's own database (boudislm.learned_memory, scope "project" — see
 * boudica_slm src/learned_memory.hpp "Project memory"), not in files:
 *
 *   rule     how they want things done here ("use pytest"), optionally only
 *            for some files ("src/api/**")
 *   fact     something true about the project
 *   task     one outstanding item from a saved session
 *   handoff  the summary of the last saved session (one at a time)
 *
 * Always per person: on a shared project everyone has their own rules and
 * their own outstanding list (each may be working on a different part).
 * The server only ever reads and changes the signed-in person's items.
 *
 * The project is named by a random id kept in .boudica_project.json
 * ("project_id"), so its memory survives the folder being renamed or moved.
 * The id is only written when memory is first used.
 *
 * Rules and facts reach the model on the server: every BoudicaApi.send()
 * that passes `project` gets them (only the rules for the files involved,
 * only the facts close to the person's words). Nothing here builds them
 * into a prompt.
 *
 * Classic script — load after boudicaApi.js, before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const { AppState, BoudicaApi } = BoudicaCode;

    const PROJECT_FILE = '.boudica_project.json';

    // projectRoot -> Promise<string|null>
    const idCache = new Map();

    function newId() {
        if (global.crypto && crypto.randomUUID) return crypto.randomUUID();
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    async function readProjectFile(davClient) {
        let raw;
        try {
            raw = await davClient.readFile(PROJECT_FILE);
        } catch (err) {
            return { exists: false, config: null };
        }
        try {
            const config = JSON.parse(raw);
            return { exists: true, config: config && typeof config === 'object' ? config : null };
        } catch (err) {
            return { exists: true, config: null }; // there, but not JSON: never overwrite it
        }
    }

    /**
     * The current project's id. With create=false, null when the project has
     * none yet (then it has no memory either, so nothing needs writing).
     * Throws when there is no project open, or .boudica_project.json exists
     * but can't be read as JSON (it is never overwritten).
     */
    async function projectId(davClient, { create = true } = {}) {
        const root = AppState.getProjectRoot();
        if (!root) throw new Error('No project is open.');
        const key = root;
        if (idCache.has(key)) {
            const cached = await idCache.get(key);
            if (cached || !create) return cached;
        }
        const pending = (async () => {
            const { exists, config } = await readProjectFile(davClient);
            if (config && typeof config.project_id === 'string' && config.project_id.length >= 8) {
                return config.project_id;
            }
            if (!create) return null;
            if (exists && !config) {
                throw new Error(`${PROJECT_FILE} in this project isn't valid JSON, so project memory can't use it. Fix or remove it first.`);
            }
            const updated = config
                ? { ...config, project_id: newId() }
                : { name: root.split('/').pop(), project_id: newId(), created: new Date().toISOString() };
            await davClient.writeFile(PROJECT_FILE, JSON.stringify(updated, null, 2) + '\n', { origin: 'app' });
            return updated.project_id;
        })();
        idCache.set(key, pending);
        try {
            return await pending;
        } catch (err) {
            idCache.delete(key);
            throw err;
        }
    }

    function call(action, payload) {
        return BoudicaApi.postJson('/project_memory', { action, ...payload });
    }

    async function list(davClient) {
        const id = await projectId(davClient, { create: false });
        if (!id) return [];
        const data = await call('list', { project_id: id });
        return data.items || [];
    }

    async function add(davClient, kind, content, appliesTo = '') {
        const id = await projectId(davClient);
        return call('add', { project_id: id, kind, content, applies_to: appliesTo });
    }

    const update = (itemId, content, appliesTo = '') => call('update', { id: itemId, content, applies_to: appliesTo });
    const remove = (itemId) => call('delete', { id: itemId });
    const setTaskDone = (itemId, done) => call(done ? 'task_done' : 'task_open', { id: itemId });

    async function saveHandoff(davClient, summary, tasks) {
        const id = await projectId(davClient);
        return call('save_handoff', { project_id: id, summary, tasks });
    }

    /** What send() needs for this request: the id (never created just for this), the files involved, the person's words. */
    async function requestContext(davClient, files, query) {
        try {
            const id = await projectId(davClient, { create: false });
            if (!id) return null;
            return { id, files: (files || []).filter(Boolean), query: query || '' };
        } catch (err) {
            return null; // no project, or a broken project file: just no memory for this request
        }
    }

    // ─── Saving a session ─────────────────────────────────────────────

    /**
     * Words for the quote check, as src/learned_memory.hpp's words_of():
     * lower case, letters and digits only, apostrophes dropped.
     */
    function wordsOf(text) {
        return (String(text || '').toLowerCase().replace(/['’‘]/g, '').match(/[\p{L}\p{N}]+/gu)) || [];
    }

    /**
     * Whether `quote` really comes from `text`: at least 4 words, and at
     * least 3 in 4 of its word pairs appear in the text (same test as the
     * server's quoted_in(), so a model can't invent an outstanding item the
     * session never mentioned).
     */
    function quotedIn(text, quote) {
        const q = wordsOf(quote);
        if (q.length < 4) return false;
        const t = wordsOf(text);
        const pairs = new Set();
        for (let i = 0; i + 1 < t.length; i++) pairs.add(`${t[i]} ${t[i + 1]}`);
        let hit = 0;
        for (let i = 0; i + 1 < q.length; i++) if (pairs.has(`${q[i]} ${q[i + 1]}`)) hit++;
        return hit * 4 >= (q.length - 1) * 3;
    }

    function buildHandoffPrompt(transcript, openTasks) {
        const already = openTasks.length ? openTasks.map((t) => `- ${t.content}`).join('\n') : '(none)';
        return (
            `No Memory\n\n` +
            `Below is a working session in Boudica Code between a person and Boudica, then the items already ` +
            `outstanding for this project. The person wants to carry on from here next time.\n\n` +
            `Write:\n` +
            `- "summary": 2 or 3 short sentences on where the work stands. Only what the session shows. Keep ` +
            `what was only discussed or planned apart from what was actually written or changed: a plan Boudica ` +
            `suggested is not done work.\n` +
            `- "items": every separate thing the session shows is still to do. Look first at what the person ` +
            `said: each thing they said to leave for later, or that still needs doing, is its own item. Then ` +
            `anything asked for and not done, that failed, or that was rejected. Not things that were finished. ` +
            `Not items already outstanding. At most 8. For each: "text" (one short line saying what to pick up), ` +
            `"files" (the file paths named in the session that it is about, comma-separated, or "" when ` +
            `the session names none), and "quote" (the exact words from the session that show it is still to do, ` +
            `copied unchanged, at least 5 words).\n` +
            `Write the summary and each "text" in the language the person wrote in.\n` +
            `Reply with JSON only, no other text: {"summary": "...", "items": [{"text": "...", "files": "...", "quote": "..."}]}\n\n` +
            `SESSION:\n${transcript}\n\n` +
            `ALREADY OUTSTANDING:\n${already}`
        );
    }

    /**
     * Only file paths the session itself names. Measured 2026-12-03 (local
     * 8B): "files" came back as the project's name, and then as a path the
     * prompt used as an example, which was not in the project.
     */
    function cleanFiles(raw, transcript) {
        const projectName = (AppState.getProjectRoot() || '').split('/').pop();
        return String(raw || '')
            .split(',')
            .map((f) => f.trim().replace(/^`|`$/g, '').replace(/^\.\//, ''))
            .filter((f) => f && f !== projectName && !/\s/.test(f) && /[./]/.test(f) && transcript.includes(f))
            .join(', ');
    }

    function parseJsonReply(raw) {
        const text = String(raw || '');
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start === -1 || end <= start) return null;
        try {
            return JSON.parse(text.slice(start, end + 1));
        } catch (err) {
            return null;
        }
    }

    /**
     * Drafts a handoff from this session for the person to check: a summary
     * and new outstanding items, each one kept only if its quote is really
     * in the session. Resolves { summary, items: [{content, files}], dropped }.
     */
    async function draftHandoff(sessionKey, transcript, openTasks, signal) {
        const raw = await BoudicaApi.send(sessionKey, buildHandoffPrompt(transcript, openTasks), {
            temperature: 0.2,
            maxTokens: 1024,
            signal,
        });
        const parsed = parseJsonReply(raw);
        if (!parsed) return { summary: '', items: [], dropped: 0, unreadable: true };
        const items = [];
        let dropped = 0;
        for (const item of Array.isArray(parsed.items) ? parsed.items.slice(0, 8) : []) {
            const content = String(item && item.text || '').trim();
            if (!content) continue;
            if (!quotedIn(transcript, item.quote)) {
                dropped++;
                continue;
            }
            items.push({ content, files: cleanFiles(item.files, transcript) });
        }
        return { summary: String(parsed.summary || '').trim(), items, dropped, unreadable: false };
    }

    // ─── Out of date? ─────────────────────────────────────────────────

    const STALE_DAYS = 30;

    /**
     * Why an outstanding item may be out of date, or '' when it looks
     * current: its files changed (or went) since it was saved, or it is
     * old. Never throws.
     */
    async function staleReason(davClient, task) {
        const files = String(task.applies_to || '').split(',').map((f) => f.trim()).filter(Boolean).slice(0, 5);
        const savedMs = (task.changed_epoch || 0) * 1000;
        for (const file of files) {
            try {
                const modified = await davClient.lastModified(file.replace(/^\.?\//, ''));
                if (modified === null) return `${file} isn't in the project`;   // gone, or still to be created
                if (savedMs && modified > savedMs + 60000) return `${file} has changed since`;
            } catch (err) {
                // can't tell: say nothing
            }
        }
        if (savedMs && Date.now() - savedMs > STALE_DAYS * 86400000) {
            return `saved ${Math.floor((Date.now() - savedMs) / 86400000)} days ago`;
        }
        return '';
    }

    /** A rule or fact nobody's request has used for a long while (or ever, after a long while). */
    function unusedFor(item, days = 60) {
        const ref = item.last_used || item.created;
        if (!ref) return false;
        return Date.now() - Date.parse(ref) > days * 86400000;
    }

    BoudicaCode.ProjectMemory = {
        projectId,
        list,
        add,
        update,
        remove,
        setTaskDone,
        saveHandoff,
        requestContext,
        draftHandoff,
        staleReason,
        unusedFor,
        quotedIn, // exposed for tests
    };
})(window);
