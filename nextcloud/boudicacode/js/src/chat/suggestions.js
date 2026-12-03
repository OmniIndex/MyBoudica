/**
 * suggestions.js
 *
 * One next step after Boudica's changes are saved (step 6 of the
 * 2026-12-03 "more intuitive" work). At most one suggestion, worked out
 * from the files without a model call, so it is quick, the same every time
 * and never made up; it is shown with "Do it" and "Not now", and nothing
 * runs unless the person clicks.
 *
 * In order, the first that applies:
 *   1. unused: a new source file that no other file mentions yet.
 *   2. tests:  the project has tests, but none for a source file just
 *              written.
 *   3. docs:   README.md lists the project's files but not a new one.
 *
 * Each returns the request "Do it" sends, as if the person had typed it,
 * so it goes through the normal route (intent -> plan or change -> review).
 * The request text is English: the model reads it, the person sees it in
 * the chat as what Boudica was asked to do.
 *
 * Pure: chatPanel.js gives it the files and a search function.
 * Classic script — load after docsWriter.js, before chatPanel.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    // Entry points: used by being run, tested through the rest.
    const ENTRY_RE = /^(main|index|app|server|cli|program|__main__|__init__|setup|manage)$/i;

    function stem(path) {
        return path.split('/').pop().replace(/\.[^.]+$/, '');
    }

    /** "fooBar.test.js" / "test_foo_bar.py" / "FooBarTest.java" -> "foobar" */
    function testedStem(path) {
        return stem(path).replace(/^test_/i, '').replace(/[._-]?(test|spec)s?$/i, '').replace(/[._-]/g, '').toLowerCase();
    }

    /**
     * @param {object} ctx
     * @param {Array<{path: string, before: string|null, after: string}>} ctx.saved - the files just saved
     * @param {string[]} ctx.files - the project's files (after saving)
     * @param {string|null} ctx.readme - README.md's text, if there is one
     * @param {(query: string, path: string) => Promise<boolean>} ctx.mentionedElsewhere - does any other file mention `query`?
     * @returns {Promise<{kind: string, text: string, request: string}|null>}
     */
    async function suggest({ saved, files, readme, mentionedElsewhere }) {
        const { isSource, TEST_RE } = BoudicaCode.DocsWriter;
        const sources = saved.filter((f) => isSource(f.path));
        if (!sources.length) return null;   // documentation, config, tests: nothing to suggest
        const created = sources.filter((f) => f.before === null);

        // 1. A new source file nothing uses. Entry points (main, index, app, ...) are used by being run.
        for (const f of created) {
            const s = stem(f.path);
            if (ENTRY_RE.test(s) || s.length < 3) continue;
            if (!(await mentionedElsewhere(s, f.path))) {
                return {
                    kind: 'unused',
                    text: `Nothing in the project uses ${f.path} yet.`,
                    request: `Use ${f.path} where it is needed in the project, so that its code is actually called.`,
                };
            }
        }

        // 2. Tests, when the project already has them.
        const tests = files.filter((p) => TEST_RE.test(p));
        if (tests.length) {
            const tested = new Set(tests.map(testedStem));
            for (const f of sources.filter((x) => !ENTRY_RE.test(stem(x.path)))) {
                const key = stem(f.path).replace(/[._-]/g, '').toLowerCase();
                if (!tested.has(key)) {
                    return {
                        kind: 'tests',
                        text: `There are no tests for ${f.path}.`,
                        request: `Add tests for ${f.path}, in the same style and place as the project's other tests (for example ${tests[0]}).`,
                    };
                }
            }
        }

        // 3. A README that lists the project's files, but not the new one.
        if (readme && created.length) {
            const listsFiles = files.filter((p) => p !== 'README.md' && readme.includes(p.split('/').pop())).length >= 2;
            const missing = created.find((f) => !readme.includes(f.path.split('/').pop()));
            if (listsFiles && missing) {
                return {
                    kind: 'docs',
                    text: `README.md describes the project's files but not ${missing.path}.`,
                    request: `Update README.md so it describes ${missing.path}, keeping the rest as it is.`,
                };
            }
        }
        return null;
    }

    BoudicaCode.Suggestions = { suggest, testedStem };
})(window);
