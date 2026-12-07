/**
 * views/script.js (2026-12-07): the checked script and what the check
 * changed; the audio: voices per presenter, each line played / edited /
 * removed, Make the podcast (the server speaks what is missing, adds the AI
 * notice and mixes MP3 + M4A + transcript), listen and download. Copy and
 * download the script as text.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.PodViews || (B.PodViews = {});
    const $ = (id) => document.getElementById(id);
    let project = null;
    let picker = null;
    let poll = null;
    let lineAudio = null;

    const busy = () => B.Pod.BUSY.includes(project.status);
    const lang = () => (project.settings || {}).lang || 'en';

    function who(letter) {
        const App = B.Pod;
        const r = (project.report || {});
        const name = (r.names || {})[letter];
        const role = App.ROLES[(r.speakers || {})[letter]] || letter;
        return { name: name || role, role: name ? role : '' };
    }

    function asText() {
        const s = project.script || {};
        const out = [s.title || project.title || 'Boudica Podcast', ''];
        (s.segments || []).forEach((seg) => {
            out.push('', '## ' + seg.heading, '');
            seg.lines.forEach((l) => out.push(`${who(l.speaker).name}: ${l.text}`));
        });
        out.push('', '(AI-generated script, Boudica Pod)');
        return out.join('\n');
    }

    function fileName(ext) {
        return ((project.title || 'podcast').replace(/[^\w -]+/g, '').trim() || 'podcast') + '.' + ext;
    }

    function save(blob, name) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        a.click();
        global.setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }

    async function reload() {
        project = await B.PodApi.call('project', { id: project.id });
        render();
    }

    function turnRow(l) {
        const w = who(l.speaker);
        const row = document.createElement('div');
        row.className = 'bp-turn';
        row.innerHTML = '<div class="bp-who"><span></span><small></small></div>' +
            '<div><div class="bp-text"></div><div class="bp-line-tools">' +
            '<button class="bp-mini" data-a="play"></button><button class="bp-mini" data-a="edit">Edit</button>' +
            '<button class="bp-mini" data-a="remove">Remove</button><span class="bp-tag"></span></div></div>';
        row.querySelector('.bp-who span').textContent = w.name;
        row.querySelector('.bp-who small').textContent = w.role;
        row.querySelector('.bp-text').textContent = l.text;
        row.querySelector('.bp-tag').textContent = l.verdict === 'edited' ? 'edited by you' : '';
        const play = row.querySelector('[data-a="play"]');
        play.textContent = l.spoken ? '▶ Play' : '▶ Speak';
        play.title = l.spoken ? 'Play this line' : 'Speak this line in its voice, then play it';
        row.querySelectorAll('button').forEach((b) => { b.disabled = busy(); });
        play.addEventListener('click', () => playLine(l, play));
        row.querySelector('[data-a="edit"]').addEventListener('click', () => editLine(l, row));
        const rm = row.querySelector('[data-a="remove"]');
        rm.addEventListener('click', async () => {
            if (rm.dataset.sure !== '1') {                 // asks on the page, never a browser dialog
                rm.dataset.sure = '1';
                rm.textContent = 'Remove it?';
                global.setTimeout(() => { rm.dataset.sure = ''; rm.textContent = 'Remove'; }, 4000);
                return;
            }
            try {
                await B.PodApi.call('line_delete', { id: project.id, line_id: l.id });
                await reload();
            } catch (err) { B.Pod.error(err); }
        });
        return row;
    }

    async function playLine(l, btn) {
        const was = btn.textContent;
        btn.disabled = true;
        try {
            if (!l.spoken) {
                btn.textContent = 'Speaking…';
                await B.PodApi.call('line_speak', { id: project.id, line_id: l.id });
                l.spoken = true;
            }
            btn.textContent = 'Loading…';
            const blob = await B.PodApi.fetchFile(project.id, 'line', { line_id: l.id });
            if (!lineAudio) lineAudio = new Audio();
            lineAudio.pause();
            if (lineAudio.src) URL.revokeObjectURL(lineAudio.src);
            lineAudio.src = URL.createObjectURL(blob);
            await lineAudio.play();
            btn.textContent = '▶ Play';
            updateAudio();
        } catch (err) {
            B.Pod.error(err);
            btn.textContent = was;
        } finally {
            btn.disabled = false;
        }
    }

    function editLine(l, row) {
        const text = row.querySelector('.bp-text');
        const tools = row.querySelector('.bp-line-tools');
        tools.classList.add('hidden');
        text.innerHTML = '<textarea rows="3" class="bp-edit"></textarea><div class="bp-actions">' +
            '<button class="bp-btn bp-primary">Save</button><button class="bp-btn">Cancel</button></div>';
        const ta = text.querySelector('textarea');
        ta.value = l.text;
        ta.focus();
        const [ok, cancel] = text.querySelectorAll('button');
        cancel.addEventListener('click', () => render());
        ok.addEventListener('click', async () => {
            ok.disabled = true;
            ok.textContent = 'Checking…';
            try {
                await B.PodApi.call('line_update', { id: project.id, line_id: l.id, text: ta.value });
                await reload();
            } catch (err) {
                B.Pod.error(err);
                ok.disabled = false;
                ok.textContent = 'Save';
            }
        });
    }

    function render() {
        const App = B.Pod;
        const s = project.script || {};
        const r = project.report || {};
        $('bpScriptTitle').textContent = project.title || s.title || 'Untitled podcast';
        const st = (project.settings || {});
        $('bpScriptMeta').textContent = [
            `about ${r.est_minutes || 0} minutes (${r.words || 0} words)`,
            (App.STYLES[st.style] || [st.style])[0],
            App.languageName(st.lang || 'en'),
            `${Object.keys(r.speakers || {}).length} presenters`,
            `${(r.files || []).length} files`,
        ].join(' · ');

        const body = $('bpScriptBody');
        body.innerHTML = '';
        (s.segments || []).forEach((seg) => {
            const h = document.createElement('h3');
            h.textContent = seg.heading;
            body.appendChild(h);
            seg.lines.forEach((l) => body.appendChild(turnRow(l)));
        });

        const revised = r.revised_lines || [];
        const dropped = r.dropped_lines || [];
        $('bpCheckSummary').textContent =
            `${r.lines_kept || 0} lines kept · ${revised.length} rewritten · ${dropped.length} taken out` +
            (r.dropped_points ? ` · ${r.dropped_points} key points left out (not found word for word in the file)` : '');
        const box = $('bpChanges');
        box.innerHTML = '';
        revised.forEach((d) => {
            const el = document.createElement('div');
            el.className = 'bp-change';
            el.innerHTML = '<strong>Rewritten</strong> <del></del><div></div><em></em>';
            el.querySelector('del').textContent = d.before;
            el.querySelector('div').textContent = '→ ' + d.after;
            el.querySelector('em').textContent = d.why;
            box.appendChild(el);
        });
        dropped.forEach((d) => {
            const el = document.createElement('div');
            el.className = 'bp-change';
            el.innerHTML = '<strong>Taken out</strong> <del></del><em></em>';
            el.querySelector('del').textContent = d.text;
            el.querySelector('em').textContent = d.reason;
            box.appendChild(el);
        });
        (r.files_not_mentioned || []).forEach((name) => {
            const el = document.createElement('div');
            el.className = 'bp-change';
            el.innerHTML = '<strong>Not covered</strong> <span></span><em>Boudica could not fit this file into the discussion. Write it again, or make the podcast longer.</em>';
            el.querySelector('span').textContent = name;
            box.appendChild(el);
        });
        if (!revised.length && !dropped.length && !(r.files_not_mentioned || []).length) {
            box.innerHTML = '<p class="bp-muted">Every line matched your files first time.</p>';
        }
        renderVoices();
        updateAudio();
    }

    async function renderVoices() {
        const App = B.Pod;
        let info;
        try {
            info = await App.voices(true);
        } catch (err) {
            App.error(err);
            return;
        }
        const roles = (project.report || {}).speakers || {};
        const current = (project.settings || {}).voices || {};
        picker = App.voicePicker($('bpAudioPicks'), info, Object.keys(roles).sort().map((k) => [k, roles[k]]),
            current, lang, () => {
                $('bpVoicesSaveRow').classList.remove('hidden');
                $('bpVoicesSaveNote').textContent = picker.problem();
                $('bpVoicesSaveBtn').disabled = !!picker.problem() && picker.problem() !== 'Choose a voice for every presenter.';
                updateAudio();
            });
        const gone = picker.gone();
        $('bpVoicesSaveRow').classList.toggle('hidden', !gone.length);
        $('bpVoicesSaveNote').textContent = gone.length
            ? `The voice for the ${gone.map((k) => App.ROLES[roles[k]] || k).join(' and the ')} is no longer available: its owner withdrew it or stopped sharing it. Choose another.`
            : '';
        updateAudio();
    }

    function updateAudio() {
        if (!project) return;
        const lines = ((project.script || {}).segments || []).flatMap((s) => s.lines);
        const spoken = lines.filter((l) => l.spoken).length;
        const problem = picker ? picker.problem() : 'Choose a voice for every presenter.';
        const unsaved = !$('bpVoicesSaveRow').classList.contains('hidden');
        $('bpAudioSummary').textContent = `${spoken} of ${lines.length} lines spoken.` +
            (spoken < lines.length ? ' Make the podcast speaks the rest.' : '');
        $('bpMakeBtn').disabled = busy() || !!problem || unsaved;
        $('bpMakeNote').textContent = problem || (unsaved ? 'Press "Use these voices" first.' : '');
        $('bpAudioProgress').classList.toggle('hidden', !busy());
        const done = !!project.audio && !busy();
        $('bpAudioDone').classList.toggle('hidden', !done);
        if (done) {
            const secs = project.audio.seconds || 0;
            $('bpAudioMade').textContent = `${Math.floor(secs / 60)} min ${Math.round(secs % 60)} s · made ${project.audio.made} UTC`;
        }
        if (busy()) startPolling();
    }

    function showProgress(s) {
        const pct = Math.round((s.progress || 0) * 100);
        $('bpAudioMsg').textContent = s.queue_position ? `Waiting: ${s.queue_position} ahead` : (s.message || 'Working');
        $('bpAudioPct').textContent = pct + '%';
        $('bpAudioBar').style.width = pct + '%';
    }

    function startPolling() {
        if (poll) return;
        const id = project.id;
        showProgress(project);
        poll = global.setInterval(async () => {
            try {
                const s = await B.PodApi.call('status', { id });
                if (!project || project.id !== id) return;
                showProgress(s);
                if (!B.Pod.BUSY.includes(s.status)) {
                    stopPolling();
                    await reload();
                    if (s.status === 'ready' && !project.audio && s.message) B.Pod.error(new Error(s.message));
                }
            } catch (err) { /* the next poll tries again */ }
        }, 4000);
    }

    function stopPolling() {
        if (poll) global.clearInterval(poll);
        poll = null;
    }

    views.script = {
        init() {
            $('bpToSetupBtn').addEventListener('click', () => B.Pod.show('setup', project.id));
            $('bpCopyBtn').addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(asText());
                    $('bpCopyBtn').textContent = 'Copied';
                    global.setTimeout(() => { $('bpCopyBtn').textContent = 'Copy the script'; }, 1500);
                } catch (err) {
                    B.Pod.error(new Error('Could not copy: ' + err.message));
                }
            });
            $('bpDownloadBtn').addEventListener('click', () =>
                save(new Blob([asText()], { type: 'text/plain;charset=utf-8' }), fileName('txt')));
            $('bpVoicesSaveBtn').addEventListener('click', async () => {
                B.Pod.clearError();
                try {
                    await B.PodApi.call('voices_set', { id: project.id, voices: picker.value() });
                    $('bpVoicesSaveRow').classList.add('hidden');
                    await reload();
                } catch (err) { B.Pod.error(err); }
            });
            $('bpMakeBtn').addEventListener('click', async () => {
                B.Pod.clearError();
                try {
                    await B.PodApi.call('make_audio', { id: project.id });
                    project.status = 'queued';
                    project.progress = 0;
                    project.message = 'Waiting to start';
                    render();
                } catch (err) { B.Pod.error(err); }
            });
            $('bpListenBtn').addEventListener('click', async () => {
                const btn = $('bpListenBtn');
                btn.disabled = true;
                btn.textContent = 'Loading…';
                try {
                    const p = $('bpPlayer');
                    if (p.src) URL.revokeObjectURL(p.src);
                    p.src = URL.createObjectURL(await B.PodApi.fetchFile(project.id, 'mp3'));
                    p.classList.remove('hidden');
                    await p.play();
                } catch (err) { B.Pod.error(err); }
                btn.disabled = false;
                btn.textContent = 'Listen';
            });
            document.querySelectorAll('[data-dl]').forEach((b) => b.addEventListener('click', async () => {
                const kind = b.dataset.dl;
                const was = b.textContent;
                b.disabled = true;
                b.textContent = 'Loading…';
                try {
                    save(await B.PodApi.fetchFile(project.id, kind), fileName(kind));
                } catch (err) { B.Pod.error(err); }
                b.disabled = false;
                b.textContent = was;
            }));
        },
        async enter(id) {
            B.Pod.current = id;
            $('bpPlayer').classList.add('hidden');
            try {
                project = await B.PodApi.call('project', { id });
                if (!project.script || ['queued', 'working'].includes(project.status) && !project.script) {
                    B.Pod.show('setup', id);
                    return;
                }
                render();
            } catch (err) {
                B.Pod.error(err);
            }
        },
        leave() {
            stopPolling();
            if (lineAudio) lineAudio.pause();
            const p = $('bpPlayer');
            if (p) p.pause();
        },
    };
})(window);
