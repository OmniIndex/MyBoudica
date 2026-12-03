/**
 * docsWriter.js
 *
 * Documentation of a project (step 5 of the 2026-12-03 "more intuitive"
 * work). Which documents to write is decided from the project's folders,
 * not by the model, so the plan is the same every time:
 *
 *   - one README.md per module folder (a folder with at least two source
 *     files; at most MAX_MODULE_DOCS, the largest first),
 *   - ARCHITECTURE.md (in docs/ when the project has that folder): how the
 *     parts fit together,
 *   - README.md last, so it can point to the others.
 *
 * The person sees the list in a plan card (planCard.js), unticks or edits,
 * and everything comes back as one review card. Each document is written
 * from the project index's summaries (projectIndex.js) and the files of the
 * part it describes; what the code can't tell (licence, contacts, where it
 * runs) is left as "[to fill in: ...]" for the person, never made up.
 *
 * Pure functions; chatPanel.js makes the calls.
 * Classic script — load after promptBuilder.js (filesPart), before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    const MAX_MODULE_DOCS = 6;
    const MAX_SUMMARY_CHARS = 9000;   // file summaries in one document's prompt
    const MAX_FILE_CHARS = 12000;     // whole files read for one document
    const MAX_DOCS_SHOWN = 6000;      // documents already written, for the README

    const SOURCE_RE = /\.(c|cc|cpp|cxx|h|hh|hpp|hxx|py|js|mjs|cjs|ts|tsx|jsx|java|kt|go|rs|rb|php|cs|sh|sql|vue|svelte)$/i;
    const NOT_MODULE_RE = /^(\.|tests?$|__tests__$|spec$|docs?$|build$|dist$|out$|target$|node_modules$|vendor$|third_party$|examples?$)/i;
    const TEST_RE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]*$|[._-](test|spec)\.[^/]+$/i;

    function pf(text) {
        return BoudicaCode.PromptBuilder.filesPart(text);
    }

    function isSource(path) {
        return SOURCE_RE.test(path) && !TEST_RE.test(path);
    }

    /**
     * Module folders: the folder that holds source files, one level below a
     * single wrapping folder like src/ (src/parser, src/net), else top level.
     * @returns {Array<{folder: string, count: number}>}
     */
    function moduleFolders(files) {
        const sources = files.filter(isSource);
        const top = new Map();
        for (const p of sources) {
            const parts = p.split('/');
            if (parts.length < 2) continue;
            top.set(parts[0], (top.get(parts[0]) || 0) + 1);
        }
        const counts = new Map();
        for (const p of sources) {
            const parts = p.split('/');
            if (parts.length < 2 || NOT_MODULE_RE.test(parts[0])) continue;
            // Inside a wrapping folder like src/: its subfolders are the modules
            // (src/storage, src/net); files directly in src/ count for src itself.
            const depth = parts.length >= 3 ? 2 : 1;
            if (depth === 2 && NOT_MODULE_RE.test(parts[1])) continue;
            const folder = parts.slice(0, depth).join('/');
            counts.set(folder, (counts.get(folder) || 0) + 1);
        }
        const folders = Array.from(counts, ([folder, count]) => ({ folder, count })).filter((f) => f.count >= 2);
        // One folder holding everything (src/ with no subfolders) is the project itself: no module doc.
        if (folders.length === 1 && folders[0].count === sources.length) return [];
        return folders.sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder)).slice(0, MAX_MODULE_DOCS);
    }

    /**
     * The documents for the whole project, or for `scope` (folders or files
     * the request names): those folders' documents only, plus README.md
     * when asked for the whole project.
     * @returns {Array<{action: 'create'|'change', path: string, what: string, kind: 'module'|'architecture'|'readme', folder?: string}>}
     */
    function planDocs(files, { scope = [] } = {}) {
        const known = new Set(files);
        const action = (p) => (known.has(p) ? 'change' : 'create');
        const docsDir = files.some((p) => p.startsWith('docs/')) ? 'docs/' : '';
        const modules = moduleFolders(files);
        // A request about some folders or their files: just those folders'
        // documents. A request naming other files (README.md, ...) gets the
        // whole plan.
        const scoped = scope.filter(Boolean).map((s) => s.replace(/\/+$/, ''));
        if (scoped.length) {
            const inScope = modules.filter((m) => scoped.some((s) => m.folder === s || m.folder.startsWith(`${s}/`) || s.startsWith(`${m.folder}/`)));
            if (inScope.length) {
                return inScope.map((m) => ({ action: action(`${m.folder}/README.md`), path: `${m.folder}/README.md`, what: `What ${m.folder} is for, its main parts and how to use them`, kind: 'module', folder: m.folder }));
            }
        }
        const steps = modules.map((m) => ({
            action: action(`${m.folder}/README.md`), path: `${m.folder}/README.md`,
            what: `What ${m.folder} is for, its main parts and how to use them`, kind: 'module', folder: m.folder,
        }));
        if (modules.length >= 2) {
            const arch = `${docsDir}ARCHITECTURE.md`;
            steps.push({ action: action(arch), path: arch, what: 'How the parts of the project fit together and how data moves between them', kind: 'architecture' });
        }
        steps.push({ action: action('README.md'), path: 'README.md', what: 'What the project is, how to build or install it, how to use it, where to read more', kind: 'readme' });
        return steps;
    }

    /**
     * @param {object} ctx
     * @param {string} ctx.stack
     * @param {string} ctx.request - what the person asked
     * @param {{path: string, kind: string, folder?: string, what: string}} ctx.doc
     * @param {string[]} ctx.files - the project's files
     * @param {Object<string,string>} ctx.summaries - path -> what it is for (projectIndex.js)
     * @param {Array<{path: string, content: string}>} ctx.read - whole files for this document
     * @param {string|null} ctx.current - the document as it is now, if it exists
     * @param {Array<{path: string, content: string}>} ctx.written - documents written earlier in this run
     */
    function buildDocPrompt({ stack, request, doc, files, summaries, read, current, written }) {
        const inScope = doc.kind === 'module' ? files.filter((p) => p.startsWith(`${doc.folder}/`)) : files;
        const lines = [];
        let used = 0;
        for (const p of inScope.slice(0, 200)) {
            const line = summaries[p] && used < MAX_SUMMARY_CHARS ? `  ${p}: ${summaries[p]}` : `  ${p}`;
            used += line.length;
            lines.push(line);
        }
        let room = MAX_FILE_CHARS;
        const shown = [];
        for (const f of read) {
            if (room < 400) break;
            const text = f.content.length <= room ? f.content : `${f.content.slice(0, room)}\n[... the rest is not shown]`;
            room -= text.length;
            shown.push(`=== ${f.path} ===\n${text}`);
        }
        let docRoom = MAX_DOCS_SHOWN;
        const earlier = [];
        for (const d of written) {
            if (docRoom < 300) break;
            const text = d.content.length <= docRoom ? d.content : `${d.content.slice(0, docRoom)}\n[...]`;
            docRoom -= text.length;
            earlier.push(`=== ${d.path} ===\n${text}`);
        }
        const what = {
            module: `the README for the folder ${doc.folder}: what this part of the project is for, its main files, ` +
                `classes and functions and how other code uses them, with a short example where the code shows how.`,
            architecture: `ARCHITECTURE.md: the parts of the project (folders and main files), what each is responsible ` +
                `for, how they depend on each other and how a request or data moves through them. A plain list or a ` +
                `simple text diagram, no images.`,
            readme: `the project's README.md: what the project is and does, how to build or install it, how to run ` +
                `or use it, how it is laid out, and links to the other documentation files listed below.`,
        }[doc.kind] || `the documentation file ${doc.path}.`;
        const filesText =
            (shown.length ? `Contents of the most important files:\n${shown.join('\n\n')}\n\n` : '') +
            (earlier.length ? `Documentation already written in this run (link to it, don't repeat it):\n${earlier.join('\n\n')}\n\n` : '') +
            (current !== null ? `The current ${doc.path} (keep what is still correct, fix what the code contradicts, add what is missing):\n${current}\n` : '');
        return (
            `No Memory\n\n` +
            `Write ${what}\n` +
            (doc.what ? `In short: ${doc.what}.\n` : '') +
            `This is a ${stack} project. The person asked: "${request}"\n\n` +
            `Files${Object.keys(summaries).length ? ', with what each is for where known' : ''}:\n` +
            `${lines.join('\n') || '  (none)'}\n\n` +
            (filesText ? pf(filesText) + '\n' : '') +
            `Rules:\n` +
            `- Only what the files above show. If a section you write needs a fact the files don't give, write ` +
            `[to fill in: the fact that is needed] there instead of making it up. Don't add sections or lists just ` +
            `to hold such gaps.\n` +
            `- Use the real file, class and function names exactly as written; never invent commands, options or ` +
            `settings the code doesn't have.\n` +
            `- Write in the language of the person's request. Markdown, no front matter. The first line is a "# " ` +
            `title in words (the project or folder name and what it is), not the file name.\n` +
            `Output ONLY the contents of ${doc.path}, with no code fence around the whole document.`
        );
    }

    /** A row of the plan card as a document: its kind from its path (the person may have edited or added it). */
    function docFor(path, what) {
        if (/(^|\/)ARCHITECTURE\.md$/i.test(path)) return { path, what, kind: 'architecture' };
        if (/^README\.md$/i.test(path)) return { path, what, kind: 'readme' };
        const m = /^(.+)\/README\.md$/i.exec(path);
        if (m) return { path, what, kind: 'module', folder: m[1] };
        return { path, what, kind: 'other' };
    }

    /** Files worth reading whole for one document, best first. */
    function pickDocFiles(doc, files, ranked = []) {
        const inScope = doc.kind === 'module' ? files.filter((p) => p.startsWith(`${doc.folder}/`)) : files;
        const pick = BoudicaCode.PromptBuilder.pickOverviewFiles(inScope, { ranked: ranked.filter((p) => inScope.includes(p)) });
        return pick.filter((p) => p !== doc.path);
    }

    /** The model's document: a single wrapping ``` fence removed. */
    function cleanDoc(raw) {
        let text = String(raw || '').trim();
        const fence = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
        if (fence) text = fence[1].trim();
        return text ? `${text}\n` : '';
    }

    BoudicaCode.DocsWriter = { planDocs, docFor, moduleFolders, buildDocPrompt, pickDocFiles, cleanDoc, isSource, TEST_RE };
})(window);
