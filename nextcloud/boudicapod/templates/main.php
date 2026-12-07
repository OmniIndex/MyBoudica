<?php
style('boudicapod', 'style');

// Inline scripts need the CSP nonce (see boudicaagent/templates/main.php).
$_cspNonceAttr = ' nonce="' . \OCP\Util::sanitizeHTML($_['cspNonce']) . '"';
$_j = JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT;

print_unescaped('<script' . $_cspNonceAttr . '>window.BOUDICA_API_BASE = ' . json_encode($_['boudica_api_base'], $_j) . ';</script>');

// Same localStorage pre-seed as boudicanarrate (shared boudica_session).
if (!empty($_['boudica_provisioned_key'])) {
    print_unescaped(
        '<script' . $_cspNonceAttr . '>(function(){try{'
        . 'var existing=null;try{existing=JSON.parse(localStorage.getItem("boudica_session")||"null");}catch(e){}'
        . 'var provisionedEmail=' . json_encode($_['boudica_provisioned_email'], $_j) . ';'
        . 'if(!existing||existing.email!==provisionedEmail){localStorage.setItem("boudica_session",'
        . json_encode(json_encode([
            'token' => $_['boudica_provisioned_key'],
            'email' => $_['boudica_provisioned_email'],
        ]), $_j)
        . ');}}catch(e){}})();</script>'
    );
}

script('boudicapod', 'src/core/podAuth');
script('boudicapod', 'src/core/podApi');
script('boudicapod', 'src/core/podRecorder');
script('boudicapod', 'src/views/list');
script('boudicapod', 'src/views/setup');
script('boudicapod', 'src/views/script');
script('boudicapod', 'src/views/voices');
script('boudicapod', 'src/main');
?>

