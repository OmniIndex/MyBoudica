/**
 * main.js (2026-12-30): the homework page. One chat per browser tab, kept in
 * sessionStorage so a reload doesn't lose it; "Start again" begins a new one.
 */
(function (global) {
    'use strict';

    const Api = global.BoudicaCode.HomeworkApi;
    const $ = (id) => document.getElementById(id);
    const KEY = 'boudica_homework_chat';
    const me = (global.OC && OC.getCurrentUser && (OC.getCurrentUser() || {}).uid) || '';
    const HINTS = {
        help: 'Type the question you are stuck on.',
        quiz: 'What should Boudica test you on? For example: fractions, the water cycle, my notes.',
        check: 'Type the question and your working, one line for each step.',
    };

    let info = null, busy = false, chosen = global.BOUDICA_HOMEWORK || {};
    let chat = load();

    function fresh() {
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
        return { me, id, turns: [], file: null };
    }
    function load() {
        try {
            const c = JSON.parse(sessionStorage.getItem(KEY) || 'null');
            if (c && c.me === me && c.id && Array.isArray(c.turns)) return c;   // never another person's on a shared computer
        } catch (e) { /* start afresh */ }
        return fresh();
    }
    function save() {
        try { sessionStorage.setItem(KEY, JSON.stringify(chat)); } catch (e) { /* the page still works */ }
    }

    // **bold** and line breaks; everything else stays as text.
    function rich(text) {
        const box = document.createElement('div');
        text.replace(/^#{1,4}\s+(.*)$/gm, '**$1**').split(/(\*\*[^*\n]+\*\*)/).forEach((part) => {
            if (/^\*\*[^*\n]+\*\*$/.test(part)) {
                const b = document.createElement('strong');
                b.textContent = part.slice(2, -2);
                box.append(b);
            } else {
                box.append(part);
            }
        });
        return box;
    }
    function bubble(turn) {
        const el = document.createElement('div');
        el.className = 'bh-turn bh-' + turn.who;
        const who = document.createElement('span');
        who.className = 'bh-who';
        who.textContent = turn.who === 'me' ? 'You' : 'Boudica';
        el.append(who, turn.who === 'me' ? Object.assign(document.createElement('div'), { textContent: turn.text }) : rich(turn.text));
        $('bhLog').append(el);
        el.scrollIntoView({ block: 'nearest' });
    }
    function drawFile() {
        $('bhFile').hidden = !chat.file;
        $('bhAttach').hidden = !!chat.file;
        if (!chat.file) return;
        $('bhFileName').textContent = chat.file.name + ' (see what Boudica read)';
        $('bhFileText').textContent = chat.file.text;
    }
    function problem(text) {
        $('bhError').textContent = text || '';
        $('bhError').hidden = !text;
    }
    function wait(text) {
        busy = !!text;
        $('bhWait').textContent = text || '';
        $('bhWait').hidden = !text;
        ['bhSend', 'bhAttach', 'bhNew', 'bhFileRemove'].forEach((id) => { $(id).disabled = busy; });
    }

    function drawYear() {
        const s = info && info.schools.find((x) => x.id === chosen.school && x.years.includes(chosen.year));
        $('bhYearBtn').hidden = !s;
        $('bhYearForm').hidden = !!s;
        $('bhAsk').hidden = !s;
        $('bhHelp').hidden = !s;                        // always there: no model has to notice first
        if (s) $('bhHelpText').textContent = s.help_lines;
        if (s) $('bhYearBtn').textContent = chosen.year + (s.id === 'other' ? '' : ', ' + s.name) + ' (change)';
    }
    function fillYears() {
        const s = info.schools.find((x) => x.id === $('bhSchool').value);
        $('bhYear').replaceChildren(new Option('Choose', ''), ...(s ? s.years : []).map((y) => new Option(y, y, false, y === chosen.year)));
    }
    async function saveYear(ev) {
        ev.preventDefault();
        const next = { school: $('bhSchool').value, year: $('bhYear').value };
        problem('');
        try {
            const res = await fetch(OC.generateUrl('/apps/boudicahomework/year'), {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', requesttoken: OC.requestToken },
                body: JSON.stringify(next),
            });
            if (!res.ok) throw new Error();
        } catch (e) {
            problem('Your year could not be saved. Please try again.');
            return;
        }
        chosen = next;
        drawYear();
        $('bhText').focus();
    }

    const mode = () => document.querySelector('#bhAsk input[name=mode]:checked').value;

    async function send(ev) {
        ev.preventDefault();
        const text = $('bhText').value.trim();
        if (busy) return;
        if (!text) { problem(HINTS[mode()]); return; }
        problem('');
        const mine = { who: 'me', text };
        bubble(mine);
        $('bhText').value = '';
        wait('Boudica is thinking. It checks every reply before you see it, so this can take a minute.');
        try {
            const r = await Api.call('ask', {
                chat: chat.id, message: text, mode: mode(), school: chosen.school, year: chosen.year,
                material: chat.file ? chat.file.text : '', material_name: chat.file ? chat.file.name : '',
            });
            const theirs = { who: 'boudica', text: r.text };
            chat.turns.push(mine, theirs);
            save();
            bubble(theirs);
        } catch (err) {
            $('bhLog').lastElementChild.remove();
            $('bhText').value = text;                   // nothing typed is lost
            problem(err.message);
        }
        wait('');
        $('bhText').focus();
    }

    async function attach(file) {
        if (!file || busy) return;
        problem('');
        wait('Reading ' + file.name + '…');
        try {
            chat.file = await Api.readFile(file, info.max_bytes);
            save();
            if (chat.file.cut) problem('That is a long one: Boudica read the first part only.');
            else if (chat.file.printed_only) problem('This Boudica reads clear print in photos, but not handwriting. Open it below to see what it read.');
        } catch (err) {
            problem(err.message);
        }
        wait('');
        drawFile();
    }

    async function start() {
        $('bhAsk').hidden = true;
        chat.turns.forEach(bubble);
        drawFile();
        $('bhText').placeholder = HINTS.help;
        document.querySelectorAll('#bhAsk input[name=mode]').forEach((r) => r.addEventListener('change', () => { $('bhText').placeholder = HINTS[mode()]; }));
        $('bhAsk').addEventListener('submit', send);
        $('bhText').addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && mode() !== 'check') { e.preventDefault(); $('bhAsk').requestSubmit(); }
        });
        $('bhAttach').addEventListener('click', () => $('bhPick').click());
        $('bhPick').addEventListener('change', () => { attach($('bhPick').files[0]); $('bhPick').value = ''; });
        $('bhFileRemove').addEventListener('click', () => { chat.file = null; save(); drawFile(); });
        $('bhNew').addEventListener('click', () => { chat = fresh(); save(); $('bhLog').replaceChildren(); problem(''); drawFile(); $('bhText').focus(); });
        $('bhSchool').addEventListener('change', fillYears);
        $('bhYearForm').addEventListener('submit', saveYear);
        $('bhYearBtn').addEventListener('click', () => { $('bhYearForm').hidden = false; $('bhSchool').focus(); });
        try {
            info = await Api.call('info');
        } catch (err) {
            problem(err.message);
            return;
        }
        $('bhSchool').replaceChildren(new Option('Choose', ''), ...info.schools.map((s) => new Option(s.name, s.id, false, s.id === chosen.school)));
        fillYears();
        drawYear();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})(window);
