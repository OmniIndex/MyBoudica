/**
 * projectIndex.js
 *
 * The project index (step 3 of the 2026-12-03 "more intuitive" work): what
 * each file is for, so Boudica can answer about, plan in and document a
 * whole project without reading every file into every prompt.
 *
 *   .boudica/index.json   { version, updated, files: { path: { hash, size,
 *                          summary, names[], at } } }
 *
 * Kept inside the project, so it moves and is shared with it. Each file gets
 * one short model call: a two-or-three sentence summary and its main names
 * (classes, functions, exports). A name is kept only if it really occurs in
 * the file. A file is read again only when its content changed (hash).
 * Summaries describe the code, not the person, so they are the same for
 * everyone working on the project.
 *
 * Ranking files for a request (rank()) uses the words of the request
 * against each file's path, names and summary, each word weighted by how
 * rare it is in the index: common words count for almost nothing, without
 * any word list, in any language.
 *
 * Classic script — depends on BoudicaApi and PromptBuilder (filesPart);
 * load after both, before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    const INDEX_DIR = '.boudica';
    const INDEX_PATH = '.boudica/index.json';
    const MAX_FILE_BYTES = 150000;      // larger files are listed, not summarised
    const MAX_SENT_CHARS = 12000;       // what of a file the summary call sees
    const MAX_NAMES = 12;
    const SAVE_EVERY = 5;               // summaries between saves (Stop keeps what is done)

    const INDEXABLE_RE = /\.(c|cc|cpp|cxx|h|hh|hpp|hxx|py|js|mjs|cjs|ts|tsx|jsx|java|kt|go|rs|rb|php|cs|sh|bash|bat|cmd|ps1|sql|md|markdown|rst|txt|toml|ya?ml|cfg|ini|gradle|cmake|html|css|vue|svelte)$/i;
    const INDEXABLE_NAMES = new Set(['CMakeLists.txt', 'Makefile', 'Dockerfile', 'package.json', 'tsconfig.json', 'pyproject.toml', 'setup.py', 'pom.xml', 'build.gradle', 'Cargo.toml', 'go.mod']);
    const SKIP_RE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|composer\.lock)$|\.min\.(js|css)$|\.map$/i;

    function indexable(path) {
        if (SKIP_RE.test(path)) return false;
        return INDEXABLE_RE.test(path) || INDEXABLE_NAMES.has(path.split('/').pop());
    }

    /** cyrb53: a fast 53-bit string hash (no crypto needed: it only tells "changed"). */
    function hash(text) {
        let h1 = 0xdeadbeef;
        let h2 = 0x41c6ce57;
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
    }

    function emptyIndex() {
        return { version: 1, updated: null, files: {} };
    }

    async function load(davClient) {
        try {
            const data = JSON.parse(await davClient.readFile(INDEX_PATH));
            if (data && data.version === 1 && data.files && typeof data.files === 'object') return data;
        } catch (err) {
            // none yet, or unreadable: start again
        }
        return emptyIndex();
    }

    async function save(davClient, index) {
        index.updated = new Date().toISOString();
        try {
            await davClient.makeDirectory(INDEX_DIR);
        } catch (err) {
            // exists already
        }
        await davClient.writeFile(INDEX_PATH, JSON.stringify(index, null, 1) + '\n', { origin: 'app' });
    }

    function buildSummaryPrompt(path, content) {
        const sent = content.length > MAX_SENT_CHARS
            ? `${content.slice(0, MAX_SENT_CHARS)}\n[... the rest of the file is not shown]`
            : content;
        return (
            `No Memory\n\n` +
            `Describe one file of a software project for someone who has not seen the code.\n` +
            `Reply with JSON only, no other text:\n` +
            `{"summary": "...", "names": ["..."]}\n` +
            `- "summary": two or three sentences in English: what the file is for and what it does. Only what ` +
            `the file itself shows; do not guess about other files.\n` +
            `- "names": the main classes, functions, constants or exports it defines, exactly as written in the ` +
            `file, at most ${MAX_NAMES}. [] when it defines none.\n\n` +
            `File: ${path}\n` +
            BoudicaCode.PromptBuilder.filesPart(`"""\n${sent}\n"""`)
        );
    }

    /** The model's reply as {summary, names}, names checked against the file; null when unreadable. */
    function parseSummary(raw, content) {
        const text = String(raw || '');
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start === -1 || end <= start) return null;
        let parsed;
        try {
            parsed = JSON.parse(text.slice(start, end + 1));
        } catch (err) {
            return null;
        }
        const summary = typeof parsed.summary === 'string' ? parsed.summary.replace(/\s+/g, ' ').trim().slice(0, 600) : '';
        if (!summary) return null;
        const names = Array.from(new Set((Array.isArray(parsed.names) ? parsed.names : [])
            .filter((n) => typeof n === 'string')
            .map((n) => n.trim().replace(/\(\)$/, ''))
            .filter((n) => n && n.length <= 80 && content.includes(n))))
            .slice(0, MAX_NAMES);
        return { summary, names };
    }

    async function summarise(sessionKey, path, content, signal) {
        const raw = await BoudicaCode.BoudicaApi.send(sessionKey, buildSummaryPrompt(path, content), {
            temperature: 0,
            maxTokens: 500,
            signal,
        });
        return parseSummary(raw, content);
    }

    /**
     * Brings the index up to date with `files` (the project's file list):
     * summarises new and changed files, keeps unchanged ones, drops files
     * that are gone. Saves as it goes, so Stop keeps what was done.
     * @param {object} opts
     * @param {string} opts.sessionKey
     * @param {AbortSignal} [opts.signal]
     * @param {string[]} [opts.only] - just these paths (e.g. files Boudica just wrote)
     * @param {(p: {done: number, total: number, path: string}) => void} [opts.onProgress]
     * @returns {Promise<{index, summarised: number, unchanged: number, failed: string[], skipped: string[], total: number}>}
     */
    async function update(davClient, files, opts = {}) {
        const index = await load(davClient);
        const present = new Set(files);
        if (!opts.only) {
            for (const path of Object.keys(index.files)) if (!present.has(path)) delete index.files[path];
        }
        const todo = (opts.only || files).filter((p) => present.has(p) && indexable(p));
        const result = { index, summarised: 0, unchanged: 0, failed: [], skipped: [], total: todo.length };
        let sinceSave = 0;
        for (let i = 0; i < todo.length; i++) {
            const path = todo[i];
            if (opts.onProgress) opts.onProgress({ done: i, total: todo.length, path });
            let content;
            try {
                content = await davClient.readFile(path);
            } catch (err) {
                result.failed.push(path);
                continue;
            }
            if (content.includes('\u0000') || content.length > MAX_FILE_BYTES) {
                result.skipped.push(path);
                delete index.files[path];
                continue;
            }
            const h = hash(content);
            const entry = index.files[path];
            if (entry && entry.hash === h && entry.summary) {
                result.unchanged++;
                continue;
            }
            let summary;
            try {
                summary = await summarise(opts.sessionKey, path, content, opts.signal);
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    if (sinceSave) await save(davClient, index);
                    throw err;
                }
                summary = null;
            }
            if (!summary) {
                result.failed.push(path);
                continue;
            }
            index.files[path] = { hash: h, size: content.length, summary: summary.summary, names: summary.names, at: new Date().toISOString() };
            result.summarised++;
            if (++sinceSave >= SAVE_EVERY) {
                await save(davClient, index);
                sinceSave = 0;
            }
        }
        if (sinceSave || !opts.only) await save(davClient, index);
        if (opts.onProgress) opts.onProgress({ done: todo.length, total: todo.length, path: '' });
        return result;
    }

    // ─── Ranking ─────────────────────────────────────────────────────

    function words(text) {
        return String(text || '')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')          // camelCase -> camel Case
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((w) => w.length >= 3);
    }

    /**
     * Files of the index most related to `query`, best first (only those
     * with a score above 0). A word in a file's path or names counts three
     * times a word in its summary; every word is weighted by how few files
     * it occurs in.
     * @returns {string[]}
     */
    function rank(index, files, query) {
        const entries = (files || []).filter((p) => index.files[p]);
        if (!entries.length) return [];
        const docs = entries.map((p) => {
            const e = index.files[p];
            return { path: p, strong: new Set(words(`${p} ${(e.names || []).join(' ')}`)), weak: new Set(words(e.summary)) };
        });
        const df = new Map();
        for (const d of docs) for (const w of new Set([...d.strong, ...d.weak])) df.set(w, (df.get(w) || 0) + 1);
        const n = docs.length;
        const q = Array.from(new Set(words(query)));
        const scored = docs.map((d) => {
            let score = 0;
            for (const w of q) {
                const idf = Math.log((n + 1) / ((df.get(w) || 0) + 1));   // 0 for a word in every file
                if (idf <= 0) continue;
                if (d.strong.has(w)) score += 3 * idf;
                else if (d.weak.has(w)) score += idf;
            }
            return { path: d.path, score };
        });
        return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).map((s) => s.path);
    }

    /** path -> summary for the files in `files` that the index knows. */
    function summaries(index, files) {
        const out = {};
        for (const p of files || []) if (index.files[p] && index.files[p].summary) out[p] = index.files[p].summary;
        return out;
    }

    /** How many of `files` the index could summarise, and how many it has. */
    function coverage(index, files) {
        const can = (files || []).filter(indexable);
        return { indexable: can.length, indexed: can.filter((p) => index.files[p]).length };
    }

    BoudicaCode.ProjectIndex = { load, save, update, rank, summaries, coverage, indexable, hash, parseSummary, buildSummaryPrompt, INDEX_PATH };
})(window);
