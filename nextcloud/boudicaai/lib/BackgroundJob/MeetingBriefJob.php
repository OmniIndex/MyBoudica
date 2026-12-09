<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\BackgroundJob;

use OCA\BoudicaAi\Service\MeetingBriefService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\IJob;
use OCP\BackgroundJob\TimedJob;
use Psr\Log\LoggerInterface;

/**
 * Meeting briefs (MeetingBriefService): every 5 minutes (nextcloud-cron's
 * own loop is 300 s), emails briefs for meetings starting within the lead
 * time (default 15 minutes, + 5 for the cron step).
 */
class MeetingBriefJob extends TimedJob {

    public function __construct(
        ITimeFactory $time,
        private MeetingBriefService $briefs,
        private LoggerInterface $logger,
    ) {
        parent::__construct($time);
        $this->setInterval(5 * 60);
        $this->setTimeSensitivity(IJob::TIME_SENSITIVE);
    }

    protected function run($argument): void {
        try {
            $this->briefs->run($this->time->getTime());
        } catch (\Throwable $e) {
            $this->logger->error('Boudica meeting briefs failed: ' . $e->getMessage());
        }
    }
}
