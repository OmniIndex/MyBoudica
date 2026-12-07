/**
 * views/list.js (2026-12-07): all podcasts; New podcast.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const views = B.PodViews || (B.PodViews = {});
    const $ = (id) => document.getElementById(id);

    async function refresh() {
        const App = B.Pod;
        let data;
        try {
            data = await B.PodApi.call('list', {});
        } catch (err) {
            App.error(err);
            return;
        }
        const list = $('bpProjectList');
        list.innerHTML = '';
        $('bpEmpty').classList.toggle('hidden', data.projects.length > 0);
        data.projects.forEach((p) => {
            const row = document.createElement('div');
            row.className = 'bp-project';
            row.innerHTML =
                '<div class="bp-project-main"><strong></strong><span class="bp-muted"></span></div>' +
                '<div class="bp-project-side"><span class="bp-status"></span>' +
                '<button class="bp-btn bp-open">Open</button>' +
                '<button class="bp-btn bp-danger bp-del" title="Delete this podcast and its files">Delete</button></div>';
            row.querySelector('strong').textContent = p.title || 'Untitled podcast';
            row.querySelector('.bp-muted').textContent =
                `${p.files} file${p.files === 1 ? '' : 's'}${p.minutes ? ' · about ' + p.minutes + ' min' : ''} · ${p.updated}`;
            const st = row.querySelector('.bp-status');
            st.textContent = p.status === 'ready' && p.has_audio ? 'Podcast ready' : (App.STATUS[p.status] || p.status);
            st.dataset.status = p.status;
            row.querySelector('.bp-open').addEventListener('click', () => App.show(p.has_script && !['queued', 'working'].includes(p.status) ? 'script' : 'setup', p.id));
            row.querySelector('.bp-del').addEventListener('click', () => remove(p));
            list.appendChild(row);
        });
    }

    async function remove(p) {
        const App = B.Pod;
        if (!global.confirm(`Delete "${p.title || 'Untitled podcast'}" and its files? This cannot be undone.`)) return;
        try {
            await B.PodApi.call('delete', { id: p.id });
            refresh();
        } catch (err) {
            App.error(err);
        }
    }

    async function create() {
        const App = B.Pod;
        $('bpNewBtn').disabled = true;
        try {
            const { id } = await B.PodApi.call('create', {});
            App.show('setup', id);
        } catch (err) {
            App.error(err);
        } finally {
            $('bpNewBtn').disabled = false;
        }
    }

    views.list = {
        init() { $('bpNewBtn').addEventListener('click', create); },
        enter() { refresh(); },
    };
})(window);
