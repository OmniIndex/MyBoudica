/**
 * views/voice.js (2026-12-02): record your own voice for your narrations.
 * The person reads a fixed passage (it is also the transcript the voice model
 * is given), listens back, confirms it is their own voice, and saves. The
 * server keeps a voice profile and the consent record, never the recording.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.NarrateViews || (B.NarrateViews = {});
    const $ = (id) => document.getElementById(id);

    let rec = null, blob = null, timer = null, onChange = null;

    function canSave() {
        $('bnVoiceSaveBtn').disabled = !(blob && $('bnVoiceConsent').checked);
    }

    function reset() {
        if (rec) { rec.stop(); rec = null; }
        clearInterval(timer);
        blob = null;
        $('bnVoicePreview').classList.add('hidden');
        $('bnVoicePreview').removeAttribute('src');
        $('bnVoiceConsent').checked = false;
        $('bnVoiceRecBtn').textContent = 'Start recording';
        $('bnVoiceRecBtn').classList.remove('bn-recording');
        $('bnVoiceRecState').textContent = '';
        canSave();
    }

    async function open(after) {
        onChange = after || null;
        reset();
        $('bnVoiceDialog').classList.remove('hidden');
        try {
            const v = await B.NarrateApi.call('voice/info', {});
            $('bnPassage').textContent = v.passage;
            $('bnVoiceHave').textContent = v.own ? `You saved your voice on ${v.created_at}. Recording again replaces it.` : '';
            $('bnVoiceDeleteBtn').classList.toggle('hidden', !v.own);
        } catch (err) {
            $('bnVoiceHave').textContent = err.message;
        }
    }

    function close() {
        reset();
        $('bnVoiceDialog').classList.add('hidden');
        if (onChange) onChange();
    }

    async function toggle() {
        if (rec) {
            const r = rec;
            rec = null;
            clearInterval(timer);
            const secs = r.seconds();
            blob = await r.stop();
            $('bnVoiceRecBtn').textContent = 'Record again';
            $('bnVoiceRecBtn').classList.remove('bn-recording');
            if (secs < 8) {
                blob = null;
                $('bnVoiceRecState').textContent = 'That was too short - please read the whole passage.';
            } else {
                $('bnVoiceRecState').textContent = `Recorded ${Math.round(secs)} s. Listen back before you save.`;
                const p = $('bnVoicePreview');
                p.src = URL.createObjectURL(blob);
                p.classList.remove('hidden');
            }
            canSave();
            return;
        }
        blob = null;
        canSave();
        try {
            rec = await B.NarrateRecorder.start();
        } catch (err) {
            $('bnVoiceRecState').textContent = err.message;
            return;
        }
        $('bnVoiceRecBtn').textContent = 'Stop';
        $('bnVoiceRecBtn').classList.add('bn-recording');
        timer = setInterval(() => {
            const s = rec ? rec.seconds() : 0;
            $('bnVoiceRecState').textContent = `Recording... ${Math.round(s)} s`;
            if (s >= 58) toggle();                  // the server takes up to 60 s
        }, 500);
    }

    async function save() {
        $('bnVoiceSaveBtn').disabled = true;
        $('bnVoiceRecState').textContent = 'Saving your voice (this can take a minute)...';
        try {
            await B.NarrateApi.call('voice/save', { wav: await B.NarrateApi.base64Of(blob), consent: true });
            $('bnVoiceRecState').textContent = 'Saved.';
            close();
        } catch (err) {
            $('bnVoiceRecState').textContent = err.message;
            canSave();
        }
    }

    async function remove() {
        if (!global.confirm('Delete your voice? Your narrations will use Boudica\'s voice until you record it again.')) return;
        try {
            await B.NarrateApi.call('voice/delete', {});
            close();
        } catch (err) {
            $('bnVoiceRecState').textContent = err.message;
        }
    }

    views.voice = {
        init() {
            $('bnVoiceRecBtn').addEventListener('click', toggle);
            $('bnVoiceConsent').addEventListener('change', canSave);
            $('bnVoiceSaveBtn').addEventListener('click', save);
            $('bnVoiceCancelBtn').addEventListener('click', close);
            $('bnVoiceDeleteBtn').addEventListener('click', remove);
            document.querySelector('#bnVoiceDialog .bn-modal-backdrop').addEventListener('click', close);
        },
        open,
    };
})(window);
