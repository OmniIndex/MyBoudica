<?php
style('boudicanarrate', 'style');

// Inline scripts need the CSP nonce (see boudicaagent/templates/main.php).
$_cspNonceAttr = ' nonce="' . \OCP\Util::sanitizeHTML($_['cspNonce']) . '"';
$_j = JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT;

print_unescaped('<script' . $_cspNonceAttr . '>window.BOUDICA_API_BASE = ' . json_encode($_['boudica_api_base'], $_j) . ';</script>');

// Same localStorage pre-seed as boudicaagent (shared boudica_session).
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

script('boudicanarrate', 'src/core/narrateAuth');
script('boudicanarrate', 'src/core/narrateApi');
script('boudicanarrate', 'src/core/recorder');
script('boudicanarrate', 'src/views/projects');
script('boudicanarrate', 'src/views/setup');
script('boudicanarrate', 'src/views/voice');
script('boudicanarrate', 'src/views/editor');
script('boudicanarrate', 'src/main');
?>

<div id="app-content">
<div id="bn-root">

    <div id="bnError" class="bn-error hidden" role="alert"></div>

    <!-- ── Projects ─────────────────────────────────────────────────────── -->
    <section id="bnProjects" class="bn-view">
        <div class="bn-head">
            <div>
                <h1>Narrate</h1>
                <p class="bn-sub">A voice-over for a screen recording, written and spoken on your own server.</p>
            </div>
            <div class="bn-head-actions">
                <button id="bnVoiceBtn" class="bn-btn">My voice</button>
                <button id="bnNewBtn" class="bn-btn bn-primary">New voice-over</button>
                <input id="bnFileInput" type="file" accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mp4,.mov,.m4v,.webm,.mkv" class="hidden">
            </div>
        </div>
        <div id="bnUpload" class="bn-card hidden">
            <div class="bn-row"><strong id="bnUploadName"></strong><span id="bnUploadPct" class="bn-muted"></span></div>
            <div class="bn-bar"><div id="bnUploadBar" class="bn-bar-fill"></div></div>
        </div>
        <div id="bnProjectList" class="bn-list"></div>
        <p id="bnEmpty" class="bn-muted hidden">No voice-overs yet. Press <strong>New voice-over</strong> and choose a video.</p>
    </section>

    <!-- ── Setup: what Boudica needs before it writes ───────────────────── -->
    <section id="bnSetup" class="bn-view hidden">
        <div class="bn-head">
            <div>
                <button class="bn-back bn-btn" data-go="projects" aria-label="Back">&larr; All voice-overs</button>
                <h1 id="bnSetupTitle"></h1>
            </div>
            <div class="bn-head-actions">
                <button id="bnToEditorBtn" class="bn-btn hidden">Open the editor</button>
            </div>
        </div>
        <div class="bn-setup-grid">
            <div class="bn-setup-video"><video id="bnSetupVideo" controls playsinline></video>
                <p id="bnSetupVideoNote" class="bn-muted"></p></div>
            <div class="bn-setup-form">
                <label class="bn-label" for="bnDesc">Short description <span class="bn-muted">(what the video shows, in a sentence or two)</span></label>
                <textarea id="bnDesc" rows="3" maxlength="1000" placeholder="e.g. How to turn a whiteboard sketch into a working agent flow in Boudica, without code."></textarea>

                <div class="bn-label">Your notes <span class="bn-muted">(what you want to say; the facts come from here)</span></div>
                <div class="bn-notes-choice">
                    <button id="bnRecordOverBtn" class="bn-btn" title="The video plays from the start (muted) while you talk; your words are matched to what is on screen">Record yourself talking over the video</button>
                    <span id="bnNotesAudioState" class="bn-muted"></span>
                    <button id="bnNotesAudioClear" class="bn-link hidden">remove recording</button>
                </div>
                <textarea id="bnNotes" rows="6" maxlength="20000" placeholder="Or type your notes here, in the order things happen in the video."></textarea>

                <label class="bn-label" for="bnNames">Names to keep <span class="bn-muted">(apps, products and buttons, spelt as they should be: Boudica, HubSpot, Talk)</span></label>
                <input id="bnNames" type="text" maxlength="600" placeholder="Boudica, HubSpot, Talk">

                <div class="bn-label">Voice</div>
                <div class="bn-voice-choice">
                    <label><input type="radio" name="bnVoice" value="house" checked> Boudica's voice</label>
                    <label><input type="radio" name="bnVoice" value="own"> My own voice</label>
                    <button id="bnRecordVoiceBtn" class="bn-link">record my voice</button>
                </div>
                <p id="bnVoiceNote" class="bn-muted"></p>

                <label class="bn-label" for="bnLang">Narration language</label>
                <select id="bnLang"><option value="">Same as my notes</option></select>
                <p class="bn-muted bn-small">Your notes can be in any language: Boudica translates them when the narration language is different.</p>

                <div class="bn-actions">
                    <button id="bnStartBtn" class="bn-btn bn-primary">Write the voice-over</button>
                    <span id="bnSetupStatus" class="bn-muted"></span>
                </div>
                <div id="bnProgress" class="bn-card hidden">
                    <div class="bn-row"><strong id="bnProgressMsg"></strong><span id="bnProgressPct" class="bn-muted"></span></div>
                    <div class="bn-bar"><div id="bnProgressBar" class="bn-bar-fill"></div></div>
                    <p class="bn-muted">You can leave this page; Boudica carries on and the editor opens when it is done.</p>
                </div>
            </div>
        </div>
    </section>

    <!-- ── Editor: every line, its start time and its words ─────────────── -->
    <section id="bnEditor" class="bn-view hidden">
        <div class="bn-head">
            <div>
                <button class="bn-back bn-btn" data-go="projects" aria-label="Back">&larr; All voice-overs</button>
                <h1 id="bnEditorTitle"></h1>
                <span id="bnEditorLang" class="bn-muted"></span>
            </div>
            <div class="bn-head-actions">
                <button id="bnToSetupBtn" class="bn-btn">Notes and voice</button>
                <button id="bnExportBtn" class="bn-btn bn-primary">Make the video</button>
            </div>
        </div>
        <div id="bnExportCard" class="bn-card hidden">
            <div class="bn-row"><strong id="bnExportMsg"></strong><span id="bnExportPct" class="bn-muted"></span></div>
            <div class="bn-bar"><div id="bnExportBar" class="bn-bar-fill"></div></div>
            <div id="bnExportLinks" class="bn-row hidden">
                <a id="bnDownloadMp4" class="bn-btn bn-primary" download>Download the video</a>
                <a id="bnDownloadSrt" class="bn-btn" download>Download subtitles (.srt)</a>
            </div>
        </div>
        <div class="bn-editor-grid">
            <div class="bn-player">
                <video id="bnVideo" playsinline></video>
                <div class="bn-transport">
                    <button id="bnPlayBtn" class="bn-btn bn-primary">Play with narration</button>
                    <span id="bnClock" class="bn-clock">0:00.0 / 0:00.0</span>
                    <label id="bnOrigWrap" class="bn-muted bn-orig" title="The video's own sound under the narration - in the preview and in the finished video"><input id="bnOrigVol" type="range" min="0" max="1" step="0.05" value="0.35"> video's own sound <span id="bnOrigPct"></span></label>
                </div>
                <div id="bnTimeline" class="bn-timeline" title="Click to jump; drag a line to move it">
                    <div id="bnTimelineParts" class="bn-tl-parts"></div>
                    <div id="bnTimelineLines" class="bn-tl-lines"></div>
                    <div id="bnPlayhead" class="bn-playhead"></div>
                </div>
                <div class="bn-legend bn-muted">
                    <span><i class="bn-sw bn-ok"></i> fits</span>
                    <span><i class="bn-sw bn-warn"></i> not spoken yet</span>
                    <span><i class="bn-sw bn-bad"></i> overlaps the next line</span>
                </div>
            </div>
            <div class="bn-lines">
                <div class="bn-lines-head">
                    <h2>Lines</h2>
                    <button id="bnAddLineBtn" class="bn-btn">Add a line here</button>
                </div>
                <div id="bnLineList"></div>
                <p class="bn-muted bn-small">Narration is marked as AI-generated speech in the finished video.</p>
            </div>
        </div>
    </section>

    <!-- ── Record my voice ──────────────────────────────────────────────── -->
    <div id="bnVoiceDialog" class="bn-modal hidden" role="dialog" aria-modal="true" aria-labelledby="bnVoiceDialogTitle">
        <div class="bn-modal-backdrop"></div>
        <div class="bn-modal-body">
            <h2 id="bnVoiceDialogTitle">Your own voice</h2>
            <p id="bnVoiceHave" class="bn-muted"></p>
            <p>Read this out loud in your normal voice, in a quiet room (about 20 seconds):</p>
            <blockquote id="bnPassage" class="bn-passage"></blockquote>
            <div class="bn-row">
                <button id="bnVoiceRecBtn" class="bn-btn bn-primary">Start recording</button>
                <span id="bnVoiceRecState" class="bn-muted"></span>
            </div>
            <audio id="bnVoicePreview" controls class="hidden"></audio>
            <label class="bn-consent"><input id="bnVoiceConsent" type="checkbox">
                This is my own voice, and Boudica may use it to speak my narrations. Only I can use it, and I can delete it at any time.</label>
            <p class="bn-muted bn-small">Boudica keeps a voice profile made from the recording, not the recording itself.</p>
            <div class="bn-modal-actions">
                <button id="bnVoiceDeleteBtn" class="bn-btn bn-danger hidden">Delete my voice</button>
                <span class="bn-spacer"></span>
                <button id="bnVoiceCancelBtn" class="bn-btn">Close</button>
                <button id="bnVoiceSaveBtn" class="bn-btn bn-primary" disabled>Save my voice</button>
            </div>
        </div>
    </div>

</div>
</div>
