/**
 * views/setup.js (2026-12-02): what Boudica needs before it writes - a short
 * description, the person's notes (typed, or recorded while the video plays
 * so their words line up with the screen), names to keep, and the voice.
 * "Write the voice-over" saves it all, starts the job and shows its progress;
 * the editor opens when it is done.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.NarrateViews || (B.NarrateViews = {});
    const $ = (id) => document.getElementById(id);

    let project = null;
    let pendingAudio = null;      // { blob, aligned } recorded here, not yet sent
    let recording = null;         // live recorder while talking over the video
    let pollTimer = null;

    function voiceChoice() {
        const el = document.querySelector('input[name="bnVoice"]:checked');
        return el ? el.value : 'house';
    }

    async function voiceNote() {
        try {
            const v = await B.NarrateApi.call('voice/info', {});
            fillLanguages(v.languages || []);
            const own = document.querySelector('input[name="bnVoice"][value="own"]');
            own.disabled = !v.own;
            if (!v.own && own.checked) document.querySelector('input[name="bnVoice"][value="house"]').checked = true;
            $('bnRecordVoiceBtn').textContent = v.own ? 'change or delete my voice' : 'record my voice first';
            $('bnVoiceNote').textContent = v.house ? '' :
                "Boudica's own voice is not set up on this server yet, so its accent may change from line to line. Your own voice stays the same.";
        } catch (err) {
            B.Narrate.error(err);
        }
    }

    /** Language names in the reader's own language, from the browser (no list of our own). */
    function languageName(code) {
        try {
            return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code;
        } catch (e) { return code; }
    }

    function fillLanguages(codes) {
        const sel = $('bnLang');
        const want = project && project.settings ? (project.settings.language || '') : sel.value;
        sel.innerHTML = '';
        const same = document.createElement('option');
        same.value = '';
        same.textContent = 'Same as my notes';
        sel.appendChild(same);
        codes.map((c) => [c, languageName(c)]).sort((a, b) => a[1].localeCompare(b[1])).forEach(([c, name]) => {
            const o = document.createElement('option');
            o.value = c;
            o.textContent = name;
            sel.appendChild(o);
        });
        sel.value = codes.includes(want) ? want : '';
    }

    B.NarrateLanguageName = languageName;

    function notesAudioState() {
        const s = project && project.settings ? project.settings : {};
        if (pendingAudio) {
            $('bnNotesAudioState').textContent = pendingAudio.aligned
                ? 'Recorded over the video (sent when you press Write).'
                : 'Recorded (stopped part-way; sent when you press Write).';
        } else if (s.notes_audio) {
            $('bnNotesAudioState').textContent = 'Your recording is on the server.';
        } else {
            $('bnNotesAudioState').textContent = '';
        }
        $('bnNotesAudioClear').classList.toggle('hidden', !(pendingAudio || s.notes_audio));
    }

    async function load(id) {
        const App = B.Narrate;
        project = await B.NarrateApi.call('project', { id });
        const s = project.settings || {};
        $('bnSetupTitle').textContent = project.title || project.video.name;
        $('bnDesc').value = s.description || '';
        $('bnNotes').value = s.notes_text || '';
        $('bnNames').value = (s.names || []).join(', ');
        const v = document.querySelector(`input[name="bnVoice"][value="${s.voice === 'own' ? 'own' : 'house'}"]`);
        if (v) v.checked = true;
        $('bnToEditorBtn').classList.toggle('hidden', !project.lines.length);
        notesAudioState();
        voiceNote();
        const video = $('bnSetupVideo');
        if (!App.videoUrls.has(id)) $('bnSetupVideoNote').textContent = 'Getting the video from the server...';
        App.videoUrl(id, (f) => { $('bnSetupVideoNote').textContent = `Getting the video from the server... ${Math.round(f * 100)}%`; })
            .then((url) => { if (project && project.id === id) { video.src = url; $('bnSetupVideoNote').textContent = ''; } })
            .catch((err) => { $('bnSetupVideoNote').textContent = 'The video could not be loaded: ' + err.message; });
        if (['queued', 'analysing', 'writing'].includes(project.status)) watch();
        else showStatus(project);
    }

    function showStatus(st) {
        const busy = ['queued', 'analysing', 'writing'].includes(st.status);
        $('bnProgress').classList.toggle('hidden', !busy);
        $('bnStartBtn').disabled = busy;
        $('bnProgressMsg').textContent = st.message || '';
        $('bnProgressPct').textContent = Math.round((st.progress || 0) * 100) + '%';
        $('bnProgressBar').style.width = Math.round((st.progress || 0) * 100) + '%';
        $('bnSetupStatus').textContent = st.status === 'failed' ? st.message : '';
        if (st.queue_position) $('bnProgressMsg').textContent = 'Waiting for another video to finish first';
    }

    function watch() {
        clearTimeout(pollTimer);
        const id = project.id;
        const tick = async () => {
            if (!project || project.id !== id) return;
            try {
                const st = await B.NarrateApi.call('status', { id });
                showStatus(st);
                if (st.status === 'ready') { B.Narrate.show('editor', id); return; }
                if (st.status === 'failed') return;
            } catch (err) {
                B.Narrate.error(err);
            }
            pollTimer = setTimeout(tick, 3000);
        };
        tick();
    }

    async function recordOver() {
        const App = B.Narrate;
        const video = $('bnSetupVideo');
        if (recording) { stopRecording(false); return; }
        if (!video.src) { App.error(new Error('Wait for the video to load first.')); return; }
        try {
            recording = await B.NarrateRecorder.start();
        } catch (err) {
            App.error(err);
            return;
        }
        recording.aligned = true;
        video.muted = true;
        video.currentTime = 0;
        const broke = () => { if (recording) recording.aligned = false; };
        recording.onSeek = broke;
        video.addEventListener('seeking', broke);
        video.addEventListener('pause', onPause);
        video.addEventListener('ended', onEnded);
        recording.cleanup = () => {
            video.removeEventListener('seeking', broke);
            video.removeEventListener('pause', onPause);
            video.removeEventListener('ended', onEnded);
            video.muted = false;
        };
        await video.play().catch(() => {});
        $('bnRecordOverBtn').textContent = 'Stop recording';
        $('bnRecordOverBtn').classList.add('bn-recording');
        $('bnNotesAudioState').textContent = 'Recording - talk about what you see as the video plays.';
    }

    function onPause() { const v = $('bnSetupVideo'); if (recording && !v.ended) stopRecording(false); }
    function onEnded() { if (recording) stopRecording(true); }

    async function stopRecording(reachedEnd) {
        const r = recording;
        recording = null;
        r.cleanup();
        $('bnSetupVideo').pause();
        $('bnRecordOverBtn').textContent = 'Record yourself talking over the video';
        $('bnRecordOverBtn').classList.remove('bn-recording');
        const blob = await r.stop();
        if (r.seconds() < 3) { $('bnNotesAudioState').textContent = 'That was too short to use.'; return; }
        // Stopped before the end still lines up (it started at 0:00 and ran without seeking).
        pendingAudio = { blob, aligned: r.aligned };
        if (!reachedEnd) pendingAudio.partial = true;
        notesAudioState();
    }

    async function clearAudio() {
        pendingAudio = null;
        if (project && project.settings && project.settings.notes_audio) {
            try {
                const r = await B.NarrateApi.call('settings', { id: project.id, notes_audio: false });
                project.settings = r.settings;
            } catch (err) { B.Narrate.error(err); }
        }
        notesAudioState();
    }

    async function start() {
        const App = B.Narrate;
        App.clearError();
        if (!$('bnDesc').value.trim() && !$('bnNotes').value.trim() && !pendingAudio && !(project.settings || {}).notes_audio) {
            App.error(new Error('Please add a short description, or your notes, first.'));
            return;
        }
        if (project.lines.length && !global.confirm('Boudica will write all the lines again, and your edits to the current lines will be lost. Carry on?')) return;
        $('bnStartBtn').disabled = true;
        $('bnSetupStatus').textContent = 'Saving...';
        try {
            const body = {
                id: project.id,
                description: $('bnDesc').value,
                notes_text: $('bnNotes').value,
                names: $('bnNames').value,
                voice: voiceChoice(),
                language: $('bnLang').value,
            };
            if (pendingAudio) {
                body.notes_audio = await B.NarrateApi.base64Of(pendingAudio.blob);
                body.notes_aligned = !!pendingAudio.aligned;
            }
            const r = await B.NarrateApi.call('settings', body);
            project.settings = r.settings;
            pendingAudio = null;
            notesAudioState();
            await B.NarrateApi.call('build', { id: project.id });
            $('bnSetupStatus').textContent = '';
            watch();
        } catch (err) {
            App.error(err);
            $('bnStartBtn').disabled = false;
            $('bnSetupStatus').textContent = '';
        }
    }

    views.setup = {
        init() {
            $('bnRecordOverBtn').addEventListener('click', recordOver);
            $('bnNotesAudioClear').addEventListener('click', clearAudio);
            $('bnStartBtn').addEventListener('click', start);
            $('bnRecordVoiceBtn').addEventListener('click', () => views.voice.open(voiceNote));
            $('bnToEditorBtn').addEventListener('click', () => project && B.Narrate.show('editor', project.id));
        },
        enter(id) {
            pendingAudio = null;
            $('bnStartBtn').disabled = false;
            load(id).catch((err) => B.Narrate.error(err));
        },
        leave() {
            clearTimeout(pollTimer);
            if (recording) stopRecording(false);
            $('bnSetupVideo').pause();
            project = null;
        },
    };
})(window);
