/**
 * main.js (2026-12-02): shared state and switching between the views.
 * Loads last (templates/main.php).
 *
 * Views: projects (list + upload), setup (description, notes, names, voice,
 * start), editor (lines, timeline, preview, export). The voice dialog opens
 * over any of them.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const $ = (id) => document.getElementById(id);

    const App = {
        $,
        // Video blob: URLs by project id - the local file just uploaded, or
        // the server's copy once fetched - so a project's video is fetched once.
        videoUrls: new Map(),
        views: B.NarrateViews || (B.NarrateViews = {}),   // each view file registers itself here

        show(name, arg) {
            ['projects', 'setup', 'editor'].forEach((v) => {
                const el = $('bn' + v.charAt(0).toUpperCase() + v.slice(1));
                if (el) el.classList.toggle('hidden', v !== name);
            });
            App.clearError();
            Object.keys(App.views).forEach((v) => { if (v !== name && App.views[v].leave) App.views[v].leave(); });
            if (App.views[name] && App.views[name].enter) App.views[name].enter(arg);
            global.scrollTo(0, 0);
        },

        error(err) {
            const el = $('bnError');
            el.textContent = (err && err.message) || String(err);
            el.classList.remove('hidden');
            console.warn('[BoudicaNarrate]', err);
        },

        clearError() { $('bnError').classList.add('hidden'); },

        /** "1:05.3" from seconds. */
        clock(t) {
            t = Math.max(0, t || 0);
            const m = Math.floor(t / 60);
            const s = t - m * 60;
            return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
        },

        /** Seconds from "1:05.3", "65.3" or "65"; NaN when unreadable. */
        parseClock(txt) {
            const m = String(txt || '').trim().match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
            if (!m) return NaN;
            return (m[1] ? parseInt(m[1], 10) * 60 : 0) + parseFloat(m[2]);
        },

        /** The project's video as a blob: URL (fetched from the server when not on hand). */
        async videoUrl(id, onProgress) {
            if (App.videoUrls.has(id)) return App.videoUrls.get(id);
            const blob = await B.NarrateApi.fetchFile(id, 'video', null, onProgress);
            const url = URL.createObjectURL(blob);
            App.videoUrls.set(id, url);
            return url;
        },

        escape(s) {
            return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        },
    };

    B.Narrate = App;

    document.addEventListener('DOMContentLoaded', () => {
        document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => App.show(b.dataset.go)));
        Object.values(App.views).forEach((v) => v.init && v.init());
        App.show('projects');
    });
})(window);
