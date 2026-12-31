<?php
style('boudicahomework', 'style');

// Inline scripts need the CSP nonce (see boudicaagent/templates/main.php).
$_cspNonceAttr = ' nonce="' . \OCP\Util::sanitizeHTML($_['cspNonce']) . '"';
$_j = JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT;

print_unescaped('<script' . $_cspNonceAttr . '>window.BOUDICA_API_BASE = ' . json_encode($_['boudica_api_base'], $_j)
    . ';window.BOUDICA_HOMEWORK = ' . json_encode(['school' => $_['school'], 'year' => $_['year']], $_j) . ';</script>');

// Same localStorage pre-seed as boudicapod (shared boudica_session).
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

script('boudicahomework', 'src/core/homeworkAuth');
script('boudicahomework', 'src/core/homeworkApi');
script('boudicahomework', 'src/main');
?>

<div id="app-content">
<div id="bh-root">
    <header class="bh-head">
        <div>
            <h1>Homework</h1>
            <p class="bh-muted">Boudica shows you how. You do the work, and Boudica checks it.</p>
        </div>
        <div class="bh-row">
            <button id="bhYearBtn" class="bh-btn" type="button" hidden></button>
            <button id="bhNew" class="bh-btn" type="button">Start again</button>
        </div>
    </header>

    <form id="bhYearForm" class="bh-card" hidden>
        <h2>Which year are you in?</h2>
        <p class="bh-muted">So that Boudica explains things at the right level.</p>
        <div class="bh-row">
            <label>Where is your school?<select id="bhSchool" required></select></label>
            <label>Your year<select id="bhYear" required></select></label>
            <button class="bh-btn bh-primary" type="submit">Save</button>
        </div>
    </form>

    <div id="bhLog" class="bh-log" role="log" aria-live="polite"></div>
    <div id="bhWait" class="bh-wait" role="status" hidden></div>
    <div id="bhError" class="bh-error" role="alert" hidden></div>

    <form id="bhAsk" class="bh-ask">
        <div class="bh-modes" role="radiogroup" aria-label="What do you want to do?">
            <label class="bh-mode"><input type="radio" name="mode" value="help" checked> Help me with this</label>
            <label class="bh-mode"><input type="radio" name="mode" value="quiz"> Quiz me</label>
            <label class="bh-mode"><input type="radio" name="mode" value="check"> Check my working</label>
        </div>
        <div id="bhFile" class="bh-file" hidden>
            <details><summary id="bhFileName"></summary><pre id="bhFileText"></pre></details>
            <button id="bhFileRemove" class="bh-btn" type="button">Remove</button>
        </div>
        <textarea id="bhText" rows="3" maxlength="5000" aria-labelledby="bhTextLabel"></textarea>
        <span id="bhTextLabel" class="hidden-visually">Your question</span>
        <div class="bh-row bh-send">
            <button id="bhAttach" class="bh-btn" type="button">Add a worksheet or photo</button>
            <input id="bhPick" type="file" accept=".pdf,.docx,.odt,.pptx,.rtf,.txt,.md,.png,.jpg,.jpeg,image/png,image/jpeg" hidden>
            <button id="bhSend" class="bh-btn bh-primary" type="submit">Send</button>
        </div>
    </form>
    <details id="bhHelp" class="bh-help" hidden>
        <summary>Need to talk to someone?</summary>
        <div id="bhHelpText"></div>
    </details>
    <p class="bh-muted bh-small">Boudica is an AI and can be wrong: check with your teacher if something looks odd.
        What you write here is kept on this Boudica, and the people who look after it can read it.</p>
</div>
</div>
