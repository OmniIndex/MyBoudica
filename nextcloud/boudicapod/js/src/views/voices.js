/**
 * views/voices.js (2026-12-07): my voice (record with consent, name, who may
 * use it, with or without my name; change; withdraw), where my voices were
 * used, voices shared with me, house voices (added with the speaker present:
 * for my organisation by its admins, for everyone on the server by platform
 * admins; 2026-12-08 domain house voices). The server keeps every consent text and checks that the
 * recording reads the passage (narrate_server.py, "voices" section).
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.PodViews || (B.PodViews = {});
    const $ = (id) => document.getElementById(id);
    let info = null;
    let form = null;          // { mode: 'own' | 'house' | 'edit', voice }
    let rec = null, blob = null, timer = null, saving = false;

    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function shareText(v) {
        if (v.kind === 'house') return v.share === 'all' ? 'Everyone on this server' : `Everyone at @${v.org}`;
        if (v.share === 'people') return 'Shared with ' + v.share_with.join(', ');
        return B.Pod.SHARES[v.share] || v.share;
    }

    function sampleBtn(ref) {
        const b = el('button', 'bp-btn', '▶ Sample');
        b.addEventListener('click', () => B.Pod.playSample(ref, 'en', b));
        return b;
    }

    /** A button that asks again on the page before it acts (never a browser dialog). */
    function sureBtn(label, ask, act) {
        const b = el('button', 'bp-btn bp-danger', label);
        b.addEventListener('click', async () => {
            if (b.dataset.sure !== '1') {
                b.dataset.sure = '1';
                b.textContent = ask;
                global.setTimeout(() => { b.dataset.sure = ''; b.textContent = label; }, 5000);
                return;
            }
            b.disabled = true;
            try { await act(); } catch (err) { B.Pod.error(err); b.disabled = false; }
        });
        return b;
    }

    function render() {
        const App = B.Pod;
        const mine = $('bpMine');
        mine.innerHTML = '';
        if (info.mine) {
            const v = info.mine;
            const p = el('p');
            p.appendChild(el('strong', '', v.name || 'My voice (no name yet)'));
            p.appendChild(el('span', 'bp-muted', ` · recorded ${v.created}`));
            mine.appendChild(p);
            mine.appendChild(el('p', 'bp-muted', `${shareText(v)} · ${v.named_use ? 'others may call the presenter by this name' : 'others use it without the name'}`));
            const row = el('div', 'bp-actions');
            row.appendChild(sampleBtn(v.ref));
            const ed = el('button', 'bp-btn', 'Name and sharing');
            ed.addEventListener('click', () => openForm('edit', v));
            row.appendChild(ed);
            const again = el('button', 'bp-btn', 'Record again');
            again.addEventListener('click', () => openForm('own', v));
            row.appendChild(again);
            row.appendChild(sureBtn('Withdraw my voice', 'Withdraw it? This cannot be undone', async () => {
                await B.PodApi.call('voice_withdraw', { voice_id: v.id });
                await load();
            }));
            mine.appendChild(row);
            mine.appendChild(el('p', 'bp-muted bp-small', 'Withdrawing deletes the voice at once: nobody can use it again, in podcasts or narrations. Podcasts already downloaded are not affected.'));
        } else {
            mine.appendChild(el('p', 'bp-muted', 'You have not recorded your voice. Record it to present your own podcasts, and share it if you like.'));
            const b = el('button', 'bp-btn bp-primary', 'Record my voice');
            b.addEventListener('click', () => openForm('own', null));
            mine.appendChild(b);
        }

        const uses = $('bpUses');
        uses.innerHTML = '';
        if (!info.uses.length) {
            uses.appendChild(el('p', 'bp-muted', 'Nobody has used your voice in a podcast yet.'));
        } else {
            const t = el('table', 'bp-table');
            t.innerHTML = '<thead><tr><th>Voice</th><th>Used by</th><th>Podcast</th><th>Lines</th><th>Last</th></tr></thead><tbody></tbody>';
            info.uses.forEach((u) => {
                const tr = el('tr');
                [u.voice + (u.withdrawn ? ' (withdrawn)' : ''), u.used_by, u.title || '(no title)', String(u.lines), u.last]
                    .forEach((x) => tr.appendChild(el('td', '', x)));
                t.querySelector('tbody').appendChild(tr);
            });
            uses.appendChild(t);
        }

        const shared = $('bpShared');
        shared.innerHTML = '';
        if (!info.shared.length) shared.appendChild(el('p', 'bp-muted', 'Nobody has shared a voice with you. A colleague can share theirs on this page.'));
        info.shared.forEach((v) => {
            const r = el('div', 'bp-voice-item');
            const t = el('div');
            t.appendChild(el('strong', '', v.name || 'Unnamed voice'));
            t.appendChild(el('div', 'bp-muted bp-small', `shared by ${v.owner}` + (v.spoken_name ? '' : ' · used without their name')));
            r.appendChild(t);
            r.appendChild(sampleBtn(v.ref));
            shared.appendChild(r);
        });

        const house = $('bpHouse');
        house.innerHTML = '';
        $('bpHouseAddBtn').classList.toggle('hidden', !info.can_add_house);
        info.house.concat(info.builtin).forEach((v) => {
            const r = el('div', 'bp-voice-item');
            const t = el('div');
            t.appendChild(el('strong', '', v.ref === 'boudica' ? 'Boudica' : v.name));
            t.appendChild(el('div', 'bp-muted bp-small', v.ref === 'boudica' ? 'built-in voice; also speaks the AI notice'
                : `${shareText(v)} · ` + (v.spoken_name ? 'presenters may be called by this name' : 'used without the name') + ` · added ${v.created}`));
            r.appendChild(t);
            const acts = el('div', 'bp-actions');
            acts.appendChild(sampleBtn(v.ref));
            if (v.kind === 'house' && v.can_manage) {
                const ed = el('button', 'bp-btn', 'Change');
                ed.addEventListener('click', () => openForm('edit', v));
                acts.appendChild(ed);
                acts.appendChild(sureBtn('Withdraw', 'Withdraw it?', async () => {
                    await B.PodApi.call('voice_withdraw', { voice_id: v.id });
                    await load();
                }));
            }
            r.appendChild(acts);
            house.appendChild(r);
        });
    }

    function radios(box, name, items, checked, onChange) {
        box.innerHTML = '';
        items.forEach(([value, label, note]) => {
            const l = el('label', 'bp-choice');
            l.innerHTML = '<input type="radio"><span><strong></strong><small></small></span>';
            const input = l.querySelector('input');
            input.name = name;
            input.value = value;
            input.checked = value === checked;
            if (onChange) input.addEventListener('change', onChange);
            l.querySelector('strong').textContent = label;
            l.querySelector('small').textContent = note || '';
            box.appendChild(l);
        });
    }

    function picked(name) {
        const x = document.querySelector(`input[name="${name}"]:checked`);
        return x ? x.value : null;
    }

    function openForm(mode, voice) {
        const house = mode === 'house' || (voice && voice.kind === 'house');
        form = { mode, voice, house };
        blob = null;
        $('bpVfTitle').textContent = mode === 'edit' ? (house ? 'Change the house voice' : 'Name and sharing of my voice')
            : house ? 'Add a house voice' : 'Record my voice';
        $('bpVfRecord').classList.toggle('hidden', mode === 'edit');
        $('bpVfPassage').textContent = info.passage;
        $('bpVfPreview').classList.add('hidden');
        $('bpVfRecBtn').textContent = 'Record';
        $('bpVfRecState').textContent = '';
        $('bpVfNameLabel').textContent = house ? 'The speaker\'s name' : 'Name of the voice';
        $('bpVfName').value = voice ? voice.name : '';
        const org = info.domain || (info.mine && info.mine.org) || '';
        // A house voice's scope is chosen when it is added and stays.
        $('bpVfShareBox').classList.toggle('hidden', house && mode === 'edit');
        if (house) {
            const scopes = [['org', 'Everyone in my organisation', `people with an @${org} address`]];
            if (info.is_admin) scopes.push(['all', 'Everyone on this server', 'every organisation using this Boudica server']);
            radios($('bpVfShare'), 'bpVfShareR', scopes, 'org', () => { updateConsentText(); canSave(); });
        } else {
            radios($('bpVfShare'), 'bpVfShareR', [
                ['me', 'Only me', 'for my own podcasts and narrations'],
                ['org', 'Everyone in my organisation', org ? `people with an @${org} address` : 'people with the same email domain as me'],
                ['people', 'Named people', 'only the people I list'],
            ], voice ? voice.share : 'me', () => {
                $('bpVfPeople').classList.toggle('hidden', picked('bpVfShareR') !== 'people');
                canSave();
            });
        }
        $('bpVfPeople').value = voice && voice.share_with ? voice.share_with.join(', ') : '';
        $('bpVfPeople').classList.toggle('hidden', !(voice && voice.share === 'people' && !house));
        radios($('bpVfNamed'), 'bpVfNamedR', [
            ['named', house ? 'With the speaker\'s name' : 'With my name', 'presenters may call each other by this name'],
            ['unnamed', house ? 'Without the name' : 'Without my name', 'the presenter is just the Host, the Guest and so on'],
        ], voice && voice.named_use ? 'named' : 'unnamed', canSave);
        $('bpVfConsent').checked = false;
        updateConsentText();
        $('bpVfNote').textContent = '';
        $('bpVoiceForm').classList.remove('hidden');
        canSave();
    }

    function updateConsentText() {
        const name = $('bpVfName').value.trim() || 'the speaker';
        $('bpVfConsentText').textContent = form.mode === 'edit' ? 'I agree to this change.'
            : form.house ? `${name} is here with me, read the passage themselves, and agrees that ${picked('bpVfShareR') === 'all' ? 'everyone using Boudica on this server' : `everyone using Boudica at @${info.domain}`} may use their voice as chosen above. They can ask for it to be withdrawn at any time.`
            : 'This is my own voice and I am recording it myself now. Boudica may use it as I chose above. I can see every podcast that uses it and withdraw it at any time.';
    }

    function canSave() {
        if (!form) return;
        const needRec = form.mode !== 'edit';
        const ok = $('bpVfConsent').checked && $('bpVfName').value.trim() && (!needRec || blob) && !rec && !saving;
        $('bpVfSaveBtn').disabled = !ok;
    }

    function closeForm() {
        if (rec) { rec.stop(); rec = null; }
        if (timer) global.clearInterval(timer);
        timer = null;
        const p = $('bpVfPreview');
        p.pause();
        $('bpVoiceForm').classList.add('hidden');
        form = null;
    }

    async function toggleRec() {
        if (rec) {
            global.clearInterval(timer);
            timer = null;
            const secs = rec.seconds();
            const r = rec;
            rec = null;
            blob = await r.stop();
            $('bpVfRecBtn').textContent = 'Record again';
            if (secs < 8) {
                blob = null;
                $('bpVfRecState').textContent = 'That was too short: please read the whole passage.';
            } else {
                $('bpVfRecState').textContent = `Recorded ${Math.round(secs)} s. Listen back before you save.`;
                const p = $('bpVfPreview');
                p.src = URL.createObjectURL(blob);
                p.classList.remove('hidden');
            }
            canSave();
            return;
        }
        blob = null;
        try {
            rec = await B.PodRecorder.start();
        } catch (err) {
            $('bpVfRecState').textContent = err.message;
            return;
        }
        canSave();
        $('bpVfRecBtn').textContent = 'Stop';
        timer = global.setInterval(() => {
            const s = rec ? rec.seconds() : 0;
            $('bpVfRecState').textContent = `Recording… ${Math.round(s)} s`;
            if (s >= 58) toggleRec();                 // the server takes up to 60 s
        }, 500);
    }

    async function saveForm() {
        const b = {
            name: $('bpVfName').value.trim(),
            named_use: picked('bpVfNamedR') === 'named',
            consent: true,
        };
        if (!form.house) {
            b.share = picked('bpVfShareR');
            b.share_with = $('bpVfPeople').value.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
        }
        if (saving) return;
        saving = true;                        // one save at a time: a second press made a second voice
        $('bpVfSaveBtn').disabled = true;
        try {
            if (form.mode === 'edit') {
                b.voice_id = form.voice.id;
                await B.PodApi.call('voice_update', b);
            } else {
                $('bpVfNote').textContent = 'Checking the recording and making the voice (this can take a minute)…';
                b.wav = await B.PodApi.base64Of(blob);
                if (form.house) { b.house = true; b.speaker_present = true; b.house_scope = picked('bpVfShareR') || 'org'; }
                await B.PodApi.call('voice_save', b);
            }
            closeForm();
            await load();
        } catch (err) {
            saving = false;
            $('bpVfNote').textContent = err.message;
            canSave();
            return;
        }
        saving = false;
    }

    async function load() {
        info = await B.Pod.voices(true);
        render();
    }

    views.voices = {
        init() {
            $('bpHouseAddBtn').addEventListener('click', () => openForm('house', null));
            $('bpVfRecBtn').addEventListener('click', toggleRec);
            $('bpVfConsent').addEventListener('change', canSave);
            $('bpVfName').addEventListener('input', () => { updateConsentText(); canSave(); });
            $('bpVfSaveBtn').addEventListener('click', saveForm);
            $('bpVfCancelBtn').addEventListener('click', closeForm);
            document.querySelector('#bpVoiceForm .bp-modal-backdrop').addEventListener('click', closeForm);
        },
        enter() {
            load().catch((err) => B.Pod.error(err));
        },
        leave() { if (form) closeForm(); },
    };
})(window);
