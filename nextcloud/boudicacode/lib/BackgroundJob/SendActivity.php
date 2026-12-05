<?php

namespace OCA\BoudicaCode\BackgroundJob;

use OCA\BoudicaCode\Service\ActivityLog;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\TimedJob;

/**
 * Delivers queued activity-log events to Boudica (Service/ActivityLog.php).
 * Runs on every cron run (Nextcloud's cron is usually every 5 minutes), so
 * events reach Boudica within minutes; they are safe in the queue meanwhile.
 */
class SendActivity extends TimedJob {

    public function __construct(ITimeFactory $time, private ActivityLog $log) {
        parent::__construct($time);
        $this->setInterval(60);
        $this->setTimeSensitivity(self::TIME_SENSITIVE);
    }

    protected function run($argument): void {
        $this->log->flush();
    }
}
