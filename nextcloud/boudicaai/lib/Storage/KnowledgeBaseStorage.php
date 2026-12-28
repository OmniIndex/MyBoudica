<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Storage;

use OC\Files\Storage\Local;
use OC\Files\Storage\Wrapper\Wrapper;
use OCP\Files\Cache\ICache;
use OCP\Files\InvalidPathException;
use OCP\Files\Storage\IStorage;

/**
 * The "Boudica AI Knowledge Base" folder (RagStorageMountListener) is read
 * straight from Boudica's disk, where a document can have Boudica's own files
 * beside it: "<file>.owner" (who uploaded it), "<file>.driveid" (Google Drive
 * sync) and "<file>.bcpart" (being written). Nobody sees one here, and nobody
 * can write one: a forged .owner would make a document someone else's. The
 * same rule is in Boudica's src/rag_upload.cpp, internal_path().
 *
 * A renamed document keeps its .owner, a deleted or moved-out one takes it
 * along. For that a move out must go through unlink() here, so this storage
 * says it is not a Local one (Nextcloud would rename the file directly).
 */
class KnowledgeBaseStorage extends Wrapper {
    private const SIDECARS = ['.owner', '.driveid'];

    public static function internal(string $path): bool {
        return preg_match('#\.(owner|driveid|bcpart)(/|$)#i', $path) === 1;
    }

    public static function wrap(string $mountPoint, IStorage $storage): IStorage {
        return str_ends_with(rtrim($mountPoint, '/'), '/files/Boudica AI Knowledge Base')
            ? new self(['storage' => $storage]) : $storage;
    }

    public function instanceOfStorage(string $class): bool {
        return ltrim($class, '\\') !== Local::class && parent::instanceOfStorage($class);
    }

    public function getCache(string $path = '', ?IStorage $storage = null): ICache {
        return new KnowledgeBaseCache(parent::getCache($path, $storage ?? $this));
    }

    // Listing
    public function opendir(string $path) {
        $dh = parent::opendir($path);
        if (!is_resource($dh)) {
            return $dh;
        }
        $names = [];
        while (($name = readdir($dh)) !== false) {
            if (!self::internal($name)) {
                $names[] = $name;
            }
        }
        closedir($dh);
        return \Icewind\Streams\IteratorDirectory::wrap($names);
    }

    public function getDirectoryContent(string $directory): \Traversable {
        foreach (parent::getDirectoryContent($directory) as $data) {
            if (!self::internal((string)($data['name'] ?? ''))) {
                yield $data;
            }
        }
    }

    // Times are whole seconds: a file Boudica adds in the same second as the last
    // look would stay unseen, so a folder with that very time is read again.
    public function hasUpdated(string $path, int $time): bool {
        return parent::hasUpdated($path, $time) || (parent::is_dir($path) && parent::filemtime($path) === $time);
    }

    // One of them asked for by name: not there
    public function file_exists(string $path): bool { return !self::internal($path) && parent::file_exists($path); }
    public function is_file(string $path): bool { return !self::internal($path) && parent::is_file($path); }
    public function is_dir(string $path): bool { return !self::internal($path) && parent::is_dir($path); }
    public function stat(string $path): array|false { return self::internal($path) ? false : parent::stat($path); }
    public function getMetaData(string $path): ?array { return self::internal($path) ? null : parent::getMetaData($path); }
    public function getPermissions(string $path): int { return self::internal($path) ? 0 : parent::getPermissions($path); }
    public function isReadable(string $path): bool { return !self::internal($path) && parent::isReadable($path); }
    public function file_get_contents(string $path): string|false { return self::internal($path) ? false : parent::file_get_contents($path); }
    public function getLocalFile(string $path): string|false { return self::internal($path) ? false : parent::getLocalFile($path); }

    // Writing one: refused
    public function verifyPath(string $path, string $fileName): void {
        if (self::internal($fileName) || self::internal($path)) {
            throw new InvalidPathException('This name ending is reserved');
        }
        parent::verifyPath($path, $fileName);
    }
    public function isCreatable(string $path): bool { return !self::internal($path) && parent::isCreatable($path); }
    public function mkdir(string $path): bool { return !self::internal($path) && parent::mkdir($path); }
    public function rmdir(string $path): bool { return !self::internal($path) && parent::rmdir($path); }
    public function touch(string $path, ?int $mtime = null): bool { return !self::internal($path) && parent::touch($path, $mtime); }
    public function fopen(string $path, string $mode) { return self::internal($path) ? false : parent::fopen($path, $mode); }
    public function file_put_contents(string $path, mixed $data): int|float|false {
        return self::internal($path) ? false : parent::file_put_contents($path, $data);
    }
    public function writeStream(string $path, $stream, ?int $size = null): int {
        if (self::internal($path)) {
            throw new \OCP\Files\GenericFileException('This name ending is reserved');
        }
        return parent::writeStream($path, $stream, $size);
    }
    public function copy(string $source, string $target): bool {
        return !self::internal($source) && !self::internal($target) && parent::copy($source, $target);
    }
    public function copyFromStorage(IStorage $sourceStorage, string $sourceInternalPath, string $targetInternalPath): bool {
        return !self::internal($targetInternalPath) && parent::copyFromStorage($sourceStorage, $sourceInternalPath, $targetInternalPath);
    }
    public function moveFromStorage(IStorage $sourceStorage, string $sourceInternalPath, string $targetInternalPath): bool {
        return !self::internal($targetInternalPath) && parent::moveFromStorage($sourceStorage, $sourceInternalPath, $targetInternalPath);
    }

    // The document's own go with it
    public function unlink(string $path): bool {
        if (self::internal($path) || !parent::unlink($path)) {
            return false;
        }
        foreach (self::SIDECARS as $end) {
            if (parent::file_exists($path . $end)) {
                parent::unlink($path . $end);
            }
        }
        return true;
    }
    public function rename(string $source, string $target): bool {
        if (self::internal($source) || self::internal($target) || !parent::rename($source, $target)) {
            return false;
        }
        foreach (self::SIDECARS as $end) {
            if (parent::file_exists($source . $end)) {
                parent::rename($source . $end, $target . $end);
            }
        }
        return true;
    }
}
