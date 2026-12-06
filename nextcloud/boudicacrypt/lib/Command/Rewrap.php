<?php

namespace OCA\BoudicaCrypt\Command;

use OC\Files\View;
use OCA\BoudicaCrypt\Crypto\Module;
use OCA\BoudicaCrypt\Service\KeyClient;
use OCP\Encryption\Keys\IStorage as KeyStorage;
use OCP\Files\FileInfo;
use OCP\IUser;
use OCP\IUserManager;
use OCP\Lock\ILockingProvider;
use OCP\Lock\LockedException;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * occ boudicacrypt:rewrap - box key rotation (2026-12-06). After a new
 * box-key version is added to the key service, every file key entry still
 * locked with an older version is locked again with the current one. File
 * contents are never read or written: each file keeps its own file key.
 *
 * Per entry (files and trashed files; versions use their file's entry):
 *   1. the file is locked against saves (a save writes a new entry),
 *   2. the entry is read again under the lock,
 *   3. the key service locks the same file key again (op rewrap),
 *   4. the new entry must open to the same file key as the old one,
 *   5. it replaces the old entry, which is read back and compared.
 * A failed entry is left as it was. --dry-run counts entries per version.
 * When nothing is left on an older version on every Nextcloud of the box,
 * that version can be retired in the key service (FILE_ENCRYPTION_ADMIN.md).
 */
class Rewrap extends Command {

    /** @var array<int, int> version => entries seen */
    private array $byVersion = [];
    private int $rewrapped = 0;
    private int $inUse = 0;
    private int $failed = 0;
    private int $current = 0;

    public function __construct(
        private IUserManager $users,
        private KeyStorage $keys,
        private KeyClient $client,
    ) {
        parent::__construct();
    }

    protected function configure(): void {
        $this->setName('boudicacrypt:rewrap')
            ->setDescription('Lock every file key entry again with the current box-key version (box key rotation; file contents are not touched)')
            ->addOption('user', 'u', InputOption::VALUE_REQUIRED, 'only this user')
            ->addOption('dry-run', null, InputOption::VALUE_NONE, 'only count entries per box-key version');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int {
        $versions = $this->client->health()['versions'] ?? [];
        if (!is_array($versions) || !$versions) {
            $output->writeln('<error>The key service did not say which box-key versions it has.</error>');
            return 1;
        }
        $this->current = max(array_map('intval', $versions));
        $output->writeln('key service box-key versions: ' . implode(', ', $versions) . '; current ' . $this->current);
        $dry = (bool)$input->getOption('dry-run');
        $start = microtime(true);
        $each = function (IUser $user) use ($output, $dry) {
            $uid = $user->getUID();
            \OC_Util::tearDownFS();
            \OC_Util::setupFS($uid);
            $view = new View('/' . $uid);
            foreach (['files', 'files_trashbin/files'] as $root) {
                if ($view->is_dir($root)) {
                    $this->walk($view, $uid, $root, $output, $dry);
                }
            }
        };
        $one = $input->getOption('user');
        if ($one) {
            $u = $this->users->get($one);
            if (!$u) {
                $output->writeln("<error>no such user: $one</error>");
                return 1;
            }
            $each($u);
        } else {
            $this->users->callForSeenUsers($each);
        }
        ksort($this->byVersion);
        $seen = [];
        foreach ($this->byVersion as $v => $n) {
            $seen[] = ($v ? "version $v" : 'unreadable') . ": $n";
        }
        $old = 0;
        foreach ($this->byVersion as $v => $n) {
            if ($v !== $this->current) {
                $old += $n;
            }
        }
        $output->writeln('key entries ' . ($dry ? 'found' : 'before this run') . ' by box-key version: '
            . ($seen ? implode(', ', $seen) : 'none'));
        $output->writeln(sprintf('%s %d, in use (run again later) %d, failed %d, %.1f s',
            $dry ? 'would rewrap' : 'rewrapped', $dry ? $old : $this->rewrapped, $this->inUse, $this->failed,
            microtime(true) - $start));
        $left = $dry ? $old : $old - $this->rewrapped;
        $output->writeln($left === 0
            ? 'nothing left on an older box-key version on this Nextcloud'
            : "<comment>$left entries still on an older box-key version: do not retire it yet</comment>");
        return ($this->failed || (!$dry && $left)) ? 1 : 0;
    }

    private function walk(View $view, string $uid, string $dir, OutputInterface $out, bool $dry): void {
        foreach ($view->getDirectoryContent($dir) as $info) {
            $path = $dir . '/' . $info->getName();
            if ($info->getType() === FileInfo::TYPE_FOLDER) {
                $this->walk($view, $uid, $path, $out, $dry);
            } else {
                $this->entry($view, $uid, $path, $out, $dry);
            }
        }
    }

    private function entry(View $view, string $uid, string $path, OutputInterface $out, bool $dry): void {
        $full = '/' . $uid . '/' . $path;
        $k = $this->read($full);
        if ($k === null) {
            return;                                   // not one of ours (plain, or another module)
        }
        $v = KeyClient::versionOf($k['w']);
        $this->byVersion[$v] = ($this->byVersion[$v] ?? 0) + 1;
        if ($dry || $v === $this->current) {
            return;
        }
        if ($v === 0) {
            $this->failed++;
            $out->writeln("<error>unreadable key entry, left as is: $uid/$path</error>");
            return;
        }
        try {
            $view->lockFile($path, ILockingProvider::LOCK_SHARED);
        } catch (LockedException $e) {
            $this->inUse++;
            $out->writeln("in use: $uid/$path");
            return;
        }
        try {
            $k = $this->read($full);                  // again, under the lock
            if ($k === null || KeyClient::versionOf($k['w']) === $this->current) {
                return;                               // saved meanwhile: already current
            }
            $before = $this->client->unwrap($k['d'], $k['w'], $full);
            $r = $this->client->rewrap($k['d'], $k['w'], $full);
            if ($r['v'] !== $this->current) {
                throw new \RuntimeException('the key service used version ' . $r['v']);
            }
            $after = $this->client->unwrap($k['d'], $r['wrapped'], $full);
            if (!hash_equals($before, $after)) {
                throw new \RuntimeException('the new entry opens to another key');
            }
            $entry = json_encode(['f' => 1, 'd' => $k['d'], 'w' => $r['wrapped']], JSON_UNESCAPED_SLASHES);
            $old = $this->keys->getFileKey($full, 'fileKey', Module::ID);
            if (!$this->keys->setFileKey($full, 'fileKey', $entry, Module::ID)) {
                throw new \RuntimeException('could not store the new entry');
            }
            if ($this->keys->getFileKey($full, 'fileKey', Module::ID) !== $entry) {
                $this->keys->setFileKey($full, 'fileKey', $old, Module::ID);
                throw new \RuntimeException('the stored entry did not read back the same (old entry put back)');
            }
            $this->rewrapped++;
        } catch (\Throwable $e) {
            $this->failed++;
            $out->writeln("<error>failed, left as it was: $uid/$path: " . $e->getMessage() . '</error>');
        } finally {
            $view->unlockFile($path, ILockingProvider::LOCK_SHARED);
        }
    }

    /** {"f":1,"d":domain,"w":wrapped} or null when the file has no entry of ours. */
    private function read(string $full): ?array {
        $raw = $this->keys->getFileKey($full, 'fileKey', Module::ID);
        if (!is_string($raw) || $raw === '') {
            return null;
        }
        $k = json_decode($raw, true);
        if (!is_array($k) || ($k['f'] ?? 0) !== 1 || !is_string($k['d'] ?? null) || !is_string($k['w'] ?? null)) {
            return ['f' => 1, 'd' => '', 'w' => ''];  // counted as unreadable
        }
        return $k;
    }
}
