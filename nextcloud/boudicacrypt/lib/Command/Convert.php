<?php

namespace OCA\BoudicaCrypt\Command;

use OC\Files\Storage\Wrapper\Encryption as EncryptionWrapper;
use OC\Files\View;
use OCA\BoudicaCrypt\Crypto\Module;
use OCP\Encryption\IManager;
use OCP\Encryption\Keys\IStorage as KeyStorage;
use OCP\Files\FileInfo;
use OCP\IUser;
use OCP\IUserManager;
use OCP\Lock\ILockingProvider;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * occ boudicacrypt:convert - rewrites every plain or other-module file with
 * BOUDICA_KEYS: current files, trashed files, then versions (a version uses
 * its file's key, so it is only converted once that file is ours).
 *
 * The original is never written until the new copy is proven good:
 *   1. read the plain content through Nextcloud (old module) into memory,
 *   2. write it to a NEW temporary file in the same folder (a new path, so
 *      the default module - ours - writes it), read that back, compare,
 *   3. journal the original's file-list fields and keep its raw bytes in
 *      <user>/bcconv/ (outside every folder Nextcloud lists),
 *   4. switch: our key entry to the original's path, the temporary file's
 *      bytes over the original (storage level rename), the file-list fields
 *      (size, version) to match; file id, mtime and etag stay,
 *   5. read the original back and compare; on any failure everything from
 *      step 3 is put back. The old module's keys are never touched (removed
 *      separately, once nothing uses them).
 * 2026-12-06: an earlier in-place version emptied the original and wrote it
 * again; the wrapper then took the empty file for an old-style file of
 * Nextcloud's own module, which wrote it and replaced its key. Never write
 * an existing encrypted file's path through the wrapper here.
 *
 * Storage level only: no new versions, no activity-log rows. Each file is
 * locked while it is converted. (Nextcloud's maintenance mode loads no apps,
 * so this command can't run in it: keep people out with the proxy.)
 */
class Convert extends Command {

    private const WORK = 'bcconv';          // <user>/bcconv/: journals + raw copies

    private int $converted = 0;
    private int $skipped = 0;
    private int $failed = 0;
    private int $tooLarge = 0;
    private int $waiting = 0;
    private int $trashVersions = 0;
    private int $bytes = 0;

    public function __construct(
        private IUserManager $users,
        private IManager $manager,
        private KeyStorage $keys,
    ) {
        parent::__construct();
    }

    protected function configure(): void {
        $this->setName('boudicacrypt:convert')
            ->setDescription('Rewrite plain and other-module files (incl. versions and trash) with the Boudica key service module')
            ->addOption('user', 'u', InputOption::VALUE_REQUIRED, 'only this user')
            ->addOption('dry-run', null, InputOption::VALUE_NONE, 'only count what would be converted')
            ->addOption('max-mb', null, InputOption::VALUE_REQUIRED, 'files larger than this are listed, not converted', '1024');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int {
        if (!$this->manager->isEnabled() || $this->manager->getDefaultEncryptionModuleId() !== Module::ID) {
            $output->writeln('<error>Encryption must be on with ' . Module::ID . ' as the default module '
                . '(occ encryption:set-default-module ' . Module::ID . ').</error>');
            return 1;
        }
        $dry = (bool)$input->getOption('dry-run');
        $max = (int)$input->getOption('max-mb') * 1024 * 1024;
        $one = $input->getOption('user');
        $start = microtime(true);
        $each = function (IUser $user) use ($output, $dry, $max) {
            $uid = $user->getUID();
            \OC_Util::tearDownFS();
            \OC_Util::setupFS($uid);
            $view = new View('/' . $uid);
            if (!$dry) {
                $this->recover($view, $uid, $output);
            }
            // Files before their versions: a version is written with its file's key.
            foreach (['files', 'files_trashbin/files', 'files_versions', 'files_trashbin/versions'] as $root) {
                if ($view->is_dir($root)) {
                    $this->walk($view, $uid, $root, $output, $dry, $max);
                }
            }
        };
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
        $output->writeln(sprintf('%s: %d files (%.1f MB), skipped %d (already done or empty), too large %d, '
            . 'versions waiting for their file %d, trashed versions of another module left as is %d, failed %d, %.1f s',
            $dry ? 'would convert' : 'converted', $this->converted, $this->bytes / 1048576, $this->skipped,
            $this->tooLarge, $this->waiting, $this->trashVersions, $this->failed, microtime(true) - $start));
        return $this->failed ? 1 : 0;
    }

    private function walk(View $view, string $uid, string $dir, OutputInterface $out, bool $dry, int $max): void {
        foreach ($view->getDirectoryContent($dir) as $info) {
            $path = $dir . '/' . $info->getName();
            if ($info->getType() === FileInfo::TYPE_FOLDER) {
                $this->walk($view, $uid, $path, $out, $dry, $max);
            } elseif (!str_starts_with($info->getName(), '.bcconv-')) {
                // One file that is locked or unreadable never stops the run (2026-12-06:
                // a file open in an editor ended the whole first run on ts-1).
                try {
                    $this->file($view, $uid, $path, $info, $out, $dry, $max);
                } catch (\OCP\Lock\LockedException $e) {
                    $this->failed++;
                    $out->writeln("<error>in use, not converted (run again later): $uid/$path</error>");
                } catch (\Throwable $e) {
                    $this->failed++;
                    $out->writeln("<error>failed, left as it was: $uid/$path: " . $e->getMessage() . '</error>');
                }
            }
        }
    }

    private function file(View $view, string $uid, string $path, FileInfo $info, OutputInterface $out, bool $dry, int $max): void {
        $storage = $info->getStorage();
        $enc = $storage->getInstanceOfStorage(EncryptionWrapper::class);
        if (!($enc instanceof EncryptionWrapper)) {
            $this->skipped++;               // not on encrypting storage (e.g. external): left alone
            return;
        }
        $internal = $info->getInternalPath();
        if (!$enc->shouldEncrypt($internal)) {
            // Storage Nextcloud does not encrypt (e.g. an external mount with
            // encrypt = false, like the Boudica knowledge base folder): left plain.
            $this->skipped++;
            return;
        }
        $raw = $enc->getWrapperStorage();
        $module = $this->moduleOf($raw, $internal);
        if ($module === Module::ID || (int)$raw->filesize($internal) === 0) {
            $this->skipped++;
            return;
        }
        $isVersion = str_starts_with($path, 'files_versions/') || str_starts_with($path, 'files_trashbin/versions/');
        if ($module !== '' && str_starts_with($path, 'files_trashbin/versions/')) {
            // Nextcloud's own module can only read these after a restore: left
            // as they are (converted by a later run once restored, else they
            // expire with the trash).
            $this->trashVersions++;
            $out->writeln("left as is (another module's version in the trash): $uid/$path", OutputInterface::VERBOSITY_VERBOSE);
            return;
        }
        $full = '/' . $uid . '/' . $path;
        if ($isVersion && !$this->hasOurKey(Module::keyPath($full))) {
            $this->waiting++;               // its file is not ours (yet): never give a version a key of its own
            $out->writeln("waiting for its file to be converted: $uid/$path", OutputInterface::VERBOSITY_VERBOSE);
            return;
        }
        if ($info->getSize() > $max) {
            $this->tooLarge++;
            $out->writeln(sprintf('too large, not converted: %s/%s (%.0f MB)', $uid, $path, $info->getSize() / 1048576));
            return;
        }
        if ($dry) {
            $this->converted++;
            $this->bytes += $info->getSize();
            return;
        }
        try {
            $view->lockFile($path, ILockingProvider::LOCK_EXCLUSIVE);
        } catch (\Throwable $e) {
            $this->failed++;
            $out->writeln("<error>in use, not converted (run again later): $uid/$path</error>");
            return;
        }
        try {
            // An edit lock (files_lock app, e.g. left by the Text editor) refuses
            // writes below this wrapper half way through the switch (2026-12-06,
            // ts-1): touch with its own date first, which changes nothing but is
            // refused the same way.
            $raw->touch($internal, (int)$info->getMTime());
        } catch (\Throwable $e) {
            $view->unlockFile($path, ILockingProvider::LOCK_EXCLUSIVE);
            $this->failed++;
            $out->writeln("<error>locked for editing, not converted (unlock it, then run again): $uid/$path</error>");
            return;
        }
        $tmp = null;
        $journal = null;
        try {
            $plain = $storage->file_get_contents($internal);
            if (!is_string($plain) || strlen($plain) !== (int)$info->getSize()) {
                throw new \RuntimeException('could not read the whole file');
            }
            $sha = hash('sha256', $plain);

            // 2. new temporary file, proven before anything else happens
            $tmp = $this->tempPath($internal, $isVersion);
            $w = $storage->fopen($tmp, 'w');
            if (!is_resource($w) || fwrite($w, $plain) !== strlen($plain)) {
                throw new \RuntimeException('could not write the new copy');
            }
            fclose($w);
            sodium_memzero($plain);
            if ($this->moduleOf($raw, $tmp) !== Module::ID) {
                throw new \RuntimeException('new copy not written with ' . Module::ID);
            }
            $back = $storage->file_get_contents($tmp);
            if (!is_string($back) || hash('sha256', $back) !== $sha) {
                throw new \RuntimeException('new copy reads back differently');
            }
            sodium_memzero($back);
            $cache = $storage->getCache();
            $tmpEntry = $cache->get($tmp);
            $orig = $cache->get($internal);
            if (!$tmpEntry || !$orig) {
                throw new \RuntimeException('file list entry missing');
            }
            $tmpKey = null;
            if (!$isVersion) {
                $tmpKey = $this->keys->getFileKey('/' . $uid . '/' . $tmp, 'fileKey', Module::ID);
                if (!is_string($tmpKey) || $tmpKey === '') {
                    throw new \RuntimeException('new copy has no key entry');
                }
            }

            // 3. journal + raw copy of the original
            $journal = $this->journalPath($internal);
            if (!$raw->is_dir(self::WORK)) {
                $raw->mkdir(self::WORK);
            }
            $raw->file_put_contents($journal . '.json', json_encode([
                'path' => $internal, 'kind' => $isVersion ? 'version' : 'file',
                'fields' => ['size' => $orig->getSize(), 'encrypted' => $orig['encrypted'] ? (int)$orig['encryptedVersion'] : 0,
                    'encryptedVersion' => (int)$orig['encryptedVersion'], 'unencrypted_size' => $orig['unencrypted_size'] ?? 0,
                    'mtime' => $orig->getMTime(), 'etag' => $orig->getEtag()],
            ]));
            if (!$raw->copy($internal, $journal . '.raw')) {
                throw new \RuntimeException('could not keep a raw copy');
            }

            // 4. switch
            if (!$isVersion) {
                $this->keys->setFileKey($full, 'fileKey', $tmpKey, Module::ID);
            }
            if (!$raw->rename($tmp, $internal)) {
                throw new \RuntimeException('could not move the new copy into place');
            }
            $version = (int)$tmpEntry['encryptedVersion'];
            $cache->update($orig->getId(), [
                'size' => $tmpEntry->getSize(), 'encrypted' => $version, 'encryptedVersion' => $version,
                'unencrypted_size' => $tmpEntry['unencrypted_size'], 'mtime' => $orig->getMTime(), 'etag' => $orig->getEtag(),
            ]);
            $raw->touch($internal, (int)$orig->getMTime());
            $cache->remove($tmp);
            if (!$isVersion) {
                $this->keys->deleteAllFileKeys('/' . $uid . '/' . $tmp);
            }
            $tmp = null;

            if (getenv('BOUDICACRYPT_TEST_STOP') === 'after-switch') {
                exit(9);                    // tests only: a run killed with the original switched, not yet checked
            }

            // 5. the original, read back (storage level: we hold its exclusive lock)
            $back = $storage->file_get_contents($internal);
            if (!is_string($back) || hash('sha256', $back) !== $sha) {
                throw new \RuntimeException('converted file reads back differently');
            }
            sodium_memzero($back);
            $raw->unlink($journal . '.raw');
            $raw->unlink($journal . '.json');
            $this->converted++;
            $this->bytes += (int)$info->getSize();
        } catch (\Throwable $e) {
            $this->failed++;
            if ($journal !== null && $raw->file_exists($journal . '.json')) {
                try {
                    $this->undo($raw, $storage, $uid, $journal, $out);
                } catch (\Throwable $u) {
                    $out->writeln("<error>could not put back yet (kept for the next run): $uid/$path: " . $u->getMessage() . '</error>');
                }
            }
            if ($tmp !== null) {
                if ($raw->file_exists($tmp)) {
                    $raw->unlink($tmp);
                }
                $storage->getCache()->remove($tmp);
                if (!$isVersion) {
                    $this->keys->deleteAllFileKeys('/' . $uid . '/' . $tmp);
                }
            }
            $out->writeln("<error>failed, left as it was: $uid/$path: " . $e->getMessage() . '</error>');
        } finally {
            $view->unlockFile($path, ILockingProvider::LOCK_EXCLUSIVE);
        }
    }

    /**
     * Puts a journalled original back: raw bytes, file-list fields, no key entry
     * of ours for a file. Changes only what differs (2026-12-06: a run stopped
     * before the switch left the original in place, and moving it again failed
     * on an edit lock). A file saved by someone since the journal was written
     * (its etag changed) is never put back: that would lose the save; the
     * journal's raw copy is kept beside it as <journal>.raw.kept.
     */
    private function undo($raw, $storage, string $uid, string $journal, ?OutputInterface $out = null): void {
        $j = json_decode((string)$raw->file_get_contents($journal . '.json'), true);
        if (!is_array($j) || !is_string($j['path'] ?? null)) {
            return;
        }
        $cache = $storage->getCache();
        $entry = $cache->get($j['path']);
        if ($entry && $entry->getEtag() !== ($j['fields']['etag'] ?? null)) {
            if ($raw->file_exists($journal . '.raw')) {
                $raw->rename($journal . '.raw', $journal . '.raw.kept');
            }
            $raw->unlink($journal . '.json');
            $out?->writeln("<comment>saved again since the interrupted run, left as it is now: $uid/{$j['path']} (old copy: $uid/$journal.raw.kept)</comment>");
            return;
        }
        if ($raw->file_exists($journal . '.raw')) {
            if ($raw->file_exists($j['path']) && $raw->hash('sha256', $j['path']) === $raw->hash('sha256', $journal . '.raw')) {
                $raw->unlink($journal . '.raw');             // the switch never happened: the original is in place
            } else {
                if ($raw->file_exists($j['path'])) {
                    $raw->unlink($j['path']);
                }
                $raw->rename($journal . '.raw', $j['path']);
            }
        }
        if ($entry) {
            $cache->update($entry->getId(), $j['fields']);
        }
        if ((int)$raw->filemtime($j['path']) !== (int)$j['fields']['mtime']) {
            $raw->touch($j['path'], (int)$j['fields']['mtime']);
        }
        if (($j['kind'] ?? '') === 'file') {
            $this->keys->deleteFileKey('/' . $uid . '/' . $j['path'], 'fileKey', Module::ID);
        }
        $raw->unlink($journal . '.json');
    }

    /** A run that stopped half way: put every journalled original back first. */
    private function recover(View $view, string $uid, OutputInterface $out): void {
        $info = $view->getFileInfo('');
        if (!$info) {
            return;
        }
        $storage = $info->getStorage();
        $enc = $storage->getInstanceOfStorage(EncryptionWrapper::class);
        if (!($enc instanceof EncryptionWrapper)) {
            return;
        }
        $raw = $enc->getWrapperStorage();
        if (!$raw->is_dir(self::WORK)) {
            return;
        }
        $names = [];
        $dh = $raw->opendir(self::WORK);
        while (is_resource($dh) && ($name = readdir($dh)) !== false) {
            if (str_ends_with($name, '.json')) {
                $names[] = $name;
            }
        }
        foreach ($names as $name) {
            try {
                $this->undo($raw, $storage, $uid, self::WORK . '/' . substr($name, 0, -5), $out);
                $out->writeln("put back after an interrupted run: $uid/" . self::WORK . "/$name");
            } catch (\Throwable $e) {
                // kept for the next run; never stops this one
                $this->failed++;
                $out->writeln("<error>could not put back yet (kept for the next run): $uid/" . self::WORK . "/$name: " . $e->getMessage() . '</error>');
            }
        }
    }

    private function hasOurKey(string $path): bool {
        $k = $this->keys->getFileKey($path, 'fileKey', Module::ID);
        return is_string($k) && $k !== '';
    }

    /** Same folder; a version's temporary name maps to the same file key as the version. */
    private function tempPath(string $internal, bool $isVersion): string {
        $rand = (string)random_int(100000000000000, 999999999999999);
        if ($isVersion) {
            if (preg_match('/^(.*\.v)\d+(\.d\d+)$/', $internal, $m)) {
                return $m[1] . $rand . $m[2];
            }
            return preg_replace('/\.v\d+$/', '.v' . $rand, $internal);
        }
        return dirname($internal) . '/.bcconv-' . $rand;
    }

    private function journalPath(string $internal): string {
        return self::WORK . '/' . hash('sha256', $internal);
    }

    /** Module id from the raw header, '' for a plain file. */
    private function moduleOf($raw, string $internal): string {
        $h = $raw->fopen($internal, 'r');
        if (!is_resource($h)) {
            return '';
        }
        $head = fread($h, 8192);
        fclose($h);
        if (!is_string($head) || !str_starts_with($head, 'HBEGIN:')) {
            return '';
        }
        return preg_match('/:oc_encryption_module:([A-Za-z0-9_]+):/', $head, $m) ? $m[1] : '';
    }
}
