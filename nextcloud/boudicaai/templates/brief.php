<?php
/** @var array $_ */
?>
<div id="app-content" style="padding: 40px; max-width: 640px;">
    <h2>Meeting briefs</h2>
    <p>About <?php p((string)$_['lead']); ?> minutes before a meeting, Boudica emails you what was said the last time you met
       these people, the action items still open, and files shared lately in the meeting's Talk room.</p>
    <?php if (!$_['site_on']): ?>
        <p><strong>Your administrator has turned meeting briefs off for this site.</strong></p>
    <?php endif; ?>
    <p>For you they are <strong><?php p($_['off'] ? 'off' : 'on'); ?></strong>.</p>
    <form method="post" action="<?php p(\OCP\Server::get(\OCP\IURLGenerator::class)->linkToRoute('boudicaai.brief.save')); ?>">
        <input type="hidden" name="requesttoken" value="<?php p($_['requesttoken']); ?>">
        <input type="hidden" name="off" value="<?php p($_['off'] ? 'no' : 'yes'); ?>">
        <button type="submit" class="primary"><?php p($_['off'] ? 'Turn meeting briefs on' : 'Turn meeting briefs off'); ?></button>
    </form>
</div>
