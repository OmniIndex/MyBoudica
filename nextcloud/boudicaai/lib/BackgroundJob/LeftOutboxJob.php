<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\BackgroundJob;

use OCP\App\IAppManager;
use OCP\AppFramework\Db\DoesNotExistException;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\IJob;
use OCP\BackgroundJob\TimedJob;
use OCP\Server;
use Psr\Log\LoggerInterface;

/**
 * Sends emails left in the Mail app's outbox when someone leaves Mail within
 * the 10 seconds it waits for Undo: the browser does that waiting, so its
 * "send now" request never comes, and Mail's own job runs only every 5 minutes.
 *
 * Mail has no lock between the browser's send and a background send. So:
 *  - GRACE after the send time (which already includes the Undo wait), by when
 *    the browser has sent the email or is gone. Never lower it to "sooner is
 *    better": too short means the same email goes out twice.
 *  - only emails never tried before; failures and anything older than WINDOW
 *    are left to Mail's own job, with its own retry rules.
 *  - each email is read again just before sending: it may have been sent,
 *    edited or stopped since.
 * Mail's own job can't run at the same time: nextcloud-cron runs one job after
 * the other in a single loop.
 */
class LeftOutboxJob extends TimedJob {

    public const GRACE = 90;
    public const WINDOW = 360;

    public function __construct(
        ITimeFactory $time,
        private IAppManager $apps,
        private LoggerInterface $logger,
    ) {
        parent::__construct($time);
        $this->setInterval(60);
        $this->setTimeSensitivity(IJob::TIME_SENSITIVE);
    }

    /** True when the browser has had its chance and nothing has tried it yet. */
    public static function isLeftBehind(?int $sendAt, ?int $status, ?bool $failed, int $now): bool {
        return $sendAt !== null
            && $sendAt <= $now - self::GRACE
            && $sendAt > $now - self::WINDOW
            && ($status === null || $status === 0) // LocalMessage::STATUS_RAW
            && $failed !== true;
    }

    protected function run($argument): void {
        if (!$this->apps->isInstalled('mail')) { // = enabled; the newer name needs Nextcloud 32
            return;
        }
        try {
            /** @var \OCA\Mail\Db\LocalMessageMapper $mapper */
            $mapper = Server::get('OCA\Mail\Db\LocalMessageMapper');
            /** @var \OCA\Mail\Service\OutboxService $outbox */
            $outbox = Server::get('OCA\Mail\Service\OutboxService');
            /** @var \OCA\Mail\Service\AccountService $accounts */
            $accounts = Server::get('OCA\Mail\Service\AccountService');
            $due = $mapper->findDue($this->time->getTime() - self::GRACE);
        } catch (\Throwable $e) {
            $this->logger->error('Boudica outbox check failed: ' . $e->getMessage());
            return;
        }

        foreach ($due as $found) {
            if (!$this->leftBehind($found)) {
                continue;
            }
            try {
                $account = $accounts->findById($found->getAccountId());
                $message = $outbox->getMessage($found->getId(), $account->getUserId());
                if (!$this->leftBehind($message)) {
                    continue;
                }
                $outbox->sendMessage($message, $account);
            } catch (DoesNotExistException) {
                continue; // sent or deleted meanwhile, or its account is gone
            } catch (\Throwable $e) {
                $this->logger->warning('Boudica could not send outbox message '
                    . $found->getId() . ', left to the Mail app: ' . $e->getMessage());
            }
        }
    }

    private function leftBehind(object $message): bool {
        return self::isLeftBehind($message->getSendAt(), $message->getStatus(),
            $message->getFailed(), $this->time->getTime());
    }
}
