/**
 * pathPicker.js
 *
 * Nextcloud's own file picker (OC.dialogs.filepicker) as a promise, for
 * this app's dialogs: choose a folder, or a file of given types. Resolves
 * with the chosen path relative to the person's home ('' = top level), or
 * null when they cancel or the picker isn't available.
 *
 * The picker is a separate dialog system with its own stacking context: it
 * can render behind our own modal's overlay, which then swallows its
 * clicks. So the calling modal is hidden while the picker is open and shown
 * again once the picker's DOM is gone (its callback isn't reliably called
 * on cancel across Nextcloud versions).
 *
 * Classic script, no dependencies; load before newProjectDialog.js.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    function available() {
        return !!(global.OC && OC.dialogs && OC.dialogs.filepicker);
    }

    /**
     * @param {object} opts
     * @param {string} opts.title
     * @param {boolean} [opts.folder] - choose a folder (default: a file)
     * @param {string[]} [opts.mimeTypes] - file types offered when choosing a file
     * @param {HTMLElement} [opts.hide] - our modal, hidden while the picker is open
     * @returns {Promise<string|null>}
     */
    function pick({ title, folder = false, mimeTypes, hide }) {
        if (!available()) return Promise.resolve(null);
        return new Promise((resolve) => {
            let done = false;
            const finish = (value) => {
                if (done) return;
                done = true;
                if (hide) hide.style.visibility = '';
                observer.disconnect();
                clearTimeout(safety);
                resolve(value);
            };
            if (hide) hide.style.visibility = 'hidden';
            // Seen and then gone without a callback = cancelled. Checked a
            // moment later so a callback that comes right after the DOM goes
            // still wins.
            const SELECTOR = '.oc-dialog, .oc-dialog-container, .modal-mask, [role="dialog"].dialog';
            let seen = false;
            const observer = new MutationObserver(() => {
                const open = !!document.querySelector(SELECTOR);
                if (open) seen = true;
                else if (seen) setTimeout(() => { if (!document.querySelector(SELECTOR)) finish(null); }, 400);
            });
            observer.observe(document.body, { childList: true, subtree: true });
            const safety = setTimeout(() => finish(null), 10 * 60 * 1000);

            OC.dialogs.filepicker(
                title,
                (path) => finish(typeof path === 'string' ? path.replace(/^\/+/, '') : null),
                false,
                folder ? ['httpd/unix-directory'] : (mimeTypes || undefined),
                true,
                OC.dialogs.FILEPICKER_TYPE_CHOOSE
            );
        });
    }

    BoudicaCode.PathPicker = { pick, available };
})(window);
