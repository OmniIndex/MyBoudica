<?php

namespace OCA\BoudicaCode\Listener;

use OCA\BoudicaCode\Service\ActivityLog;
use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\Files\Events\Node\BeforeNodeDeletedEvent;
use OCP\Files\Events\Node\BeforeNodeReadEvent;
use OCP\Files\Events\Node\NodeCopiedEvent;
use OCP\Files\Events\Node\NodeCreatedEvent;
use OCP\Files\Events\Node\NodeRenamedEvent;
use OCP\Files\Events\Node\NodeWrittenEvent;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\Node;
use Psr\Log\LoggerInterface;

/**
 * Activity log for files inside Boudica Code projects (2026-12-05, see
 * Service/ActivityLog.php): reads (file_download), new files, saves,
 * deletes, renames and copies, however they happen - Boudica Code, the
 * Files app, WebDAV, desktop or mobile sync. A project is a folder holding
 * .boudica_project.json; files outside projects are not recorded here.
 *
 * Each write records where it came from (X-Boudica-Origin: person / ai /
 * restore / backup / app / test_environment, else "other") and, for "ai",
 * the Boudica request ids (X-Boudica-Request) - the person's own words
 * stay in Boudica's prompt log, linked by those ids, not copied here.
 * Every row has the file's sha256 (files up to HASH_MAX) so a file found
 * elsewhere can be traced back.
 *
 * Whole projects (2026-12-06): renaming/moving or deleting a project folder
 * is project_rename / project_delete, also when it happens to a folder
 * above the project (each project inside is named). Reads of the project
 * file itself are not downloads: it only holds name, stack and id, and the
 * app reads it every time it lists or opens projects. Opening a project in
 * Boudica Code is recorded by ProjectImportController::opened().
 */
class FileActivityListener implements IEventListener {

    private const PROJECT_FILE = '.boudica_project.json';
    private const HASH_MAX = 64 * 1024 * 1024;
    private const PROJECTS_MAX = 200;

    /** folder path -> project folder path|null, for this request */
    private static array $projectOf = [];
    /** paths created in this request: the write that follows is "file_create" */
    private static array $created = [];
    /** copy targets in this request: recorded once, as file_copy (not also file_create) */
    private static array $copied = [];

    public function __construct(
        private ActivityLog $log,
        private LoggerInterface $logger,
    ) {
    }

    public function handle(Event $event): void {
        try {
            if ($event instanceof BeforeNodeReadEvent) {
                if (!ActivityLog::readsSuppressed() && $event->getNode()->getName() !== self::PROJECT_FILE) {
                    $this->fileEvent('file_download', $event->getNode(), false);
                }
            } elseif ($event instanceof NodeCreatedEvent) {
                $node = $event->getNode();
                if ($node instanceof File) {
                    self::$created[$node->getPath()] = true;
                }
            } elseif ($event instanceof NodeWrittenEvent) {
                $node = $event->getNode();
                if (isset(self::$copied[$node->getPath()])) {
                    unset(self::$copied[$node->getPath()], self::$created[$node->getPath()]);
                    return;
                }
                $kind = isset(self::$created[$node->getPath()]) ? 'file_create' : 'file_write';
                unset(self::$created[$node->getPath()]);
                $this->fileEvent($kind, $node, true);
            } elseif ($event instanceof BeforeNodeDeletedEvent) {
                $this->deleteEvent($event->getNode());
            } elseif ($event instanceof NodeRenamedEvent) {
                $this->renameEvent($event->getSource(), $event->getTarget());
            } elseif ($event instanceof NodeCopiedEvent) {
                self::$copied[$event->getTarget()->getPath()] = true;
                $this->moveEvent('file_copy', $event->getSource(), $event->getTarget());
            }
        } catch (\Throwable $ex) {
            // Never break the file action itself.
            $this->logger->warning('Boudica Code activity log: ' . $ex->getMessage(), ['app' => 'boudicacode']);
        }
    }

    private function fileEvent(string $kind, Node $node, bool $isWrite): void {
        if ($node instanceof Folder && $kind !== 'file_delete') {
            return;                         // folder reads/creates: their files are recorded
        }
        $where = $this->locate($node);
        if ($where === null) {
            return;
        }
        [$project, $rel] = $where;
        $detail = ['type' => $node instanceof Folder ? 'folder' : 'file'];
        if ($isWrite) {
            $detail['origin'] = $this->log->origin();
            $requests = $this->log->requests();
            if ($detail['origin'] === 'ai' && $requests) {
                $detail['requests'] = $requests;
            }
        }
        $this->log->record($kind, [
            'project' => $project,
            'path' => $rel,
            'bytes' => $this->size($node),
            'sha256' => $node instanceof File ? $this->hash($node) : null,
            'detail' => $detail,
        ]);
    }

