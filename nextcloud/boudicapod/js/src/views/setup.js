/**
 * views/setup.js (2026-12-07): one podcast's files and settings; start;
 * progress while Boudica writes (it carries on if the page is left).
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.PodViews || (B.PodViews = {});
    const $ = (id) => document.getElementById(id);
    const BUSY = ['queued', 'working', 'speaking', 'mixing'];
    let project = null;
    let picker = null;
    let voicesInfo = null;
    let uploading = 0;
    let poll = null;

    function radios(box, name, items, checked) {
        box.innerHTML = '';
        items.forEach(([value, label, note]) => {
            const l = document.createElement('label');
            l.className = 'bp-choice';
            l.innerHTML = '<input type="radio"><span><strong></strong><small></small></span>';
            const input = l.querySelector('input');
            input.name = name;
            input.value = value;
            input.checked = String(value) === String(checked);
            l.querySelector('strong').textContent = label;
            l.querySelector('small').textContent = note || '';
            box.appendChild(l);
        });
    }

    function picked(name) {
        const el = document.querySelector(`input[name="${name}"]:checked`);
        return el ? el.value : null;
    }

    async function fillChoices(st) {
        const App = B.Pod;
        const o = await App.options();
        radios($('bpLengths'), 'bpLength', Object.keys(o.lengths).map((k) =>
            [k, App.LENGTHS[k] || k, `about ${o.lengths[k]} minutes`]), st.length || 'short');
        radios($('bpSpeakers'), 'bpSpeakersN', o.speakers.map((n) =>
            [n, (App.SPEAKERS[n] || [String(n)])[0], (App.SPEAKERS[n] || [])[1]]), st.speakers || 2);
        radios($('bpStyles'), 'bpStyle', o.styles.map((k) =>
            [k, (App.STYLES[k] || [k])[0], (App.STYLES[k] || [])[1]]), st.style || 'chatty');
        const sel = $('bpLang');
        sel.innerHTML = '';
        const want = st.lang || ((navigator.language || 'en').slice(0, 2));
        o.languages.forEach((code) => {
            const opt = document.createElement('option');
            opt.value = code;
            opt.textContent = App.languageName(code);
            sel.appendChild(opt);
        });
        sel.value = o.languages.includes(want) ? want : (o.languages.includes('en') ? 'en' : o.languages[0]);
        $('bpDropHint').textContent = `Up to ${o.max_files} files, ${o.max_file_mb} MB each: PDF, Word, PowerPoint, OpenDocument, text or Markdown, and images.`;
        $('bpFileInput').accept = o.extensions.join(',');
        $('bpSpeakersNote').textContent = 'A presenter is called by their voice\'s name only when the voice\'s owner allows it; ' +
            'otherwise they are the Host, the Guest and so on. You can change voices later, before making the audio.';
        document.querySelectorAll('input[name="bpSpeakersN"]').forEach((r) => r.addEventListener('change', renderPicker));
        try {
            voicesInfo = await App.voices(true);
        } catch (err) {
            voicesInfo = null;
            App.error(err);
        }
        renderPicker();
    }

    function renderPicker() {
        const App = B.Pod;
        const box = $('bpVoicePicks');
        if (!voicesInfo) { box.innerHTML = ''; picker = null; return; }
        const n = parseInt(picked('bpSpeakersN') || '2', 10);
        const roles = { 2: ['host', 'guest'], 3: ['host', 'guest', 'sceptic'], 4: ['host', 'guest', 'guest2', 'sceptic'] }[n];
        const current = picker ? picker.value() : ((project.settings || {}).voices || {});
        picker = App.voicePicker(box, voicesInfo, roles.map((r, i) => [String.fromCharCode(65 + i), r]), current,
            () => $('bpLang').value, updateStart);
        updateStart();
    }

    function renderFiles() {
        const App = B.Pod;
        const box = $('bpFiles');
        box.innerHTML = '';
        (project.files || []).forEach((f) => {
            const row = document.createElement('div');
            row.className = 'bp-file';
            row.innerHTML = '<span class="bp-file-name"></span><span class="bp-muted bp-small"></span>' +
                '<button class="bp-btn bp-danger" title="Remove this file">Remove</button>';
            row.querySelector('.bp-file-name').textContent = f.name;
            const done = f.bytes === f.expected_bytes;
            row.querySelector('.bp-muted').textContent = done ? App.size(f.expected_bytes) : 'upload not finished';
            const btn = row.querySelector('button');
            btn.disabled = BUSY.includes(project.status);
            btn.addEventListener('click', () => removeFile(f));
            box.appendChild(row);
        });
        updateStart();
    }

    function updateStart() {
        const busy = BUSY.includes(project.status);
        const ready = (project.files || []).some((f) => f.bytes === f.expected_bytes);
        $('bpStartBtn').disabled = busy || uploading > 0 || !ready;
        $('bpStartBtn').textContent = project.status === 'ready' ? 'Write it again' : 'Write the script';
        const dup = picker && picker.problem() === 'Each presenter needs a different voice.';
        if (dup) $('bpStartBtn').disabled = true;
        $('bpStartNote').textContent = uploading > 0 ? 'Waiting for the uploads to finish'
            : !ready ? 'Add at least one file' : dup ? 'Each presenter needs a different voice' : '';
        $('bpToScriptBtn').classList.toggle('hidden', project.status !== 'ready');
        $('bpDrop').classList.toggle('bp-disabled', busy);
    }

    async function load(id) {
        project = await B.PodApi.call('project', { id });
        $('bpTitle').value = project.title || '';
        await fillChoices(project.settings || {});
        renderFiles();
        showProgress(project);
        if (BUSY.includes(project.status)) startPolling();
        else if (project.status === 'failed' && project.message) B.Pod.error(new Error(project.message));
    }

    async function addFiles(fileList) {
        const App = B.Pod;
        if (!project || BUSY.includes(project.status)) return;
        App.clearError();
        for (const file of Array.from(fileList)) {
            const row = document.createElement('div');
            row.className = 'bp-file';
            row.innerHTML = '<span class="bp-file-name"></span><span class="bp-muted bp-small">0%</span><span></span>' +
                '<div class="bp-bar"><div class="bp-bar-fill"></div></div>';
            row.querySelector('.bp-file-name').textContent = file.name;
            $('bpFiles').appendChild(row);
            uploading++;
            updateStart();
            try {
                await B.PodApi.addFile(project.id, file, (f) => {
                    row.querySelector('.bp-bar-fill').style.width = Math.round(f * 100) + '%';
                    row.querySelector('.bp-muted').textContent = Math.round(f * 100) + '%';
                });
            } catch (err) {
                App.error(new Error(`${file.name}: ${err.message}`));
            } finally {
                uploading--;
            }
        }
        $('bpFileInput').value = '';
        project = await B.PodApi.call('project', { id: project.id });
        renderFiles();
    }

    async function removeFile(f) {
        try {
            await B.PodApi.call('file_delete', { id: project.id, file_id: f.id });
            project = await B.PodApi.call('project', { id: project.id });
            renderFiles();
        } catch (err) {
            B.Pod.error(err);
        }
    }

    async function start() {
        const App = B.Pod;
        App.clearError();
        try {
            await B.PodApi.call('build', {
                id: project.id, title: $('bpTitle').value.trim(),
                length: picked('bpLength'), speakers: parseInt(picked('bpSpeakersN'), 10),
                style: picked('bpStyle'), lang: $('bpLang').value,
                voices: picker ? picker.value() : {},
            });
            project.status = 'queued';
            renderFiles();
            showProgress({ status: 'queued', progress: 0, message: 'Waiting to start' });
            startPolling();
        } catch (err) {
            App.error(err);
        }
    }

    function showProgress(s) {
        const busy = BUSY.includes(s.status);
        $('bpProgress').classList.toggle('hidden', !busy);
        if (!busy) return;
        const pct = Math.round((s.progress || 0) * 100);
        $('bpProgressMsg').textContent = s.queue_position ? `Waiting: ${s.queue_position} ahead` : (s.message || 'Working');
        $('bpProgressPct').textContent = pct + '%';
        $('bpProgressBar').style.width = pct + '%';
    }

    function startPolling() {
        stopPolling();
        const id = project.id;
        poll = global.setInterval(async () => {
            try {
                const s = await B.PodApi.call('status', { id });
                if (!project || project.id !== id) return;
                showProgress(s);
                if (!BUSY.includes(s.status)) {
                    stopPolling();
                    if (s.status === 'ready') B.Pod.show('script', id);
                    else { await load(id); }
                }
            } catch (err) {
                /* a missed poll is fine; the next one tries again */
            }
        }, 4000);
    }

    function stopPolling() {
        if (poll) global.clearInterval(poll);
        poll = null;
    }

    views.setup = {
        init() {
            const drop = $('bpDrop');
            drop.addEventListener('click', () => $('bpFileInput').click());
            drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('bpFileInput').click(); } });
            drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('bp-over'); });
            drop.addEventListener('dragleave', () => drop.classList.remove('bp-over'));
            drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('bp-over'); addFiles(e.dataTransfer.files); });
            $('bpFileInput').addEventListener('change', (e) => addFiles(e.target.files));
            $('bpStartBtn').addEventListener('click', start);
            $('bpToScriptBtn').addEventListener('click', () => B.Pod.show('script', project.id));
        },
        enter(id) {
            B.Pod.current = id;
            picker = null;
            project = { id, files: [], status: 'draft' };
            renderFiles();
            load(id).catch((err) => B.Pod.error(err));
        },
        leave() { stopPolling(); },
    };
})(window);
