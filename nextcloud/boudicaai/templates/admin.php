<?php
script('boudicaai', 'admin-settings');
style('boudicaai', 'admin-settings');
?>

<div id="boudicaai-admin-settings" class="section">
    <h2><?php p($l->t('Boudica AI Settings')); ?></h2>

    <p>
        <label for="boudica-api-key"><?php p($l->t('API Key')); ?></label><br>
        <input type="password" id="boudica-api-key" name="api_key"
               value="<?php p($_['api_key']); ?>"
               style="width: 400px;" />
    </p>

    <p>
        <label for="boudica-api-endpoint"><?php p($l->t('API Endpoint')); ?></label><br>
        <input type="text" id="boudica-api-endpoint" name="api_endpoint"
               value="<?php p($_['api_endpoint']); ?>"
               style="width: 400px;" />
    </p>

    <p>
        <label for="boudica-user-id"><?php p($l->t('User ID')); ?></label><br>
        <input type="text" id="boudica-user-id" name="user_id"
               value="<?php p($_['user_id']); ?>"
               style="width: 400px;" />
    </p>

    <button id="boudica-save">Save</button>
    <span id="boudica-save-msg"></span>

    <h3>Meeting briefs</h3>
    <form method="post" action="<?php p(\OCP\Server::get(\OCP\IURLGenerator::class)->linkToRoute('boudicaai.brief.saveAdmin')); ?>">
        <input type="hidden" name="requesttoken" value="<?php p($_['requesttoken']); ?>">
        <p>
            <input type="checkbox" class="checkbox" id="boudica-brief-enabled" name="enabled" value="yes"
                   <?php if ($_['brief_enabled']) { p('checked'); } ?> />
            <label for="boudica-brief-enabled">Email each attendee a short brief before their meetings (last call summary, open action items, files shared in the meeting's Talk room). People can turn it off for themselves.</label>
        </p>
        <p>
            <label for="boudica-brief-lead">Minutes before the meeting</label><br>
            <input type="number" id="boudica-brief-lead" name="lead" min="5" max="120"
                   value="<?php p((string)$_['brief_lead']); ?>" style="width: 100px;" />
        </p>
        <button type="submit">Save meeting briefs</button>
    </form>
</div>
