/**
 * boudicaApi.js
 *
 * Talks to the Boudica inference server DIRECTLY from the browser —
 * ported from chat-api.js's CGI-mode ChatAPI (sendMessageCGI +
 * handleStreamingResponse + the session-isolation/stripChannelThought
 * helpers). Classic script — see eventBus.js for load-order rationale.
 * No dependency on other BoudicaCode modules, so it can load any time
 * before chatPanel.js.
 *
 * DELIBERATELY DROPPED from the original chat-api.js (all out of
 * scope for a code editor's AI agent):
 *   - Flask/SAML backend mode (sendMessageFlask/standardResponse/
 *     streamResponse) — this app only ever talks to the CGI endpoint.
 *   - File uploads, and the pdf/pptx/docx/xlsx/epub/dashboard
 *     generated-document handling — Boudica Code only ever wants back
 *     plain source code text.
 *   - Shared chats, user-to-user messaging, suggestions, chat history,
 *     user settings — none of that applies here.
 *   - The this.auth wrapper (Keycloak session/keepalive) — Boudica
 *     Code runs inside Nextcloud, a different origin from the main
 *     Boudica Torc app, so it can't read that app's session out of
 *     localStorage. See the auth note below.
 *
 * AUTH: gets its credentials from boudicaAuth.js, which auto-signs-up
 * for a Boudica API key using the current Nextcloud user's identity if
 * one isn't already sitting in localStorage — see that file's
 * docblock (ported from saml-auth.js). Falls back to the manual
 * `boudica_api_key` / `boudica_user_id` localStorage overrides
 * (settable via chatPanel.js's /boudica-key command) if auto-signup
 * isn't available or fails.
 *
 * INFRA NOTE: this means the browser now makes cross-origin requests
 * to https://boudi.ca from inside Nextcloud. This already has to work
 * for boudicaAuth.js's signup call to succeed at all, so if that's
 * working, Nextcloud's CSP already permits it — no separate connect-src
 * change should be needed beyond whatever the existing BoudicaAI
 * integration already required.
 */
