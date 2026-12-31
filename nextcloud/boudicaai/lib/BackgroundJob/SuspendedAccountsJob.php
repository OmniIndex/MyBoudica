<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\BackgroundJob;

use OCA\BoudicaAi\Service\SuspensionService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\IJob;
use OCP\BackgroundJob\TimedJob;

/** Once a minute: who is suspended in Boudica (see SuspensionService). */
class SuspendedAccountsJob extends TimedJob {

    public function __construct(ITimeFactory $time, private SuspensionService $suspension) {
        parent::__construct($time);
        $this->setInterval(60);
        $this->setTimeSensitivity(IJob::TIME_SENSITIVE);
    }

    protected function run($argument): void {
        $this->suspension->sync();
    }
}