<div id="app-content">
<div id="bp-root">

    <div id="bpError" class="bp-error hidden" role="alert"></div>

    <!-- ── All podcasts ─────────────────────────────────────────────────── -->
    <section id="bpList" class="bp-view">
        <div class="bp-head">
            <div>
                <h1>Boudica Pod</h1>
                <p class="bp-muted">A podcast-style discussion about your own documents and images, written on your own server.</p>
            </div>
            <div class="bp-head-actions">
                <button id="bpVoicesBtn" class="bp-btn" data-go="voices">Voices</button>
                <button id="bpNewBtn" class="bp-btn bp-primary">New podcast</button>
            </div>
        </div>
        <div id="bpProjectList" class="bp-list"></div>
        <p id="bpEmpty" class="bp-muted hidden">No podcasts yet. Press <strong>New podcast</strong> to start.</p>
    </section>

    <!-- ── One podcast: files and settings ─────────────────────────────── -->
    <section id="bpSetup" class="bp-view hidden">
        <div class="bp-head">
            <div>
                <button class="bp-btn bp-back" data-go="list">&larr; All podcasts</button>
                <input id="bpTitle" class="bp-title-input" type="text" maxlength="200" placeholder="Title (Boudica suggests one if you leave this empty)">
            </div>
            <div class="bp-head-actions">
                <button id="bpToScriptBtn" class="bp-btn hidden">Open the script</button>
            </div>
        </div>
        <div class="bp-setup-grid">
            <div>
                <h2>Your files</h2>
                <div id="bpDrop" class="bp-drop" tabindex="0" role="button">
                    <strong>Drop files here</strong> or <span class="bp-link">choose files</span>
                    <div class="bp-muted bp-small" id="bpDropHint"></div>
                </div>
                <input id="bpFileInput" type="file" multiple class="hidden">
                <div id="bpFiles" class="bp-files"></div>
            </div>
            <div class="bp-form">
                <h2>Your podcast</h2>
                <div class="bp-label">Length</div>
                <div id="bpLengths" class="bp-choices"></div>
                <div class="bp-label">Presenters</div>
                <div id="bpSpeakers" class="bp-choices"></div>
                <div id="bpVoicePicks" class="bp-voice-picks"></div>
                <p id="bpSpeakersNote" class="bp-muted bp-small"></p>
                <div class="bp-label">Style</div>
                <div id="bpStyles" class="bp-choices bp-choices-col"></div>
                <label class="bp-label" for="bpLang">Language</label>
                <select id="bpLang"></select>
                <p class="bp-muted bp-small">Your files can be in any language: Boudica writes the discussion in this one.</p>
                <div class="bp-actions">
                    <button id="bpStartBtn" class="bp-btn bp-primary">Write the script</button>
                    <span id="bpStartNote" class="bp-muted"></span>
                </div>
                <div id="bpProgress" class="bp-card hidden">
                    <div class="bp-row"><strong id="bpProgressMsg"></strong><span id="bpProgressPct" class="bp-muted"></span></div>
                    <div class="bp-bar"><div id="bpProgressBar" class="bp-bar-fill"></div></div>
                    <p class="bp-muted bp-small">This takes a while (a short podcast about 10-15 minutes): Boudica reads every file and checks every line against them. You can leave this page; it carries on.</p>
                </div>
            </div>
        </div>
    </section>

    <!-- ── The script ───────────────────────────────────────────────────── -->
    <section id="bpScript" class="bp-view hidden">
        <div class="bp-head">
            <div>
                <button class="bp-btn bp-back" data-go="list">&larr; All podcasts</button>
                <h1 id="bpScriptTitle"></h1>
                <div id="bpScriptMeta" class="bp-muted"></div>
            </div>
            <div class="bp-head-actions">
                <button id="bpToSetupBtn" class="bp-btn">Files and settings</button>
                <button id="bpCopyBtn" class="bp-btn">Copy the script</button>
                <button id="bpDownloadBtn" class="bp-btn bp-primary">Download (.txt)</button>
            </div>
        </div>
        <div class="bp-script-grid">
            <div id="bpScriptBody" class="bp-script"></div>
            <aside class="bp-side">
                <div class="bp-card">
                    <h2>Checked against your files</h2>
                    <p id="bpCheckSummary" class="bp-muted"></p>
                    <div id="bpChanges"></div>
                </div>
                <div class="bp-card" id="bpAudioCard">
                    <h2>Audio</h2>
                    <div id="bpAudioPicks" class="bp-voice-picks"></div>
                    <div class="bp-actions hidden" id="bpVoicesSaveRow">
                        <button id="bpVoicesSaveBtn" class="bp-btn">Use these voices</button>
                        <span id="bpVoicesSaveNote" class="bp-muted bp-small"></span>
                    </div>
                    <p id="bpAudioSummary" class="bp-muted"></p>
                    <div class="bp-actions">
                        <button id="bpMakeBtn" class="bp-btn bp-primary">Make the podcast</button>
                        <span id="bpMakeNote" class="bp-muted bp-small"></span>
                    </div>
                    <div id="bpAudioProgress" class="hidden">
                        <div class="bp-row"><strong id="bpAudioMsg"></strong><span id="bpAudioPct" class="bp-muted"></span></div>
                        <div class="bp-bar"><div id="bpAudioBar" class="bp-bar-fill"></div></div>
                    </div>
                    <div id="bpAudioDone" class="hidden">
                        <p id="bpAudioMade" class="bp-muted bp-small"></p>
                        <div class="bp-actions">
                            <button id="bpListenBtn" class="bp-btn">Listen</button>
                            <button class="bp-btn" data-dl="mp3">MP3</button>
                            <button class="bp-btn" data-dl="m4a">M4A</button>
                            <button class="bp-btn" data-dl="txt">Transcript</button>
                        </div>
                        <audio id="bpPlayer" class="bp-player hidden" controls></audio>
                    </div>
                    <p class="bp-muted bp-small">The voices are AI-generated. Every podcast starts with a short spoken notice saying so, and its files are tagged as AI-generated.</p>
                </div>
                <p class="bp-muted bp-small">The script is AI-generated; read it before you use it. Lines you edit are marked "edited by you" and are not checked against your files.</p>
            </aside>
        </div>
    </section>

    <!-- ── Voices ───────────────────────────────────────────────────────── -->
    <section id="bpVoices" class="bp-view hidden">
        <div class="bp-head">
            <div>
                <button class="bp-btn bp-back" data-go="list">&larr; All podcasts</button>
                <h1>Voices</h1>
                <p class="bp-muted">The voices your podcasts can use. A voice is only ever made from a recording made here, reading the passage below.</p>
            </div>
        </div>
        <div class="bp-setup-grid">
            <div>
                <div class="bp-card">
                    <h2>My voice</h2>
                    <div id="bpMine"></div>
                </div>
                <div class="bp-card">
                    <h2>Where my voice was used</h2>
                    <div id="bpUses"></div>
                </div>
            </div>
            <div>
                <div class="bp-card">
                    <h2>Shared with me</h2>
                    <div id="bpShared"></div>
                </div>
                <div class="bp-card">
                    <div class="bp-row"><h2>House voices</h2><button id="bpHouseAddBtn" class="bp-btn hidden">Add a house voice</button></div>
                    <div id="bpHouse"></div>
                </div>
            </div>
        </div>

        <!-- Record, or change the name and sharing of, a voice -->
        <div id="bpVoiceForm" class="bp-modal hidden" role="dialog" aria-modal="true" aria-labelledby="bpVfTitle">
            <div class="bp-modal-backdrop"></div>
            <div class="bp-modal-box">
                <h2 id="bpVfTitle"></h2>
                <div id="bpVfRecord">
                    <p class="bp-muted">Read this passage aloud in a quiet place, at your normal pace. Boudica checks that the passage was read.</p>
                    <blockquote id="bpVfPassage" class="bp-passage"></blockquote>
                    <div class="bp-actions">
                        <button id="bpVfRecBtn" class="bp-btn bp-primary">Record</button>
                        <span id="bpVfRecState" class="bp-muted"></span>
                    </div>
                    <audio id="bpVfPreview" class="bp-player hidden" controls></audio>
                </div>
                <label class="bp-label" for="bpVfName" id="bpVfNameLabel">Name of the voice</label>
                <input id="bpVfName" type="text" maxlength="40" placeholder="For example your first name">
                <div id="bpVfShareBox">
                    <div class="bp-label">Who may use it</div>
                    <div id="bpVfShare" class="bp-choices bp-choices-col"></div>
                    <textarea id="bpVfPeople" rows="2" class="hidden" placeholder="Email addresses, separated by commas"></textarea>
                </div>
                <div class="bp-label">When it is used</div>
                <div id="bpVfNamed" class="bp-choices bp-choices-col"></div>
                <label class="bp-consent"><input type="checkbox" id="bpVfConsent"> <span id="bpVfConsentText"></span></label>
                <div class="bp-actions">
                    <button id="bpVfSaveBtn" class="bp-btn bp-primary">Save</button>
                    <button id="bpVfCancelBtn" class="bp-btn">Cancel</button>
                    <span id="bpVfNote" class="bp-muted"></span>
                </div>
            </div>
        </div>
    </section>

</div>
</div>