(function (global) {
    'use strict';

    const BoudicaCode = global.BoudicaCode || (global.BoudicaCode = {});

    // window.BOUDICA_API_BASE is injected server-side by the app's Nextcloud
    // template (reads an admin-configurable value) - lets a sovereign/
    // on-prem deployment point this app at its own inference server instead
    // of the boudi.ca SaaS default, without a code change per deployment.
    const DEFAULT_API_BASE = global.BOUDICA_API_BASE || 'https://boudi.ca/api/boudica';

    function apiBase() {
        return localStorage.getItem('boudica_api_url') || DEFAULT_API_BASE;
    }

    /**
     * Resolves { apiKey, userId } for a request. Tries the auto-signed-up
     * session first (boudicaAuth.js); falls back to manual localStorage
     * overrides, then to the Nextcloud user id as a last resort so
     * requests are at least attributable even with no key at all.
     */
    async function resolveCredentials() {
        const session = BoudicaCode.BoudicaAuth ? await BoudicaCode.BoudicaAuth.ensureSession() : null;
        const apiKey = (session && session.token) || localStorage.getItem('boudica_api_key') || '';
        const userId =
            (session && session.email) ||
            localStorage.getItem('boudica_user_id') ||
            (global.OC && OC.getCurrentUser && OC.getCurrentUser().uid) ||
            'anonymous';
        return { apiKey, userId };
    }

    /** Ported verbatim from chat-api.js's stripChannelThought(). */
    function stripChannelThought(text) {
        let result = text.replace(/<thought[\s>][\s\S]*?<\/thought>/gi, '');
        result = result.replace(/<thinking[\s>][\s\S]*?<\/thinking>/gi, '');
        result = result.replace(/<thought[\s>][\s\S]*/i, '');
        result = result.replace(/<thinking[\s>][\s\S]*/i, '');
        result = result.replace(/<\|channel>>thought/g, '');
        result = result.replace(/<\|channel>thought/g, '');
        result = result.replace(/<\|channel>/g, '');
        result = result.replace(/<channel\|>/g, '');
        result = result.replace(/^\s+/, '');
        return result;
    }

    /**
     * fetch() rejects with a generic "TypeError: Failed to fetch" for
     * both a genuine network outage AND a CSP connect-src block — the
     * browser gives JS no way to tell those apart. Since a silent CSP
     * block (no fetch ever leaves the browser, no CORS/network error
     * either) is a very easy trap to fall into here specifically —
     * this app calls a different origin (https://boudi.ca) than the
     * Nextcloud instance it runs on — wrapEndpointFetch turns that
     * ambiguous TypeError into a message that actually points at the
     * likely cause, instead of just "Failed to fetch".
     */
    async function wrapEndpointFetch(url, init) {
        try {
            return await fetch(url, init);
        } catch (err) {
            if (err instanceof TypeError) {
                const origin = new URL(url).origin;
                throw new Error(
                    `Could not reach ${origin} (${err.message}). This is usually either the network, or ` +
                    `Nextcloud's Content-Security-Policy blocking the request — check the browser console ` +
                    `for a "connect-src" violation, and if so, add ${origin} to it (Apache: Header edit ` +
                    `Content-Security-Policy "connect-src 'self'" "connect-src 'self' ${origin}").`
                );
            }
            throw err;
        }
    }

    // Project files travel in their own request field, "code_files"
    // (2026-12-03): inline, every input check on the server read code as if
    // the person had typed it, and a C++ header with std::filesystem::path
    // was refused as an injection attempt. A prompt builder marks the part of
    // its prompt that is file contents with these two characters
    // (PromptBuilder.filesPart()); send() moves that part into code_files and
    // leaves the marker the inference server replaces it at.
    const FILES_START = '\uE000';
    const FILES_END = '\uE001';
    const CODE_FILES_MARKER = '[[BOUDICA_CODE_FILES]]';

    /** @returns {{prompt: string, files: string}} */
    function splitCodeFiles(text) {
        const start = text.indexOf(FILES_START);
        const end = start === -1 ? -1 : text.indexOf(FILES_END, start + 1);
        const strip = (t) => t.replace(/[\uE000\uE001]/g, '');
        if (start === -1 || end === -1) return { prompt: strip(text), files: '' };
        return {
            prompt: strip(text.slice(0, start)) + CODE_FILES_MARKER + strip(text.slice(end + 1)),
            files: strip(text.slice(start + 1, end)),
        };
    }

    class BoudicaApi {
        constructor() {
            // Ported from chat-api.js's _sharedIsolatedSessions: reuse the
            // same isolated session for follow-up "No Memory" calls within
            // one base session (e.g. clarify -> edit for the same file),
            // rather than starting a fresh isolated session per call.
            this._isolatedSessions = new Map(); // baseSessionId -> isolated id
        }

        /** Ported from shouldIsolateSession() (RAG-phrase branch dropped — Boudica Code never sends use_rag: true). */
        shouldIsolateSession(messageText) {
            const lower = (messageText || '').toLowerCase();
            return (
                lower.includes('no memory') ||
                lower.includes('disable memory') ||
                lower.includes('without memory') ||
                lower.includes("don't use memory") ||
                lower.includes('do not use memory') ||
                lower.includes('skip memory') ||
                lower.includes('ignore memory')
            );
        }

        /** Ported verbatim from buildIsolatedSessionId(). */
        buildIsolatedSessionId(baseId) {
            return `${baseId}_isolated_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        }

        _effectiveSessionId(baseSessionId, promptText) {
            if (!this.shouldIsolateSession(promptText)) {
                return baseSessionId;
            }
            if (!this._isolatedSessions.has(baseSessionId)) {
                this._isolatedSessions.set(baseSessionId, this.buildIsolatedSessionId(baseSessionId));
            }
            return this._isolatedSessions.get(baseSessionId);
        }

        async healthCheck() {
            try {
                const res = await fetch(`${apiBase()}/health`, { method: 'GET' });
                return res.ok;
            } catch (err) {
                return false;
            }
        }

        /**
         * Send a prompt to Boudica and resolve with the full text response.
         * promptBuilder.js's prompts all start with "No Memory\n\n" by
         * design (see its docblock) — shouldIsolateSession() above picks
         * that up automatically, so every Boudica Code request already
         * gets an isolated session with no extra wiring needed here.
         *
         * @param {string} baseSessionId - stable id for the chat/project (see chatPanel.js's _sessionKey())
         * @param {string} promptText
         * @param {object} [opts]
         * @param {number} [opts.temperature]
         * @param {number} [opts.maxTokens]
         * @param {boolean} [opts.noThinking] - the answer is a whole file: no reasoning first
         * @param {(partialText: string) => void} [opts.onToken] - if provided, streams; called with the growing text as tokens arrive
         * @param {AbortSignal} [opts.signal] - lets the caller cancel an in-flight request (e.g. a chat panel "Stop" button); aborting rejects with a DOMException named 'AbortError'
         * @returns {Promise<string>}
         */
        async send(baseSessionId, promptText, opts = {}) {
            const sessionId = this._effectiveSessionId(baseSessionId, promptText);
            const { apiKey, userId } = await resolveCredentials();
            const url = `${apiBase()}/chat`;
            const split = splitCodeFiles(String(promptText));
            const body = {
                prompt: split.prompt,
                session_id: sessionId,
                user_id: userId,
                user_email: '',
                stream: !!opts.onToken,
                api_key: apiKey,
                temperature: opts.temperature ?? 0.7,
                max_tokens: opts.maxTokens ?? 4096,
                // Boudica Code's prompts are self-contained (full file content
                // is inlined directly) — RAG would search unrelated past
                // conversations and add noise, not context, here.
                use_rag: false,
                inference_type: 'code_assistant',
            };
            if (split.files) body.code_files = split.files;
            // A whole file as the answer: no reasoning (2026-12-04). With it,
            // the model reasoned about "the fix" and answered with only the
            // fixed line. Server-side: reasoning_effort "none" (not streamed).
            if (opts.noThinking) body.reasoning_effort = 'none';
            // Project memory (2026-12-03): the person's own rules and facts
            // for this project are added by the server. `files` are the
            // project-relative paths the request is about (rules limited to
            // some files only apply to those), `query` the person's own words
            // (the prompt itself carries whole files, a poor thing to search
            // with). See projectMemory.js.
            if (opts.project && opts.project.id) {
                body.project_id = opts.project.id;
                if (opts.project.files && opts.project.files.length) body.project_files = opts.project.files.join('\n');
                if (opts.project.query) body.project_query = String(opts.project.query).slice(0, 4000);
            }

            return opts.onToken
                ? this._sendStreaming(url, body, opts.onToken, opts.signal)
                : this._sendOnce(url, body, opts.signal);
        }

        /**
         * POST a JSON action to one of Boudica's own endpoints (e.g.
         * /project_memory) with the same credentials as send(). Resolves
         * with the parsed reply; rejects with the server's error text.
         */
        /**
         * Activity log (2026-12-05): the id Boudica gives each answer
         * (prompt_audit_log), kept until the chat panel takes them for a
         * proposal, so an applied change records which requests made it
         * (the person's intent stays in Boudica's own log, not copied).
         */
        _noteAuditId(id) {
            if (id === undefined || id === null || id === '' || id === 0) return;
            if (!this._auditIds) this._auditIds = [];
            const s = String(id);
            if (!this._auditIds.includes(s)) this._auditIds.push(s);
        }

        /** The ids noted since the last call (and forgets them). */
        takeAuditIds() {
            const ids = this._auditIds || [];
            this._auditIds = [];
            return ids;
        }

        async postJson(path, payload) {
            const { apiKey, userId } = await resolveCredentials();
            const res = await wrapEndpointFetch(`${apiBase()}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...payload, api_key: apiKey, user_id: userId }),
            });
            const data = await res.json().catch(() => ({ success: false, error: `Boudica request failed (${res.status})` }));
            if (!res.ok || data.success === false) {
                throw new Error(data.error || `Boudica request failed (${res.status})`);
            }
            return data;
        }

        async _sendOnce(url, body, signal) {
            const res = await wrapEndpointFetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal,
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: `Boudica request failed (${res.status})` }));
                throw new Error(err.error || `Boudica request failed (${res.status})`);
            }
            const data = await res.json();
            if (data.error) {
                throw new Error(data.error);
            }
            this._noteAuditId(data.audit_id);
            return stripChannelThought(data.response || data.text || '');
        }

        /**
         * Ported/trimmed from handleStreamingResponse(): the CGI backend
         * streams newline-delimited JSON chunks. Only the token/response
         * chunk shapes are handled — the pdf/pptx/docx/xlsx/epub/dashboard
         * branches from the original are intentionally not ported (see
         * this file's docblock).
         */
        async _sendStreaming(url, body, onToken, signal) {
            const res = await wrapEndpointFetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal,
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: `Boudica request failed (${res.status})` }));
                throw new Error(err.error || `Boudica request failed (${res.status})`);
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let fullContent = '';

            const handleLine = (line) => {
                if (!line.trim()) return;
                let chunk;
                try {
                    chunk = JSON.parse(line);
                } catch (e) {
                    return; // partial/garbled line — ignore, matches original's behavior
                }
                if (chunk.error) {
                    throw new Error(chunk.error);
                }
                if (chunk.audit_id) this._noteAuditId(chunk.audit_id);
                if (chunk.type === 'token') {
                    fullContent += chunk.token;
                    onToken(stripChannelThought(fullContent));
                } else if (chunk.response !== undefined && chunk.response !== fullContent) {
                    fullContent = chunk.response;
                }
            };

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    handleLine(line);
                }
            }
            if (buffer.trim()) {
                handleLine(buffer);
            }

            return stripChannelThought(fullContent);
        }
    }

    // Singleton — one set of isolated-session bookkeeping for the whole app.
    BoudicaCode.BoudicaApi = new BoudicaApi();
    BoudicaCode.BoudicaApi.splitCodeFiles = splitCodeFiles;
})(window);
