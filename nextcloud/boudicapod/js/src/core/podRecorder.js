/**
 * podRecorder.js (2026-12-07, copied from boudicanarrate recorder.js): the
 * microphone, for recording a voice (the set passage). The server turns whatever the
 * browser records (WebM/Opus, MP4/AAC, ...) into WAV with ffmpeg.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    async function start() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !global.MediaRecorder) {
            throw new Error('This browser cannot record sound here.');
        }
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            });
        } catch (err) {
            throw new Error('The microphone is not available (' + (err.message || err.name) + '). Allow it for this site and try again.');
        }
        const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
        const mimeType = types.find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
        const rec = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 48000 } : undefined);
        const chunks = [];
        const began = performance.now();
        rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
        const done = new Promise((resolve) => {
            rec.onstop = () => {
                stream.getTracks().forEach((t) => t.stop());
                resolve(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }));
            };
        });
        rec.start(1000);
        return {
            seconds: () => (performance.now() - began) / 1000,
            /** Stops and returns the recording as a Blob. */
            stop: () => { if (rec.state !== 'inactive') rec.stop(); return done; },
        };
    }

    BoudicaCode.PodRecorder = { start };
})(window);
