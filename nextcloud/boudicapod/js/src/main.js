/**
 * main.js (2026-12-07): shared state, labels and switching between the views.
 * Loads last (templates/main.php).
 *
 * Views: list (all podcasts), setup (files + length, presenters and their
 * voices, style, language; start; progress), script (the checked script, what
 * the check changed, and the audio: per-line play/edit/remove, Make the
 * podcast, downloads), voices (my voice + consent and sharing, where it was
 * used, shared with me, house voices).
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const $ = (id) => document.getElementById(id);

    const App = {
        $,
        views: B.PodViews || (B.PodViews = {}),   // each view file registers itself here
        current: null,                            // the open podcast's id

        // What the person sees for each server setting (the server's own
        // style text is the writing model's instructions, not shown).
        LENGTHS: { short: 'Short', medium: 'Medium', long: 'Long' },
        SPEAKERS: {
            2: ['Two', 'a host and a guest'],
            3: ['Three', 'adds a friendly sceptic who asks the hard questions'],
            4: ['Four', 'adds a second guest for the practical side'],
        },
        STYLES: {
            chatty: ['Chatty', 'relaxed and warm, everyday words'],
            formal: ['Formal', 'measured and precise, like a radio briefing'],
            explainer: ['Explainer', 'for learners: every term explained, each topic summed up'],
            debate: ['Lively debate', 'the presenters push back and test each point'],
        },
        ROLES: { host: 'Host', guest: 'Guest', guest2: 'Second guest', sceptic: 'Sceptic' },
        STATUS: {
            draft: 'Not written yet', queued: 'Waiting to start', working: 'Boudica is writing',
            speaking: 'Boudica is speaking', mixing: 'Putting the audio together',
            ready: 'Script ready', failed: 'Stopped - open it to see why',
        },
        BUSY: ['queued', 'working', 'speaking', 'mixing'],
        SHARES: {
            me: 'Only me',
            org: 'Everyone in my organisation',
            people: 'Named people',
        },

        languageName(code) {
            try {
                return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code;
            } catch (e) {
                return code;
            }
        },

        show(name, arg) {
            ['list', 'setup', 'script', 'voices'].forEach((v) => {
                const el = $('bp' + v.charAt(0).toUpperCase() + v.slice(1));
                if (el) el.classList.toggle('hidden', v !== name);
            });
            App.clearError();
            Object.keys(App.views).forEach((v) => { if (v !== name && App.views[v].leave) App.views[v].leave(); });
            if (App.views[name] && App.views[name].enter) App.views[name].enter(arg);
            global.scrollTo(0, 0);
        },

        error(err) {
            const el = $('bpError');
            el.textContent = (err && err.message) || String(err);
            el.classList.remove('hidden');
            console.warn('[BoudicaPod]', err);
        },

        clearError() { $('bpError').classList.add('hidden'); },

        size(bytes) {
            if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
            return Math.max(1, Math.round(bytes / 1024)) + ' KB';
        },

        /** Options from the server (lengths, styles, languages, limits), fetched once. */
        async options() {
            if (!App._options) App._options = B.PodApi.call('options', {});
            try {
                return await App._options;
            } catch (err) {
                App._options = null;
                throw err;
            }
        },
    };

    /** Every voice this person may use, fetched when asked (force after a change). */
    App.voices = async function (force) {
        if (!App._voices || force) App._voices = B.PodApi.call('voices', {});
        try {
            return await App._voices;
        } catch (err) {
            App._voices = null;
            throw err;
        }
    };

    /** The voices to choose from, grouped as the picker shows them. */
    App.voiceGroups = function (v) {
        const groups = [];
        if (v.mine) groups.push(['My voice', [v.mine]]);
        if (v.shared.length) groups.push(['Shared with me', v.shared]);
        if (v.house.length) groups.push(['House voices', v.house]);
        groups.push(['Built in', v.builtin]);
        return groups;
    };

    App.voiceLabel = function (x) {
        if (x.ref === 'boudica') return 'Boudica (built-in voice)';
        const name = x.name || 'My voice';
        if (x.mine) return `${name} (my voice)`;
        if (x.kind === 'house') return `${name} (house voice${x.share === 'org' ? ' for @' + x.org : ''}${x.spoken_name ? '' : ', unnamed'})`;
        return `${name} (shared by ${x.owner}${x.spoken_name ? '' : ', unnamed'})`;
    };

    /** Plays a sample of a voice; the button shows what is happening. */
    App.playSample = async function (ref, lang, btn) {
        const was = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Loading…';
        try {
            const blob = await B.PodApi.sample(ref, lang || 'en');
            if (!App._player) App._player = new Audio();
            App._player.pause();
            if (App._player.src) URL.revokeObjectURL(App._player.src);
            App._player.src = URL.createObjectURL(blob);
            btn.textContent = 'Playing';
            await App._player.play();
            await new Promise((res) => { App._player.onended = res; App._player.onpause = res; });
        } catch (err) {
            App.error(err);
        } finally {
            btn.disabled = false;
            btn.textContent = was;
        }
    };

    /**
     * One row per presenter with a voice list and a sample button.
     * speakers: [[letter, role], ...]; current: {letter: ref}; lang():
     * the podcast language; onChange(choice) after every change. Returns
     * { value() -> {letter: ref}, problem() -> text or '' }.
     */
    App.voicePicker = function (box, voicesInfo, speakers, current, lang, onChange) {
        box.innerHTML = '';
        const groups = App.voiceGroups(voicesInfo);
        const all = groups.flatMap((g) => g[1]);
        const sels = {};
        const used = new Set(Object.values(current || {}).filter(Boolean));
        speakers.forEach(([letter, role], i) => {
            const row = document.createElement('div');
            row.className = 'bp-voice-row';
            row.innerHTML = '<span class="bp-voice-role"></span><select></select><button type="button" class="bp-btn">▶ Sample</button>';
            row.querySelector('.bp-voice-role').textContent = App.ROLES[role] || role;
            const sel = row.querySelector('select');
            const none = document.createElement('option');
            none.value = '';
            none.textContent = 'Choose a voice…';
            sel.appendChild(none);
            groups.forEach(([label, list]) => {
                const og = document.createElement('optgroup');
                og.label = label;
                list.forEach((x) => {
                    const o = document.createElement('option');
                    o.value = x.ref;
                    o.textContent = App.voiceLabel(x);
                    og.appendChild(o);
                });
                sel.appendChild(og);
            });
            let want = (current || {})[letter];
            if (want && !all.some((x) => x.ref === want)) want = '';      // withdrawn or no longer shared
            if (!want && !(current || {})[letter]) {                      // a first choice: the next free voice
                const free = all.find((x) => !used.has(x.ref));
                if (free) { want = free.ref; used.add(free.ref); }
            }
            sel.value = want || '';
            sel.addEventListener('change', () => onChange && onChange(picker.value()));
            const btn = row.querySelector('button');
            btn.addEventListener('click', () => { if (sel.value) App.playSample(sel.value, lang(), btn); });
            sels[letter] = sel;
            box.appendChild(row);
        });
        const picker = {
            value() {
                const out = {};
                Object.keys(sels).forEach((k) => { if (sels[k].value) out[k] = sels[k].value; });
                return out;
            },
            problem() {
                const v = Object.values(picker.value());
                if (new Set(v).size !== v.length) return 'Each presenter needs a different voice.';
                if (v.length < Object.keys(sels).length) return 'Choose a voice for every presenter.';
                return '';
            },
            gone() {
                return Object.keys(current || {}).filter((k) => current[k] && !all.some((x) => x.ref === current[k]));
            },
        };
        return picker;
    };

    B.Pod = App;

    document.addEventListener('DOMContentLoaded', () => {
        document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => App.show(b.dataset.go)));
        Object.values(App.views).forEach((v) => v.init && v.init());
        App.show('list');
    });
})(window);