    private function deleteEvent(Node $node): void {
        if (!($node instanceof Folder)) {
            $this->fileEvent('file_delete', $node, true);
            return;
        }
        $where = $this->locate($node);
        if ($where !== null && $where[1] !== '') {
            $this->fileEvent('file_delete', $node, true);      // a folder inside a project
            return;
        }
        // The project folder itself, or a folder holding projects.
        $projects = $where !== null ? [$node] : $this->projectsUnder($node);
        foreach ($projects as $project) {
            $this->log->record('project_delete', [
                'project' => $this->home($project->getPath()),
                'bytes' => $this->size($project),
                'detail' => array_filter([
                    'type' => 'folder',
                    'origin' => $this->log->origin(),
                    'with_folder' => $project === $node ? null : $this->home($node->getPath()),
                ], fn($v) => $v !== null),
            ]);
        }
    }

    private function renameEvent(Node $source, Node $target): void {
        if (!($target instanceof Folder)) {
            $this->moveEvent('file_rename', $source, $target);
            return;
        }
        $to = $this->locate($target);
        if ($to !== null && $to[1] !== '') {
            $this->moveEvent('file_rename', $source, $target);  // a folder moved within/into a project
            return;
        }
        // The project folder itself, or a folder holding projects; the
        // source no longer exists, so its old paths come from its path.
        $oldBase = $this->home($source->getPath());
        $newBase = $this->home($target->getPath());
        $projects = $to !== null ? [$target] : $this->projectsUnder($target);
        foreach ($projects as $project) {
            $now = $this->home($project->getPath());
            $before = $oldBase . substr($now, strlen($newBase));
            $this->log->record('project_rename', [
                'project' => $now,
                'bytes' => $this->size($project),
                'detail' => array_filter([
                    'type' => 'folder',
                    'origin' => $this->log->origin(),
                    'from' => $before,
                    'with_folder' => $project === $target ? null : $oldBase,
                ], fn($v) => $v !== null),
            ]);
        }
    }

    /** Project folders inside $folder (any depth, at most PROJECTS_MAX), from the file cache. */
    private function projectsUnder(Folder $folder): array {
        if (!preg_match('#^/[^/]+/files/#', $folder->getPath())) {
            return [];
        }
        $out = [];
        foreach ($folder->search(self::PROJECT_FILE) as $node) {
            if ($node instanceof File && $node->getName() === self::PROJECT_FILE) {
                $out[] = $node->getParent();
                if (count($out) >= self::PROJECTS_MAX) {
                    break;
                }
            }
        }
        return $out;
    }

    private function moveEvent(string $kind, Node $source, Node $target): void {
        $from = $this->locate($source);
        $to = $this->locate($target);
        if ($from === null && $to === null) {
            return;
        }
        // Into or out of a project counts too: name both ends.
        $detail = [
            'type' => $target instanceof Folder ? 'folder' : 'file',
            'origin' => $this->log->origin(),
            'from' => $from ? $from[0] . '/' . $from[1] : $this->home($source->getPath()),
            'from_project' => $from[0] ?? null,
        ];
        $this->log->record($kind, [
            'project' => $to[0] ?? ($from[0] ?? null),
            'path' => $to ? $to[1] : $this->home($target->getPath()),
            'bytes' => $this->size($target),
            'sha256' => $target instanceof File ? $this->hash($target) : null,
            'detail' => array_filter($detail, fn($v) => $v !== null),
        ]);
    }

    /** [project folder (relative to the person's home), path inside it] or null when not in a project. */
    private function locate(Node $node): ?array {
        $path = $node->getPath();           // /<uid>/files/...
        if (!preg_match('#^/[^/]+/files/#', $path)) {
            return null;                    // versions, trash, previews, app data
        }
        $folder = $node instanceof Folder ? $node : $node->getParent();
        $project = $this->projectFolder($folder);
        if ($project === null) {
            return null;
        }
        $projectHome = $this->home($project->getPath());
        $rel = $path === $project->getPath() ? '' : substr($path, strlen($project->getPath()) + 1);
        return [$projectHome, $rel];
    }

    private function projectFolder(Folder $folder): ?Folder {
        $chain = [];
        $found = null;
        $f = $folder;
        for ($depth = 0; $depth < 40; $depth++) {
            $p = $f->getPath();
            if (array_key_exists($p, self::$projectOf)) {
                $found = self::$projectOf[$p];
                break;
            }
            $chain[] = $p;
            if (!preg_match('#^/[^/]+/files(/|$)#', $p)) {
                break;
            }
            if ($f->nodeExists(self::PROJECT_FILE)) {
                $found = $f;
                break;
            }
            if (preg_match('#^/[^/]+/files$#', $p)) {
                break;                      // the person's home: no project above
            }
            $f = $f->getParent();
        }
        foreach ($chain as $p) {
            self::$projectOf[$p] = $found;
        }
        return $found;
    }

    private function home(string $path): string {
        return preg_replace('#^/[^/]+/files/?#', '', $path);
    }

    private function size(Node $node): ?int {
        try {
            return (int)$node->getSize();
        } catch (\Throwable) {
            return null;
        }
    }

    /** sha256 straight from storage (no read event, so no loop); null for very large files. */
    private function hash(File $file): ?string {
        try {
            if ($file->getSize() > self::HASH_MAX) {
                return null;
            }
            $h = $file->getStorage()->hash('sha256', $file->getInternalPath());
            return is_string($h) && preg_match('/^[0-9a-f]{64}$/', $h) ? $h : null;
        } catch (\Throwable) {
            return null;
        }
    }
}
