/**
 * views/projects.js (2026-12-02): the list of voice-overs and a new upload.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.NarrateViews || (B.NarrateViews = {});
    const $ = (id) => document.getElementById(id);
    const STATUS = {
        uploading: 'Upload not finished', uploaded: 'Ready to set up', queued: 'Waiting to start',
        analysing: 'Boudica is looking at the video', writing: 'Boudica is writing', ready: 'Ready to check',
        exporting: 'Making the video', failed: 'Stopped - open it to see why',
    };

    async function refresh() {
        const App = B.Narrate;
        let data;
        try {
            data = await B.NarrateApi.call('projects', {});
        } catch (err) {
            App.error(err);
            return;
        }
        const list = $('bnProjectList');
        list.innerHTML = '';
        $('bnEmpty').classList.toggle('hidden', data.projects.length > 0);
        data.projects.forEach((p) => {
            const row = document.createElement('div');
            row.className = 'bn-project';
            row.innerHTML =
                '<div class="bn-project-main"><strong></strong><span class="bn-muted"></span></div>' +
                '<div class="bn-project-side"><span class="bn-status"></span>' +
                '<button class="bn-btn bn-open">Open</button><button class="bn-btn bn-danger bn-del" title="Delete this voice-over and its files">Delete</button></div>';
            row.querySelector('strong').textContent = p.title || p.video_name;
            row.querySelector('.bn-muted').textContent =
                `${p.video_name}${p.duration ? ' · ' + App.clock(p.duration) : ''} · ${p.updated}`;
            const st = row.querySelector('.bn-status');
            st.textContent = (STATUS[p.status] || p.status) + (p.export_ready ? ' · video made' : '');
            st.dataset.status = p.status;
            row.querySelector('.bn-open').addEventListener('click', () => open(p));
            row.querySelector('.bn-del').addEventListener('click', () => remove(p));
            list.appendChild(row);
        });
    }

    function open(p) {
        const App = B.Narrate;
        if (p.status === 'uploading') {
            App.error(new Error('This upload did not finish. Delete it and upload the video again.'));
            return;
        }
        App.show(p.status === 'ready' || p.status === 'exporting' ? 'editor' : 'setup', p.id);
    }

    async function remove(p) {
        const App = B.Narrate;
        if (!global.confirm(`Delete "${p.title || p.video_name}" and its files? This cannot be undone.`)) return;
        try {
            await B.NarrateApi.call('delete', { id: p.id });
            const url = App.videoUrls.get(p.id);
            if (url) { URL.revokeObjectURL(url); App.videoUrls.delete(p.id); }
            refresh();
        } catch (err) {
            App.error(err);
        }
    }

    async function startUpload(file) {
        const App = B.Narrate;
        App.clearError();
        $('bnUpload').classList.remove('hidden');
        $('bnUploadName').textContent = file.name;
        $('bnNewBtn').disabled = true;
        const set = (f) => {
            $('bnUploadBar').style.width = Math.round(f * 100) + '%';
            $('bnUploadPct').textContent = Math.round(f * 100) + '%';
        };
        set(0);
        try {
            const title = file.name.replace(/\.[^.]+$/, '');
            const { id } = await B.NarrateApi.upload(file, title, set);
            App.videoUrls.set(id, URL.createObjectURL(file));   // the local file plays at once
            App.show('setup', id);
        } catch (err) {
            App.error(err);
            refresh();
        } finally {
            $('bnUpload').classList.add('hidden');
            $('bnNewBtn').disabled = false;
            $('bnFileInput').value = '';
        }
    }

    views.projects = {
        init() {
            $('bnNewBtn').addEventListener('click', () => $('bnFileInput').click());
            $('bnFileInput').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) startUpload(f); });
            $('bnVoiceBtn').addEventListener('click', () => views.voice.open());
        },
        enter() { refresh(); },
    };
})(window);
