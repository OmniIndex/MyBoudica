<?php

namespace OCA\BoudicaCode\Controller;

use OCA\BoudicaCode\Service\ActivityLog;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Http\StreamResponse;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\IRequest;
use OCP\IUserSession;

/**
 * GET /project-archive?path=<project folder> (2026-12-04): the project as a
 * gzipped tar, for copying it into the person's test environment (the
 * Boudica Code runner, boudica_slm product_templates/multiuser/runner). The
 * browser sends it on to /api/boudica/runner/files_in, so each hop keeps its
 * own sign-in: the Nextcloud session here, the verified Boudica user there.
 *
 * Only the signed-in person's own files, read through the Files API. The
 * same folders an import leaves out are left out here (.git, node_modules,
 * .boudica_backups, ...). Caps (number of files, total size, size per file)
 * refuse the whole project rather than sending part of it: a test run
 * against half a project would mislead. The archive is written to a
 * temporary file while reading, so a large project is never held in memory.
 */
class ProjectArchiveController extends Controller {

    private const MAX_FILES = 5000;
    private const MAX_FILE_BYTES = 50 * 1024 * 1024;
    /** Unpacked; the runner takes at most 100 MB packed (RUNNER_MAX_UPLOAD_MB). */
    private const MAX_TOTAL_BYTES = 90 * 1024 * 1024;

    private IRootFolder $rootFolder;
    private IUserSession $userSession;

    public function __construct(string $appName, IRequest $request, IRootFolder $rootFolder, IUserSession $userSession,
                                private ActivityLog $activity) {
        parent::__construct($appName, $request);
        $this->rootFolder = $rootFolder;
        $this->userSession = $userSession;
    }

    /**
     * @NoAdminRequired
     */
    public function archive(string $path = ''): Response {
        $user = $this->userSession->getUser();
        if ($user === null) {
            return new JSONResponse(['error' => 'Sign in first.'], Http::STATUS_UNAUTHORIZED);
        }
        $path = trim($path, '/');
        if ($path === '' || str_contains($path, '..')) {
            return new JSONResponse(['error' => 'Open a project first.'], Http::STATUS_BAD_REQUEST);
        }
        try {
            $folder = $this->rootFolder->getUserFolder($user->getUID())->get($path);
        } catch (NotFoundException $e) {
            return new JSONResponse(['error' => 'Project folder not found.'], Http::STATUS_NOT_FOUND);
        }
        if (!($folder instanceof Folder)) {
            return new JSONResponse(['error' => 'Project folder not found.'], Http::STATUS_NOT_FOUND);
        }

        // Count first (cheap: sizes come from the file cache), so a project
        // over a cap is refused before anything is read.
        $entries = [];
        $stats = ['files' => 0, 'bytes' => 0, 'skipped' => 0];
        $refusal = $this->collect($folder, '', $entries, $stats);
        if ($refusal !== null) {
            return new JSONResponse(['error' => $refusal], Http::STATUS_REQUEST_ENTITY_TOO_LARGE);
        }

        $out = tmpfile();
        $gz = deflate_init(ZLIB_ENCODING_GZIP, ['level' => 6]);
        $write = function (string $data, int $flush = ZLIB_NO_FLUSH) use ($out, $gz): void {
            $packed = deflate_add($gz, $data, $flush);
            if ($packed !== '') {
                fwrite($out, $packed);
            }
        };
        // One project_archive event covers every file read here (activity log).
        ActivityLog::withoutReads(function () use ($entries, $write) {
        foreach ($entries as [$name, $node]) {
            if ($node instanceof Folder) {
                $write(self::header($name . '/', 0, '5', $node->getMTime(), 0755));
                continue;
            }
            $size = $node->getSize();
            $write(self::header($name, $size, '0', $node->getMTime(), 0644));
            $in = $node->fopen('r');
            $sent = 0;
            while ($in && $sent < $size && !feof($in)) {
                $chunk = fread($in, min(1 << 20, $size - $sent));
                if ($chunk === false || $chunk === '') {
                    break;
                }
                $write($chunk);
                $sent += strlen($chunk);
            }
            if ($in) {
                fclose($in);
            }
            if ($sent < $size) {
                // Changed or unreadable while packing: pad so the archive stays well formed.
                $write(str_repeat("\0", $size - $sent));
            }
            $pad = (512 - $size % 512) % 512;
            if ($pad) {
                $write(str_repeat("\0", $pad));
            }
        }
        });
        $write(str_repeat("\0", 1024), ZLIB_FINISH);   // end of archive
        rewind($out);
        $hash = hash_init('sha256');
        hash_update_stream($hash, $out);
        $packed = ftell($out);
        rewind($out);
        $this->activity->record('project_archive', [
            'project' => $path, 'bytes' => $packed, 'sha256' => hash_final($hash),
            'detail' => ['files' => $stats['files'], 'skipped' => $stats['skipped'], 'to' => 'test_environment'],
        ]);

        $response = new StreamResponse($out, Http::STATUS_OK, [
            'Content-Type' => 'application/gzip',
            'Cache-Control' => 'no-store',
            'X-Files' => (string)$stats['files'],
            'X-Skipped' => (string)$stats['skipped'],
        ]);
        return $response;
    }

