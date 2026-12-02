/**
 * views/editor.js (2026-12-02): check every line - when it starts and what it
 * says - and preview it with the video, then make the finished video.
 *
 * Preview runs in the browser: the video plays (its own sound turned down)
 * and each spoken line is started with Web Audio at its start time, so moving
 * a line needs no work on the server. Changing a line's words marks it
 * "not spoken yet" until Speak; the server will not make the video while a
 * line is unspoken.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.NarrateViews || (B.NarrateViews = {});
    const $ = (id) => document.getElementById(id);
    const GAP = 0.1;                       // seconds a line must end before the next one starts

    let project = null;
    let lines = [];
    let duration = 0;
    let ctx = null;                        // AudioContext, made on the first Play
    const buffers = new Map();             // line id -> { version, buffer }
    const active = new Map();              // line id -> AudioBufferSourceNode now playing
    let raf = 0, pollTimer = null, exportUrls = [];
    let base = null, syncTimer = null;     // video time + audio clock when the lines were scheduled
    let videoReady = false, audioReady = false, lastT = -1, stalled = false;

    // Play stays off until the video can play through and every spoken line is
    // here: pressed earlier, the video stalled while the voices ran on (user, ts-1).
    function readyState(msg) {
        const ok = videoReady && audioReady;
        const btn = $('bnPlayBtn');
        btn.disabled = !ok;
        if (!ok && $('bnVideo').paused) btn.textContent = msg || (!videoReady ? 'Getting the video...' : 'Getting the narration...');
        else if ($('bnVideo').paused) btn.textContent = 'Play with narration';
    }

    // ── helpers ───────────────────────────────────────────────────────────
    function api(name, body) { return B.NarrateApi.call(name, Object.assign({ id: project.id }, body || {})); }

    // A line is checked against EVERY other line (not just the next one): an
    // earlier long line can still be speaking when this one starts, and the
    // later line of an overlapping pair must show it too (2026-12-02: two
    // lines 0.35 s apart played over each other and neither timeline marker
    // was red, because the later marker covered the earlier one).
    function fit(i) {
        const l = lines[i];
        if (!l.spoken) return { cls: 'bn-warn', text: 'Not spoken yet - press Speak' };
        const end = l.start + l.dur;
        for (let j = 0; j < i; j++) {
            const o = lines[j];
            if (o.spoken && o.start + o.dur + GAP > l.start) {
                return { cls: 'bn-bad', text: `Starts while line ${j + 1} is still speaking (${(o.start + o.dur + GAP - l.start).toFixed(1)} s)` };
            }
        }
        for (let j = i + 1; j < lines.length; j++) {
            const o = lines[j];
            if (end + GAP > o.start) return { cls: 'bn-bad', text: `Runs ${(end + GAP - o.start).toFixed(1)} s into line ${j + 1}` };
        }
        if (end > duration) return { cls: 'bn-bad', text: `Runs ${(end - duration).toFixed(1)} s past the end of the video` };
        return { cls: 'bn-ok', text: `${l.dur.toFixed(1)} s` };
    }

    /** Timeline lane for each line: overlapping lines go on separate lanes so none hides another. */
    function lanes() {
        const ends = [], out = [];
        lines.forEach((l) => {
            const e = l.start + Math.max(l.dur, 0.8);
            let k = ends.findIndex((x) => x + GAP <= l.start);
            if (k < 0) { k = ends.length; ends.push(e); } else ends[k] = e;
            out.push(k);
        });
        return { lane: out, count: Math.max(1, ends.length) };
    }

    function pct(t) { return Math.max(0, Math.min(100, (t / (duration || 1)) * 100)); }

    // ── loading ───────────────────────────────────────────────────────────
    async function load(id, keepScroll) {
        const App = B.Narrate;
        const y = global.scrollY;
        project = await B.NarrateApi.call('project', { id });
        duration = project.video.duration || 0;
        lines = project.lines.slice().sort((a, b) => a.start - b.start);
        $('bnEditorTitle').textContent = project.title || project.video.name;
        const used = (project.settings || {}).lang_used;
        $('bnEditorLang').textContent = used && B.NarrateLanguageName ? 'Narration in ' + B.NarrateLanguageName(used) : '';
        const vol = (project.settings || {}).orig_volume;
        $('bnOrigVol').value = vol == null ? 0.35 : vol;
        $('bnVideo').volume = parseFloat($('bnOrigVol').value);
        $('bnOrigPct').textContent = Math.round(parseFloat($('bnOrigVol').value) * 100) + '%';
        $('bnOrigWrap').classList.toggle('hidden', !project.video.has_audio);
        renderTimeline();
        renderLines();
        loadAudio();
        if (keepScroll) global.scrollTo(0, y);
        if (project.status === 'exporting') watchExport();
        else showExport(project.export_ready);
        return App;
    }

    async function loadAudio() {
        audioReady = false;
        readyState();
        for (const l of lines) {
            if (!l.spoken || !l.dur) continue;
            const have = buffers.get(l.id);
            if (have && have.version === l.version) continue;
            try {
                const blob = await B.NarrateApi.fetchFile(project.id, 'line', { line_id: l.id });
                const c = audioCtx();
                const buffer = await c.decodeAudioData(await blob.arrayBuffer());
                buffers.set(l.id, { version: l.version, buffer });
                if (!$('bnVideo').paused) schedule();             // arrived while the preview was playing
            } catch (err) {
                console.warn('[BoudicaNarrate] line audio', l.id, err);
            }
        }
        audioReady = true;
        readyState();
    }

    function audioCtx() {
        if (!ctx) ctx = new (global.AudioContext || global.webkitAudioContext)();
        return ctx;
    }

    // ── timeline ──────────────────────────────────────────────────────────
    function renderTimeline() {
        const parts = $('bnTimelineParts');
        parts.innerHTML = '';
        (project.scenes || []).forEach((s, i) => {
            const d = document.createElement('div');
            d.className = 'bn-tl-scene' + (i % 2 ? ' bn-alt' : '');
            d.style.left = pct(s.start) + '%';
            d.style.width = (pct(s.end) - pct(s.start)) + '%';
            d.title = `${B.Narrate.clock(s.start)}-${B.Narrate.clock(s.end)}: ${s.kind}`;
            parts.appendChild(d);
        });
        const box = $('bnTimelineLines');
        box.innerHTML = '';
        const L = lanes();
        const laneH = L.count > 1 ? 24 : 36;
        box.style.height = (L.count * laneH) + 'px';
        $('bnTimeline').style.height = (L.count * laneH + 28) + 'px';
        lines.forEach((l, i) => {
            const m = document.createElement('div');
            m.className = 'bn-tl-line ' + fit(i).cls;
            m.style.top = (L.lane[i] * laneH) + 'px';
            m.style.height = (laneH - 2) + 'px';
            m.style.lineHeight = (laneH - 2) + 'px';
            m.style.left = pct(l.start) + '%';
            m.style.width = Math.max(0.6, pct(l.start + Math.max(l.dur, 0.8)) - pct(l.start)) + '%';
            m.title = `${B.Narrate.clock(l.start)}  ${l.text}`;
            m.textContent = String(i + 1);
            m.dataset.id = l.id;
            m.addEventListener('pointerdown', (e) => dragStart(e, l, m));
            box.appendChild(m);
        });
    }

    function dragStart(e, l, m) {
        e.preventDefault();
        e.stopPropagation();
        const track = $('bnTimeline').getBoundingClientRect();
        const startX = e.clientX, startT = l.start;
        let moved = false, t = startT;
        m.setPointerCapture(e.pointerId);
        m.classList.add('bn-dragging');
        const move = (ev) => {
            const dx = ev.clientX - startX;
            if (Math.abs(dx) > 3) moved = true;
            t = Math.max(0, Math.min(duration - 0.1, startT + (dx / track.width) * duration));
            t = Math.round(t * 10) / 10;
            m.style.left = pct(t) + '%';
            m.title = B.Narrate.clock(t);
        };
        const up = async () => {
            m.removeEventListener('pointermove', move);
            m.removeEventListener('pointerup', up);
            m.classList.remove('bn-dragging');
            if (!moved) { seek(l.start); return; }
            await saveStart(l, t);
        };
        m.addEventListener('pointermove', move);
        m.addEventListener('pointerup', up);
    }

    function seekFromTrack(e) {
        if (e.target.classList.contains('bn-tl-line')) return;
        const r = $('bnTimeline').getBoundingClientRect();
        seek(((e.clientX - r.left) / r.width) * duration);
    }

    // ── line list ─────────────────────────────────────────────────────────
    function renderLines() {
        const App = B.Narrate;
        const list = $('bnLineList');
        list.innerHTML = '';
        if (!lines.length) {
            list.innerHTML = '<p class="bn-muted">No lines. Use <strong>Add a line here</strong>, or go back to <strong>Notes and voice</strong> and let Boudica write them.</p>';
        }
        lines.forEach((l, i) => {
            const f = fit(i);
            const row = document.createElement('div');
            row.className = 'bn-line';
            row.dataset.id = l.id;
            row.innerHTML =
                '<div class="bn-line-top">' +
                '  <span class="bn-line-no"></span>' +
                '  <input class="bn-line-time" aria-label="Start time" title="Start time (minutes:seconds)">' +
                '  <span class="bn-fit"></span>' +
                '  <span class="bn-spacer"></span>' +
                '  <button class="bn-btn bn-play" title="Play from just before this line">&#9654; Play</button>' +
                '  <button class="bn-btn bn-speak">Speak</button>' +
                '  <button class="bn-btn bn-danger bn-del" title="Delete this line">&times;</button>' +
                '</div>' +
                '<textarea class="bn-line-text" rows="2" maxlength="400" aria-label="Words"></textarea>' +
                '<div class="bn-line-notes bn-muted bn-small"></div>';
            row.querySelector('.bn-line-no').textContent = String(i + 1);
            const time = row.querySelector('.bn-line-time');
            time.value = App.clock(l.start);
            const fitEl = row.querySelector('.bn-fit');
            fitEl.textContent = f.text;
            fitEl.className = 'bn-fit ' + f.cls;
            const text = row.querySelector('.bn-line-text');
            text.value = l.text;
            const notes = row.querySelector('.bn-line-notes');
            if (l.source === 'edited') notes.textContent = 'Your own wording.';
            else if (l.source === 'screen') notes.textContent = 'You said nothing here, so Boudica described what is on screen.';
            else if (l.notes) notes.textContent = 'You said: ' + l.notes;
            const speakBtn = row.querySelector('.bn-speak');
            speakBtn.classList.toggle('bn-primary', !l.spoken);

            time.addEventListener('change', () => {
                const t = App.parseClock(time.value);
                if (!isFinite(t) || t < 0 || t >= duration) {
                    App.error(new Error('Type a start time inside the video, like 1:05.5'));
                    time.value = App.clock(l.start);
                    return;
                }
                saveStart(l, t);
            });
            text.addEventListener('change', () => saveText(l, text.value));
            row.querySelector('.bn-play').addEventListener('click', () => playFrom(Math.max(0, l.start - 0.5)));
            speakBtn.addEventListener('click', () => speak(l, text.value, speakBtn));
            row.querySelector('.bn-del').addEventListener('click', () => removeLine(l));
            list.appendChild(row);
        });
    }

    async function saveStart(l, t) {
        try {
            await api('line_update', { line_id: l.id, start: Math.round(t * 100) / 100 });
            await load(project.id, true);
        } catch (err) { B.Narrate.error(err); load(project.id, true); }
    }

    async function saveText(l, txt) {
        txt = txt.replace(/\s+/g, ' ').trim();
        if (!txt || txt === l.text) return;
        try {
            await api('line_update', { line_id: l.id, text: txt });
            await load(project.id, true);
        } catch (err) { B.Narrate.error(err); }
    }

    async function speak(l, txt, btn) {
        btn.disabled = true;
        btn.textContent = 'Speaking...';
        try {
            txt = txt.replace(/\s+/g, ' ').trim();
            if (txt && txt !== l.text) await api('line_update', { line_id: l.id, text: txt });
            await api('line_speak', { line_id: l.id });
            await load(project.id, true);
        } catch (err) {
            B.Narrate.error(err);
            btn.disabled = false;
            btn.textContent = 'Speak';
        }
    }

    async function removeLine(l) {
        if (!global.confirm('Delete this line?')) return;
        try {
            await api('line_delete', { line_id: l.id });
            buffers.delete(l.id);
            await load(project.id, true);
        } catch (err) { B.Narrate.error(err); }
    }

    async function addLine() {
        const t = Math.min(Math.max(0, $('bnVideo').currentTime || 0), Math.max(0, duration - 0.5));
        try {
            const r = await api('line_add', { start: Math.round(t * 10) / 10, text: 'Type the words for this line, then press Speak.' });
            await load(project.id, true);
            const row = document.querySelector(`.bn-line[data-id="${r.line_id}"] .bn-line-text`);
            if (row) { row.focus(); row.select(); }
        } catch (err) { B.Narrate.error(err); }
    }

    // ── preview ───────────────────────────────────────────────────────────
    function stopVoices() {
        active.forEach((src) => { try { src.stop(); } catch (e) { /* already ended */ } });
        active.clear();
    }

    // The redraw loop only moves the clock and playhead. Lines are NOT started
    // from it: a browser draws rarely in a hidden or busy window, and lines
    // then began seconds late with their start cut off (seen on ts-1,
    // 2026-12-02). They are scheduled on the audio clock instead (schedule()).
    function tick() {
        const t = $('bnVideo').currentTime;
        $('bnClock').textContent = `${B.Narrate.clock(t)} / ${B.Narrate.clock(duration)}`;
        $('bnPlayhead').style.left = pct(t) + '%';
        raf = global.requestAnimationFrame(tick);
    }

    /** Every spoken line from now on, at its exact time on the audio clock (called when the video starts playing). */
    function schedule() {
        const v = $('bnVideo');
        if (!ctx || v.paused) return;
        stopVoices();
        const t = v.currentTime, now = ctx.currentTime;
        base = { t, now };
        lines.forEach((l) => {
            const b = buffers.get(l.id);
            if (!b || !l.spoken) return;
            const off = t - l.start;
            if (off >= b.buffer.duration - 0.05) return;          // already over
            const src = ctx.createBufferSource();
            src.buffer = b.buffer;
            src.connect(ctx.destination);
            src.onended = () => { if (active.get(l.id) === src) active.delete(l.id); };
            if (off >= 0) src.start(now, off);                     // in progress: from the right point
            else src.start(now - off);                             // later: at its start time
            active.set(l.id, src);
        });
    }

    // The video can stall without saying so (seen on ts-1: stuck at 0:00 for ~4 s
    // after "playing"). Four times a second, compare where the video really is
    // with where the scheduled lines expect it; more than 0.3 s apart -> schedule again.
    function keepInStep() {
        clearInterval(syncTimer);
        syncTimer = setInterval(() => {
            const v = $('bnVideo');
            if (v.paused || !ctx || !base) return;
            // Not moving (buffering or a slow machine): voices stop and wait.
            if (v.currentTime === lastT) {
                if (!stalled) { stalled = true; stopVoices(); }
                return;
            }
            lastT = v.currentTime;
            if (stalled) { stalled = false; schedule(); return; }  // moving again: from where it is
            const expected = base.t + (ctx.currentTime - base.now) * (v.playbackRate || 1);
            if (Math.abs(v.currentTime - expected) > 0.3) schedule();
        }, 250);
    }

    function seek(t) {
        const v = $('bnVideo');
        stopVoices();
        v.currentTime = Math.max(0, Math.min(duration, t));
    }

    async function playFrom(t) {
        seek(t);
        await play(true);
    }

    async function play(forcePlay) {
        const v = $('bnVideo');
        if (!(videoReady && audioReady)) {
            B.Narrate.error(new Error('Still getting the video and narration from the server - Play works as soon as they are here.'));
            return;
        }
        await audioCtx().resume();
        if (!v.paused && !forcePlay) { v.pause(); return; }
        v.volume = parseFloat($('bnOrigVol').value);
        await v.play().catch((err) => B.Narrate.error(err));
    }

    // ── export ────────────────────────────────────────────────────────────
    function showExport(ready) {
        $('bnExportCard').classList.toggle('hidden', !ready);
        if (ready) {
            $('bnExportMsg').textContent = 'The video is ready.';
            $('bnExportPct').textContent = '';
            $('bnExportBar').style.width = '100%';
            $('bnExportLinks').classList.add('hidden');
            const dl = document.createElement('button');
            dl.className = 'bn-btn bn-primary';
            dl.textContent = 'Get the download links';
            $('bnExportMsg').textContent = 'The video is ready. ';
            $('bnExportMsg').appendChild(dl);
            dl.addEventListener('click', fetchExport);
        }
        $('bnExportBtn').disabled = false;
    }

    async function exportVideo() {
        const unspoken = lines.filter((l) => !l.spoken).length;
        if (unspoken) { B.Narrate.error(new Error(`${unspoken} line(s) are not spoken yet. Press Speak on each first.`)); return; }
        const bad = lines.filter((l, i) => fit(i).cls === 'bn-bad').length;
        if (bad && !global.confirm(`${bad} line(s) overlap the next line or run past the end. Make the video anyway?`)) return;
        try {
            await api('export', {});
            watchExport();
        } catch (err) { B.Narrate.error(err); }
    }

    function watchExport() {
        clearTimeout(pollTimer);
        $('bnExportBtn').disabled = true;
        $('bnExportCard').classList.remove('hidden');
        $('bnExportLinks').classList.add('hidden');
        const id = project.id;
        const step = async () => {
            if (!project || project.id !== id) return;
            try {
                const st = await api('status', {});
                $('bnExportMsg').textContent = st.status === 'exporting' ? (st.message || 'Making the video') : st.message;
                $('bnExportBar').style.width = Math.round((st.progress || 0) * 100) + '%';
                if (st.status === 'exporting') { pollTimer = setTimeout(step, 2000); return; }
                $('bnExportBtn').disabled = false;
                if (st.export_ready) fetchExport();
            } catch (err) { B.Narrate.error(err); $('bnExportBtn').disabled = false; }
        };
        step();
    }

    async function fetchExport() {
        $('bnExportMsg').textContent = 'Getting the video from the server...';
        try {
            const base = (project.title || 'voice-over').replace(/[^\w\- ]+/g, '').trim() || 'voice-over';
            const mp4 = await B.NarrateApi.fetchFile(project.id, 'export', null, (f) => {
                $('bnExportPct').textContent = Math.round(f * 100) + '%';
                $('bnExportBar').style.width = Math.round(f * 100) + '%';
            });
            const srt = await B.NarrateApi.fetchFile(project.id, 'srt');
            exportUrls.forEach((u) => URL.revokeObjectURL(u));
            exportUrls = [URL.createObjectURL(mp4), URL.createObjectURL(srt)];
            $('bnDownloadMp4').href = exportUrls[0];
            $('bnDownloadMp4').download = base + ' (narrated).mp4';
            $('bnDownloadSrt').href = exportUrls[1];
            $('bnDownloadSrt').download = base + ' (narrated).srt';
            $('bnExportLinks').classList.remove('hidden');
            $('bnExportMsg').textContent = 'The video is ready.';
            $('bnExportPct').textContent = '';
        } catch (err) { B.Narrate.error(err); }
    }

    // ── view ──────────────────────────────────────────────────────────────
    views.editor = {
        init() {
            const v = $('bnVideo');
            $('bnPlayBtn').addEventListener('click', () => play(false));
            v.addEventListener('play', () => { $('bnPlayBtn').textContent = 'Pause'; });
            v.addEventListener('pause', () => { stopVoices(); clearInterval(syncTimer); readyState(); });
            v.addEventListener('seeking', stopVoices);
            v.addEventListener('waiting', stopVoices);             // buffering: the video stops, so do the voices
            v.addEventListener('playing', () => { schedule(); keepInStep(); });   // on start and after buffering
            v.addEventListener('seeked', () => { if (!v.paused) schedule(); });
            v.addEventListener('canplaythrough', () => { videoReady = true; readyState(); });
            v.addEventListener('emptied', () => { videoReady = false; readyState(); });
            v.addEventListener('click', () => { if (videoReady && audioReady) play(false); });
            $('bnOrigVol').addEventListener('input', (e) => {
                v.volume = parseFloat(e.target.value);
                $('bnOrigPct').textContent = Math.round(v.volume * 100) + '%';
            });
            // Saved when let go: the finished video uses the same level.
            $('bnOrigVol').addEventListener('change', async (e) => {
                if (!project) return;
                try {
                    await api('settings', { orig_volume: parseFloat(e.target.value) });
                    if (project.export_ready) { project.export_ready = false; showExport(false); }
                } catch (err) { B.Narrate.error(err); }
            });
            $('bnTimeline').addEventListener('click', seekFromTrack);
            $('bnAddLineBtn').addEventListener('click', addLine);
            $('bnExportBtn').addEventListener('click', exportVideo);
            $('bnToSetupBtn').addEventListener('click', () => project && B.Narrate.show('setup', project.id));
        },
        enter(id) {
            const App = B.Narrate;
            buffers.clear();
            $('bnExportCard').classList.add('hidden');
            load(id).catch((err) => App.error(err));
            videoReady = false; audioReady = false; lastT = -1; stalled = false;
            readyState();
            App.videoUrl(id, (f) => readyState(`Getting the video... ${Math.round(f * 100)}%`))
                .then((url) => { $('bnVideo').src = url; })
                .catch((err) => App.error(err));
            cancelAnimationFrame(raf);
            raf = global.requestAnimationFrame(tick);
        },
        leave() {
            cancelAnimationFrame(raf);
            clearInterval(syncTimer);
            clearTimeout(pollTimer);
            $('bnVideo').pause();
            stopVoices();
            project = null;
        },
    };
})(window);
