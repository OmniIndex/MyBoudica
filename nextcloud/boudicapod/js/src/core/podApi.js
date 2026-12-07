/**
 * podApi.js (2026-12-07)
 *
 * Talks to the Boudica server's /api/boudica/podcast/* directly from the
 * browser (src/narrate_cgi.hpp forwards to the narrate service; its header in
 * product_templates/multiuser/narrate/narrate_server.py lists every call).
 * The API key goes in the Authorization header, never the URL or body. The
 * server decides who the owner is from the key; nothing here names it.
 *
 * Files go up in 4 MB pieces (the server takes at most 8 MB per call).
 * Classic script; needs podAuth.js first.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const DEFAULT_API_BASE = global.BOUDICA_API_BASE || 'https://boudi.ca/api/boudica';
    const UP_CHUNK = 4 * 1024 * 1024;
    const DOWN_CHUNK = 6 * 1024 * 1024;

    function apiBase() {
        return localStorage.getItem('boudica_api_url') || DEFAULT_API_BASE;
    }

    async function post(name, body) {
        const session = BoudicaCode.PodAuth ? await BoudicaCode.PodAuth.ensureSession() : null;
        const headers = { 'Content-Type': 'application/json' };
        if (session && session.token) headers.Authorization = 'Bearer ' + session.token;
        const url = apiBase() + '/podcast/' + name;
        try {
            return await fetch(url, { method: 'POST', credentials: 'omit', headers, body: JSON.stringify(body || {}) });
        } catch (err) {
            const origin = new URL(url).origin;
            throw new Error(origin === global.location.origin
                ? `Could not reach the server (${err.message}). Check your connection and try again.`
                : `Could not reach ${origin} (${err.message}). Check your connection, or Nextcloud's Content-Security-Policy (connect-src).`);
        }
    }

    async function call(name, body) {
        const res = await post(name, body);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
            const err = new Error(data.error || `The server said ${res.status}`);
            err.status = res.status;
            throw err;
        }
        return data;
    }

    function base64Of(blob) {
        return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result).split(',', 2)[1] || '');
            r.onerror = () => reject(r.error || new Error('Could not read the file'));
            r.readAsDataURL(blob);
        });
    }

    /** Adds a local File to podcast `id`; onProgress(fraction). Returns the file id. */
    async function addFile(id, file, onProgress) {
        const { file_id } = await call('file_add', { id, filename: file.name, size: file.size });
        let offset = 0;
        while (offset < file.size) {
            const data = await base64Of(file.slice(offset, offset + UP_CHUNK));
            const r = await call('file_upload', { id, file_id, offset, data });
            offset = r.received;
            if (onProgress) onProgress(offset / file.size);
        }
        return file_id;
    }

    /** A server file as a Blob, in pieces: kind = line | mp3 | m4a | txt. */
    async function fetchFile(id, kind, extra) {
        const parts = [];
        let offset = 0, total = null, type = 'application/octet-stream';
        do {
            const res = await post('media', Object.assign({ id, kind, offset, length: DOWN_CHUNK }, extra || {}));
            if (!res.ok) {
                const data = await res.json().catch(() => ({}));
                throw new Error(data.error || `The server said ${res.status}`);
            }
            total = parseInt(res.headers.get('X-Total-Size') || '0', 10);
            type = (res.headers.get('Content-Type') || type).split(';')[0];
            const buf = await res.arrayBuffer();
            if (!buf.byteLength) break;
            parts.push(buf);
            offset += buf.byteLength;
        } while (offset < total);
        return new Blob(parts, { type });
    }

    /** A short sample of a voice (spoken afresh each time) as a WAV Blob. */
    async function sample(voice, lang) {
        const res = await post('voice_sample', { voice, lang });
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || `The server said ${res.status}`);
        }
        return new Blob([await res.arrayBuffer()], { type: 'audio/wav' });
    }

    BoudicaCode.PodApi = { call, addFile, fetchFile, sample, base64Of };
})(window);