    /** Walks the project; returns a refusal message when a cap is passed. */
    private function collect(Folder $folder, string $prefix, array &$entries, array &$stats): ?string {
        foreach ($folder->getDirectoryListing() as $node) {
            $name = $node->getName();
            $rel = $prefix === '' ? $name : "$prefix/$name";
            if ($node instanceof Folder) {
                if (in_array($name, ProjectImportController::SKIP_DIRS, true)) {
                    $stats['skipped']++;
                    continue;
                }
                if (!self::fits($rel . '/')) {
                    return "A path in this project is too long to copy in: $rel";
                }
                $entries[] = [$rel, $node];
                $refusal = $this->collect($node, $rel, $entries, $stats);
                if ($refusal !== null) {
                    return $refusal;
                }
            } elseif ($node instanceof File) {
                if (in_array($name, ProjectImportController::SKIP_FILES, true)) {
                    $stats['skipped']++;
                    continue;
                }
                if (!self::fits($rel)) {
                    return "A path in this project is too long to copy in: $rel";
                }
                $size = $node->getSize();
                if ($size > self::MAX_FILE_BYTES) {
                    return sprintf('%s is larger than %d MB, too large to copy into a test environment.', $rel, self::MAX_FILE_BYTES >> 20);
                }
                $stats['files']++;
                $stats['bytes'] += $size;
                if ($stats['files'] > self::MAX_FILES) {
                    return sprintf('This project has more than %d files, too many to copy into a test environment.', self::MAX_FILES);
                }
                if ($stats['bytes'] > self::MAX_TOTAL_BYTES) {
                    return sprintf('This project is larger than %d MB, too large to copy into a test environment.', self::MAX_TOTAL_BYTES >> 20);
                }
                $entries[] = [$rel, $node];
            }
        }
        return null;
    }

    /** A ustar name: up to 100 bytes, or a prefix of up to 155 + "/" + up to 100. */
    private static function split(string $name): ?array {
        if (strlen($name) <= 100) {
            return ['', $name];
        }
        $cut = strrpos(substr($name, 0, 156), '/');
        while ($cut !== false && $cut > 0) {
            $tail = substr($name, $cut + 1);
            if ($tail !== '' && strlen($tail) <= 100) {
                return [substr($name, 0, $cut), $tail];
            }
            $cut = strrpos(substr($name, 0, $cut), '/');
        }
        return null;
    }

    private static function fits(string $name): bool {
        return self::split($name) !== null;
    }

    private static function header(string $name, int $size, string $type, int $mtime, int $mode): string {
        [$prefix, $short] = self::split($name);
        $h = str_pad($short, 100, "\0")
            . sprintf('%07o', $mode) . "\0"
            . sprintf('%07o', 1000) . "\0"
            . sprintf('%07o', 1000) . "\0"
            . sprintf('%011o', $size) . "\0"
            . sprintf('%011o', max(0, $mtime)) . "\0"
            . '        '                       // checksum, counted as spaces
            . $type
            . str_repeat("\0", 100)            // link name
            . "ustar\0" . '00'
            . str_pad('dev', 32, "\0")
            . str_pad('dev', 32, "\0")
            . str_repeat("\0", 16)             // device numbers
            . str_pad($prefix, 155, "\0");
        $h = str_pad($h, 512, "\0");
        $sum = 0;
        for ($i = 0; $i < 512; $i++) {
            $sum += ord($h[$i]);
        }
        return substr_replace($h, sprintf('%06o', $sum) . "\0 ", 148, 8);
    }
}
