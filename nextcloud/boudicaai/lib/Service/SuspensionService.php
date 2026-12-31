<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Service;

use GuzzleHttp\Client;
use OCP\Authentication\Token\IProvider;
use OCP\IConfig;
use OCP\IUser;
use OCP\IUserManager;
use Psr\Log\LoggerInterface;

/**
 * Suspending someone in Boudica's admin portal also closes MyBoudica to them
 * (2026-12-30). Before, only their next sign-in was refused: an open session,
 * a phone app or an app password went on working.
 *
 * Once a minute (SuspendedAccountsJob) Boudica is asked which of this site's
 * people are suspended. They are disabled in Nextcloud, which refuses them on
 * every request, and their sessions and app passwords are ended.
 *
 * Re-enabling in Boudica opens MyBoudica again, but only for people this
 * service disabled (MARK): someone a Nextcloud administrator disabled stays so.
 * No answer from Boudica = nothing changes, either way.
 */
class SuspensionService {

    private const URL = 'http://web:80/api/boudica/accounts/suspended';
    public const MARK = 'suspended_by_boudica';
    private const BATCH = 500;

    private Client $http;

    public function __construct(
        private IConfig $config,
        private IUserManager $users,
        private IProvider $tokens,
        private LoggerInterface $logger,
    ) {
        $this->http = new Client(['timeout' => 15]);
    }

    public function sync(): void {
        // Boudica knows people by address; "admin" and other local accounts
        // are not Boudica's to close.
        $uids = [];
        $this->users->callForAllUsers(static function (IUser $u) use (&$uids): void {
            if (str_contains($u->getUID(), '@')) {
                $uids[] = $u->getUID();
            }
        });
        foreach (array_chunk($uids, self::BATCH) as $batch) {
            $suspended = $this->ask($batch);
            if ($suspended === null) {
                return;
            }
            foreach ($batch as $uid) {
                $user = $this->users->get($uid);
                if ($user !== null) {
                    $this->apply($user, in_array(strtolower($uid), $suspended, true));
                }
            }
        }
    }

    public function apply(IUser $user, bool $suspended): void {
        $uid = $user->getUID();
        $mark = $this->config->getUserValue($uid, 'boudicaai', self::MARK, '') === '1';
        if ($suspended && $user->isEnabled()) {
            // Mark first: if the next step fails, the person can still be re-enabled.
            $this->config->setUserValue($uid, 'boudicaai', self::MARK, '1');
            $user->setEnabled(false);
            $this->tokens->invalidateTokensOfUser($uid, null);
            $this->logger->warning('Suspended in Boudica: MyBoudica closed for this person', ['app' => 'boudicaai', 'uid' => $uid]);
        } elseif (!$suspended && $mark) {
            $user->setEnabled(true);
            $this->config->deleteUserValue($uid, 'boudicaai', self::MARK);
            $this->logger->warning('Re-enabled in Boudica: MyBoudica open again for this person', ['app' => 'boudicaai', 'uid' => $uid]);
        }
    }

    /**
     * @param string[] $uids
     * @return string[]|null the suspended ones (lower case), null = no answer
     */
    protected function ask(array $uids): ?array {
        $token = $this->config->getAppValue('boudicaai', 'provision_token', '');
        if (strlen($token) < 32) {
            $this->logger->debug('Suspended accounts not checked: provision_token is not set', ['app' => 'boudicaai']);
            return null;
        }
        try {
            $r = $this->http->post(self::URL, [
                'headers' => ['X-Boudica-Provision-Token' => $token],
                'json' => ['users' => implode(',', $uids)],
            ]);
            $d = json_decode((string)$r->getBody(), true);
        } catch (\Throwable $e) {
            $this->logger->warning('Suspended accounts not checked: ' . $e->getMessage(), ['app' => 'boudicaai']);
            return null;
        }
        if (!is_array($d) || ($d['success'] ?? false) !== true || !is_array($d['suspended'] ?? null)) {
            $this->logger->warning('Suspended accounts not checked: unexpected answer', ['app' => 'boudicaai']);
            return null;
        }
        return array_map(static fn ($a): string => strtolower((string)$a), $d['suspended']);
    }
}
