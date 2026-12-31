/**
 * homeworkApi.js (2026-12-30)
 *
 * Talks to the Boudica server's /api/boudica/homework/* straight from the
 * browser (src/homework_cgi.hpp lists the calls). The key goes in the
 * Authorization header; the server decides who the pupil is from it.
 * Classic script; needs homeworkAuth.js first.
 */
(function (global) {
    'use strict';

    const B = global.BoudicaCode || (global.BoudicaCode = {});
    const base = () => localStorage.getItem('boudica_api_url') || global.BOUDICA_API_BASE || 'https://boudi.ca/api/boudica';

    async function call(name, body) {
        const session = await B.HomeworkAuth.ensureSession();
        const headers = { 'Content-Type': 'application/json' };
        if (session && session.token) headers.Authorization = 'Bearer ' + session.token;
        let res;
        try {
            res = await fetch(base() + '/homework/' + name, { method: 'POST', credentials: 'omit', headers, body: JSON.stringify(body || {}) });
        } catch (err) {
            throw new Error('Could not reach Boudica. Check your connection and try again.');
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success !== true) throw new Error(data.error || `Boudica could not answer (${res.status}). Please try again.`);
        return data;
    }

    function base64Of(blob) {
        return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result).split(',', 2)[1] || '');
            r.onerror = () => reject(new Error('That file could not be read.'));
            r.readAsDataURL(blob);
        });
    }

    /** A phone photo made small enough to read quickly, the right way up. */
    async function smaller(file) {
        const MAX = 2000;
        const pic = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
        if (!pic) return null;
        const k = Math.min(1, MAX / Math.max(pic.width, pic.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(pic.width * k);
        canvas.height = Math.round(pic.height * k);
        const g = canvas.getContext('2d');
        g.fillStyle = '#fff';
        g.fillRect(0, 0, canvas.width, canvas.height);
        g.drawImage(pic, 0, 0, canvas.width, canvas.height);
        return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    }

    /** The text of a worksheet, notes or photo: { name, text, cut, printed_only }. */
    async function readFile(file, maxBytes) {
        let name = file.name, blob = file;
        if (/^image\//.test(file.type) || /\.(png|jpe?g)$/i.test(name)) {
            blob = await smaller(file);
            if (!blob) throw new Error('That picture could not be opened.');
            name = name.replace(/\.[^.]*$/, '') + '.jpg';
        }
        if (maxBytes && blob.size > maxBytes) throw new Error('That file is too big (12 MB at most).');
        const r = await call('read', { name, data: await base64Of(blob) });
        return { name: file.name, text: r.text, cut: r.cut, printed_only: r.printed_only };
    }

    B.HomeworkApi = { call, readFile };
})(window);
