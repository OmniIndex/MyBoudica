<?php

namespace OCA\BoudicaCrypt\Crypto;

use OC\Files\Cache\Scanner;
use OC\Files\View;
use OCA\BoudicaCrypt\Service\KeyClient;
use OCP\Encryption\Exceptions\GenericEncryptionException;
use OCP\Encryption\IEncryptionModule;
use OCP\Encryption\Keys\IStorage;
use Psr\Log\LoggerInterface;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * BOUDICA_KEYS encryption module (2026-12-06).
 *
 * Keys: one file key per file (kept across saves, like Nextcloud's own
 * module, because versions are read with the current file's key). Nextcloud
 * stores it only wrapped by the key service: key storage entry "fileKey" =
 * {"f":1,"d":<domain>,"w":<wrapped, base64>}. domain = the owner's email
 * domain ("site" for owners without one: the service then uses this
 * Nextcloud's own fallback key). The plain file key lives only in this
 * request (KeyClient).
 *
 * Blocks (Nextcloud's stream wrapper hands over one block at a time):
 *   on disk  nonce (12) | ciphertext (<= 8164) | tag (16)   = at most 8192
 *   cipher   AES-256-GCM, random nonce per block
 *   bound    "bc1|<file version>|<block number>[end]" as associated data:
 *            a block moved, swapped, taken from an older save of the file,
 *            or a file cut short fails to decrypt instead of returning
 *            altered content. The file version is Nextcloud's
 *            encryptedVersion, raised on every save (as the default module).
 */
class Module implements IEncryptionModule {

    public const ID = 'BOUDICA_KEYS';
    public const DISPLAY_NAME = 'Boudica key service';
    private const NONCE = 12;
    private const TAG = 16;
    private const PLAIN_BLOCK = 8192 - self::NONCE - self::TAG;   // 8164
    private const CIPHER = 'aes-256-gcm';

    /** remembered versions of part files, set on the real file in update() */
    private static array $rememberVersion = [];

    private string $path = '';
    private string $domain = 'site';
    private ?string $fileKey = null;
    private ?array $newWrapped = null;      // a new key to store in end()
    private bool $isWrite = false;
    private int $version = 0;

    public function __construct(
        private KeyClient $keys,
        private IStorage $keyStorage,
        private LoggerInterface $logger,
    ) {
    }

    public function getId() {
        return self::ID;
    }

    public function getDisplayName() {
        return self::DISPLAY_NAME;
    }

    public function begin($path, $user, $mode, array $header, array $accessList) {
        $this->path = self::keyPath($path);
        $this->isWrite = in_array($mode, ['w', 'w+', 'wb', 'wb+'], true);
        $this->fileKey = null;
        $this->newWrapped = null;
        $this->version = $this->getVersion($this->stripPart($path));

        $stored = $this->readStoredKey($this->path);
        if ($stored !== null) {
            $this->domain = $stored['d'];
            $this->fileKey = $this->keys->unwrap($stored['d'], $stored['w'], $this->path);
        } else {
            $this->domain = $this->domainOf($path);
            if ($this->isWrite) {
                $n = $this->keys->newKey($this->domain, $this->path);
                $this->fileKey = $n['key'];
                $this->newWrapped = ['f' => 1, 'd' => $this->domain, 'w' => $n['wrapped']];
            }
        }
        if (!$this->isWrite && Scanner::isPartialFile($path)) {
            $this->version++;               // a part file was written with version + 1
        }
        return ['cipher' => 'AES-256-GCM', 'bcfmt' => '1'];
    }

    public function end($path, $position = '0') {
        if ($this->isWrite) {
            if (Scanner::isPartialFile($path)) {
                self::$rememberVersion[$this->stripPart($path)] = $this->version + 1;
            }
            if ($this->newWrapped !== null) {
                // Stored at the path being written (a .part file's keys move with it).
                $this->keyStorage->setFileKey(self::keyPath($path), 'fileKey',
                    json_encode($this->newWrapped, JSON_UNESCAPED_SLASHES), self::ID);
                $this->newWrapped = null;
            }
        }
        return '';
    }

    public function encrypt($data, $position = 0) {
        if ($data === '' || $data === null) {
            return '';
        }
        if (strlen($data) > self::PLAIN_BLOCK) {
            throw new GenericEncryptionException('block larger than ' . self::PLAIN_BLOCK . ' bytes');
        }
        $key = $this->requireKey();
        $nonce = random_bytes(self::NONCE);
        $tag = '';
        $ct = openssl_encrypt($data, self::CIPHER, $key, OPENSSL_RAW_DATA, $nonce, $tag,
            $this->aad($this->version + 1, (string)$position), self::TAG);
        if ($ct === false || strlen($tag) !== self::TAG) {
            throw new GenericEncryptionException('encryption failed');
        }
        return $nonce . $ct . $tag;
    }

    public function decrypt($data, $position = 0) {
        // Nextcloud only asks for a block that should exist: an empty one
        // means the file was cut short.
        $key = $this->requireKey();
        if ($data === '' || $data === null) {
            throw $this->damaged($position);
        }
        if (strlen($data) < self::NONCE + self::TAG) {
            throw $this->damaged($position);
        }
        $nonce = substr($data, 0, self::NONCE);
        $tag = substr($data, -self::TAG);
        $ct = substr($data, self::NONCE, -self::TAG);
        $plain = openssl_decrypt($ct, self::CIPHER, $key, OPENSSL_RAW_DATA, $nonce, $tag,
            $this->aad($this->version, (string)$position));
        if ($plain === false) {
            throw $this->damaged($position);
        }
        return $plain;
    }

    public function update($path, $uid, array $accessList) {
        // Sharing needs nothing: the file key is not per person.
        if (empty($accessList) && isset(self::$rememberVersion[$path])) {
            $this->setVersion($path, self::$rememberVersion[$path]);
            unset(self::$rememberVersion[$path]);
        }
        return true;
    }

    public function shouldEncrypt($path) {
        $parts = explode('/', $path);
        return count($parts) >= 4 && in_array($parts[2], ['files', 'files_versions', 'files_trashbin'], true);
    }

    public function getUnencryptedBlockSize($signed = false) {
        return self::PLAIN_BLOCK;
    }

    public function isReadable($path, $uid) {
        return $this->readStoredKey(self::keyPath($path)) !== null;
    }

    public function encryptAll(InputInterface $input, OutputInterface $output) {
        $output->writeln('Use "occ boudicacrypt:convert": it also converts versions and trash and keeps file ids.');
    }

    public function prepareDecryptAll(InputInterface $input, OutputInterface $output, $user = '') {
        return true;                        // nothing to prepare: keys come from the key service
    }

    public function isReadyForUser($user) {
        return true;
    }

    public function needDetailedAccessList() {
        return false;
    }

    // ----------------------------------------------------------------------

    private function requireKey(): string {
        if ($this->fileKey === null) {
            throw new GenericEncryptionException('no file key for ' . $this->path,
                'This file cannot be opened: its key is missing.');
        }
        return $this->fileKey;
    }

    private function aad(int $version, string $position): string {
        return 'bc1|' . $version . '|' . $position;
    }

    private function damaged($position): GenericEncryptionException {
        $this->logger->error('Boudica file encryption: block ' . $position . ' of ' . $this->path
            . ' failed its check (changed, moved, from another save, or cut short)', ['app' => 'boudicacrypt']);
        return new GenericEncryptionException('block check failed', 'This file is damaged and cannot be opened.');
    }

    /** {"f":1,"d":domain,"w":wrapped} or null */
    private function readStoredKey(string $path): ?array {
        $raw = $this->keyStorage->getFileKey($path, 'fileKey', self::ID);
        if (!is_string($raw) || $raw === '') {
            return null;
        }
        $k = json_decode($raw, true);
        if (!is_array($k) || ($k['f'] ?? 0) !== 1 || !is_string($k['d'] ?? null) || !is_string($k['w'] ?? null)) {
            throw new GenericEncryptionException('unreadable key entry for ' . $path,
                'This file cannot be opened: its key entry is damaged.');
        }
        return $k;
    }

    /** Owner's email domain, or "site" (the service maps it to this Nextcloud's own key). */
    private function domainOf(string $path): string {
        $owner = explode('/', $path)[1] ?? '';
        $at = strrpos($owner, '@');
        if ($at === false) {
            return 'site';
        }
        $d = strtolower(substr($owner, $at + 1));
        return preg_match('/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/', $d) && !str_contains($d, '..') ? $d : 'site';
    }

    /**
     * Versions are read with the current file's key (as the default module
     * does). Versions in the trash use the trashed file's key:
     *   files_trashbin/versions/name.v<ver>.d<time>        -> files_trashbin/files/name.d<time>
     *   files_trashbin/versions/dir.d<time>/sub/name.v<ver> -> files_trashbin/files/dir.d<time>/sub/name
     * (Nextcloud's own module has no such mapping: its trashed versions can
     * only be read after they are restored.)
     */
    public static function keyPath(string $path): string {
        $parts = explode('/', $path);
        if (($parts[2] ?? '') === 'files_versions') {
            $real = '/' . $parts[1] . '/files/' . implode('/', array_slice($parts, 3));
            return substr($real, 0, (int)strrpos($real, '.'));
        }
        if (($parts[2] ?? '') === 'files_trashbin' && ($parts[3] ?? '') === 'versions' && count($parts) > 4) {
            $rest = implode('/', array_slice($parts, 4));
            $rest = preg_match('/^(.*)\.v\d+(\.d\d+)$/', $rest, $m) ? $m[1] . $m[2]
                : preg_replace('/\.v\d+$/', '', $rest);
            return '/' . $parts[1] . '/files_trashbin/files/' . $rest;
        }
        return $path;
    }

    private function stripPart(string $path): string {
        if (pathinfo($path, PATHINFO_EXTENSION) === 'part') {
            $pos = strrpos($path, '.', -6);
            $path = substr($path, 0, $pos);
        }
        return $path;
    }

    private function getVersion(string $path): int {
        $info = (new View())->getFileInfo($path);
        return $info === false ? 0 : (int)$info->getEncryptedVersion();
    }

    private function setVersion(string $path, int $version): void {
        $view = new View();
        $info = $view->getFileInfo($path);
        if ($info !== false) {
            $cache = $info->getStorage()->getCache();
            $cache->update($info->getId(), ['encrypted' => $version, 'encryptedVersion' => $version]);
        }
    }
}
