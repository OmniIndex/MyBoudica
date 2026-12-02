/**
 * narrateApi.js (2026-12-02)
 *
 * Talks to the Boudica server's /api/boudica/narrate/* directly from the
 * browser (src/narrate_cgi.hpp forwards to the narrate service; its header in
 * product_templates/multiuser/narrate/narrate_server.py lists every call).
 * The API key goes in the Authorization header, never the URL or body. The
 * server decides who the owner is from the key; nothing here names it.
 *
 * Files move in pieces (the server takes and gives at most 8 MB per call):
 * upload() reads a local File in 4 MB slices, fetchFile() gets a server file
 * back as a Blob using the X-Total-Size header.
 *
 * Classic script; needs narrateAuth.js first.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});
    const DEFAULT_API_BASE = global.BOUDICA_API_BASE || 'https://boudi.ca/api/boudica';
    const UP_CHUNK = 4 * 1024 * 1024;
    const DOWN_CHUNK = 8 * 1024 * 1024;

    function apiBase() {
        return localStorage.getItem('boudica_api_url') || DEFAULT_API_BASE;
    }

    async function headers() {
        const session = BoudicaCode.NarrateAuth ? await BoudicaCode.NarrateAuth.ensureSession() : null;
        const h = { 'Content-Type': 'application/json' };
        if (session && session.token) h.Authorization = 'Bearer ' + session.token;
        return h;
    }

    async function post(call, body) {
        const url = apiBase() + '/narrate/' + call;
        let res;
        try {
            res = await fetch(url, { method: 'POST', credentials: 'omit', headers: await headers(), body: JSON.stringify(body || {}) });
        } catch (err) {
            const origin = new URL(url).origin;
            throw new Error(origin === global.location.origin
                ? `Could not reach the server (${err.message}). Check your connection and try again.`
                : `Could not reach ${origin} (${err.message}). Check your connection, or Nextcloud's Content-Security-Policy (connect-src).`);
        }
        return res;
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

    /** New project from a local video File; onProgress(fraction). Returns the project id. */
    async function upload(file, title, onProgress) {
        const { id } = await call('create', { filename: file.name, size: file.size, title });
        let offset = 0;
        while (offset < file.size) {
            const data = await base64Of(file.slice(offset, offset + UP_CHUNK));
            const r = await call('upload', { id, offset, data });
            offset = r.received;
            if (onProgress) onProgress(offset / file.size);
        }
        const info = await call('upload_done', { id });
        return { id, info };
    }

    /** A server file as a Blob: kind = video | line | export | srt. */
    async function fetchFile(id, kind, extra, onProgress) {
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
            if (onProgress && total) onProgress(offset / total);
        } while (offset < total);
        return new Blob(parts, { type });
    }

    BoudicaCode.NarrateApi = { call, upload, fetchFile, base64Of };
})(window);
