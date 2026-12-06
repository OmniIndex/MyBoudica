<?php

namespace OCA\BoudicaCode\Controller;

use OCA\BoudicaCode\Service\ActivityLog;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\JSONResponse;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\IRequest;
use OCP\IUserSession;
use ZipArchive;

/**
 * Bringing existing code into Boudica Code (step 2 of the 2026-12-03 "more
 * intuitive" work), and finding projects wherever they are.
 *
 *   POST /import-zip   a .zip (uploaded, or already in the person's files)
 *                      unpacked into a new project folder
 *   POST /open-folder  a folder already in the person's files becomes a
 *                      project (only .boudica_project.json is written; no
 *                      other file is touched)
 *   GET  /projects     every folder in the person's files that holds a
 *                      .boudica_project.json, at any depth (the project
 *                      switcher used to look only at the top level)
 *
 * Zip safety: an entry whose path would land outside the new folder
 * (absolute, "..", drive letters) refuses the whole zip; symbolic links are
 * never created; file count, size per file and total unpacked size are
 * capped while reading (declared sizes can lie), and a zip that goes over a
 * cap leaves nothing behind. Folders nobody edits (.git, node_modules,
 * virtual environments, caches) are left out and counted. Everything is
 * written through Nextcloud's Files API as the signed-in person, so quotas,
 * file locks, forbidden names and the file cache all apply as usual.
 *
 * Nothing here runs anything from the imported code.
 */
class ProjectImportController extends Controller {

    private const PROJECT_FILE = '.boudica_project.json';
    private const MAX_ZIP_BYTES = 200 * 1024 * 1024;
    private const MAX_FILES = 5000;
    private const MAX_FILE_BYTES = 50 * 1024 * 1024;
    private const MAX_TOTAL_BYTES = 500 * 1024 * 1024;
    private const MAX_LISTED_PROJECTS = 300;
    /** Folders left out of an import, and not looked into when opening a folder. */
    public const SKIP_DIRS = ['.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', 'venv',
        '.boudica_backups', '__MACOSX', '.mypy_cache', '.pytest_cache', '.tox', '.gradle'];
    public const SKIP_FILES = ['.DS_Store', 'Thumbs.db', 'desktop.ini'];

    /** Root files that say what a project is, strongest first. */
    private const MARKERS = [
        'CMakeLists.txt' => 'cpp',
        'pom.xml' => 'java',
        'build.gradle' => 'java',
        'build.gradle.kts' => 'java',
        'tsconfig.json' => 'typescript',
        'package.json' => 'nodejs',
        'pyproject.toml' => 'python',
        'setup.py' => 'python',
        'requirements.txt' => 'python',
    ];
    private const EXTENSIONS = [
        'py' => 'python',
        'ts' => 'typescript', 'tsx' => 'typescript',
        'js' => 'nodejs', 'mjs' => 'nodejs', 'cjs' => 'nodejs',
        'c' => 'cpp', 'cc' => 'cpp', 'cpp' => 'cpp', 'cxx' => 'cpp', 'h' => 'cpp', 'hpp' => 'cpp',
        'java' => 'java',
        'sh' => 'bash',
        'bat' => 'batch', 'cmd' => 'batch',
    ];

    private IRootFolder $rootFolder;
    private IUserSession $userSession;

    public function __construct(string $appName, IRequest $request, IRootFolder $rootFolder, IUserSession $userSession,
                                private ActivityLog $activity) {
        parent::__construct($appName, $request);
        $this->rootFolder = $rootFolder;
        $this->userSession = $userSession;
    }

    // ------------------------------------------------------------------ list

    /**
     * @NoAdminRequired
     */
    public function projects(): JSONResponse {
        $home = $this->home();
        if ($home === null) {
            return $this->fail('Not signed in.', 401);
        }
        $found = [];
        foreach ($home->search(self::PROJECT_FILE) as $node) {
            if (!($node instanceof File) || $node->getName() !== self::PROJECT_FILE) {
                continue;
            }
            $path = ltrim((string)$home->getRelativePath($node->getParent()->getPath()), '/');
            if ($path === '' || $this->hasSkippedSegment($path)) {
                continue;
            }
            $config = $this->readConfig($node);
            $found[] = [
                'path' => $path,
                'name' => is_string($config['name'] ?? null) && $config['name'] !== '' ? $config['name'] : basename($path),
                'stack' => is_string($config['stack'] ?? null) && $config['stack'] !== '' ? $config['stack'] : '?',
            ];
            if (count($found) >= self::MAX_LISTED_PROJECTS) {
                break;
            }
        }
        return new JSONResponse(['projects' => $found]);
    }

    // -------------------------------------------------------- project opened

    /**
     * Boudica Code opened a project (picked in the project bar, created,
     * imported, or restored on page load): one project_open row, so the
     * activity log shows when someone started working in it.
     *
     * @NoAdminRequired
     */
    public function opened(string $path = ''): JSONResponse {
        $home = $this->home();
        if ($home === null) {
            return $this->fail('Not signed in.', 401);
        }
        $path = trim(str_replace('\\', '/', $path), '/');
        if ($path === '' || !$this->safeRelative($path) || !$home->nodeExists($path)) {
            return $this->fail('No such project.', 404);
        }
        $folder = $home->get($path);
        if (!($folder instanceof Folder) || !$folder->nodeExists(self::PROJECT_FILE)) {
            return $this->fail('That folder is not a project.', 404);
        }
        $this->activity->record('project_open', ['project' => $path, 'detail' => ['origin' => 'person']]);
        return new JSONResponse(['ok' => true]);
    }

    // ----------------------------------------------------------- open folder

    /**
     * @NoAdminRequired
     */
    public function openFolder(string $path = ''): JSONResponse {
        $home = $this->home();
        if ($home === null) {
            return $this->fail('Not signed in.', 401);
        }
        $path = trim(str_replace('\\', '/', $path), '/');
        if ($path === '') {
            return $this->fail('Choose a folder inside your files, not the top level.');
        }
        if (!$this->safeRelative($path) || $this->hasSkippedSegment($path)) {
            return $this->fail('That folder can\'t be opened as a project.');
        }
        try {
            $folder = $home->get($path);
        } catch (NotFoundException $e) {
            return $this->fail('That folder no longer exists.', 404);
        }
        if (!($folder instanceof Folder)) {
            return $this->fail('Choose a folder, not a file.');
        }

        $paths = [];
        $truncated = false;
        $this->walk($folder, '', $paths, $truncated);
        $detected = $this->detectStack($paths);

        $config = [];
        $already = false;
        if ($folder->nodeExists(self::PROJECT_FILE)) {
            $node = $folder->get(self::PROJECT_FILE);
            if ($node instanceof File) {
                $config = $this->readConfig($node);
                $already = $config !== [];
            }
        }
        $changed = false;
        if (!is_string($config['name'] ?? null) || $config['name'] === '') {
            $config['name'] = $folder->getName();
            $changed = true;
        }
        if ((!is_string($config['stack'] ?? null) || $config['stack'] === '') && $detected !== null) {
            $config['stack'] = $detected;
            $changed = true;
        }
        if (!is_string($config['project_id'] ?? null) || strlen($config['project_id']) < 8) {
            $config['project_id'] = $this->uuid();
            $changed = true;
        }
        if (!$already) {
            $config['created'] = $config['created'] ?? gmdate('c');
            $config['imported'] = ['from' => 'folder', 'at' => gmdate('c')];
        }
        if ($changed || !$already) {
            try {
                $this->writeConfig($folder, $config);
            } catch (\Throwable $e) {
                return $this->fail('Couldn\'t write ' . self::PROJECT_FILE . ' in that folder (is it read-only?).', 403);
            }
        }

        $this->activity->record('project_open_folder', [
            'project' => $path,
            'detail' => ['files' => count(array_filter($paths, fn ($p) => $p !== self::PROJECT_FILE)),
                         'already_project' => $already],
        ]);
        return new JSONResponse([
            'projectRoot' => $path,
            'name' => $config['name'],
            'stack' => $config['stack'] ?? null,
            'files' => count(array_filter($paths, fn ($p) => $p !== self::PROJECT_FILE)),
            'filesCapped' => $truncated,
            'alreadyProject' => $already,
            'readme' => $this->findReadme($paths),
        ]);
    }

    // ------------------------------------------------------------ import zip

    /**
     * @NoAdminRequired
     * @param string $name - folder name for the new project
     * @param string $parent - where to put it ('' = top level)
     * @param string $source - a .zip already in the person's files; when
     *   empty, the uploaded file "zip" is used
     */
    public function importZip(string $name = '', string $parent = '', string $source = ''): JSONResponse {
        $home = $this->home();
        if ($home === null) {
            return $this->fail('Not signed in.', 401);
        }

        $safeName = trim((string)preg_replace('/[^A-Za-z0-9_-]+/', '-', $name), '-');
        if ($safeName === '') {
            return $this->fail('Give the project a name (letters, numbers, dashes).');
        }
        $parent = trim(str_replace('\\', '/', $parent), '/');
        if ($parent !== '' && (!$this->safeRelative($parent) || $this->hasSkippedSegment($parent))) {
            return $this->fail('That location can\'t be used.');
        }
        try {
            $parentFolder = $parent === '' ? $home : $home->get($parent);
        } catch (NotFoundException $e) {
            return $this->fail('The chosen location no longer exists.', 404);
        }
        if (!($parentFolder instanceof Folder)) {
            return $this->fail('The chosen location is not a folder.');
        }
        if ($parentFolder->nodeExists($safeName)) {
            return $this->fail("\"$safeName\" already exists there. Choose another name.", 409);
        }

        // The zip as a local file ZipArchive can open.
        $tmp = null;
        $zipPath = null;
        $sourceLabel = '';
        if ($source !== '') {
            $source = trim(str_replace('\\', '/', $source), '/');
            if (!$this->safeRelative($source)) {
                return $this->fail('That file can\'t be used.');
            }
            try {
                $zipNode = $home->get($source);
            } catch (NotFoundException $e) {
                return $this->fail('That .zip no longer exists.', 404);
            }
            if (!($zipNode instanceof File)) {
                return $this->fail('Choose a .zip file.');
            }
            if ($zipNode->getSize() > self::MAX_ZIP_BYTES) {
                return $this->fail('That .zip is larger than ' . $this->mb(self::MAX_ZIP_BYTES) . '.', 413);
            }
            $tmp = tempnam(sys_get_temp_dir(), 'boudicacode-import-');
            $in = $zipNode->fopen('r');
            $out = fopen($tmp, 'w');
            if ($in === false || $out === false) {
                @unlink($tmp);
                return $this->fail('Couldn\'t read that .zip.', 500);
            }
            stream_copy_to_stream($in, $out);
            fclose($in);
            fclose($out);
            $zipPath = $tmp;
            $sourceLabel = $zipNode->getName();
        } else {
            $upload = $this->request->getUploadedFile('zip');
            if (!is_array($upload) || ($upload['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK) {
                $code = is_array($upload) ? ($upload['error'] ?? UPLOAD_ERR_NO_FILE) : UPLOAD_ERR_NO_FILE;
                if ($code === UPLOAD_ERR_INI_SIZE || $code === UPLOAD_ERR_FORM_SIZE) {
                    return $this->fail('That .zip is larger than this server accepts.', 413);
                }
                return $this->fail('No .zip arrived. Try again.');
            }
            if (!is_uploaded_file($upload['tmp_name'])) {
                return $this->fail('No .zip arrived. Try again.');
            }
            if ((int)$upload['size'] > self::MAX_ZIP_BYTES) {
                return $this->fail('That .zip is larger than ' . $this->mb(self::MAX_ZIP_BYTES) . '.', 413);
            }
            $zipPath = $upload['tmp_name'];
            $sourceLabel = basename((string)($upload['name'] ?? 'upload.zip'));
        }

        try {
            return $this->unpack($zipPath, $parentFolder, $parent, $safeName, $sourceLabel);
        } finally {
            if ($tmp !== null) {
                @unlink($tmp);
            }
        }
    }

    private function unpack(string $zipPath, Folder $parentFolder, string $parent, string $safeName, string $sourceLabel): JSONResponse {
        $zipHash = (string)hash_file('sha256', $zipPath);    // activity log: the uploaded file's fingerprint
        $zipBytes = (int)filesize($zipPath);
        $zip = new ZipArchive();
        if ($zip->open($zipPath, ZipArchive::RDONLY) !== true) {
            return $this->fail('That file is not a .zip that can be opened.');
        }

        // 1. Plan: which entries, under which paths, nothing written yet.
        $entries = [];     // [index, relPath, declaredSize]
        $skipped = [];     // name => count
        $links = 0;
        for ($i = 0; $i < $zip->numFiles; $i++) {
            $stat = $zip->statIndex($i);
            if ($stat === false) {
                continue;
            }
            $raw = str_replace('\\', '/', (string)$stat['name']);
            if ($raw === '' || str_ends_with($raw, '/')) {
                continue; // folders are made as files need them
            }
            if (!mb_check_encoding($raw, 'UTF-8') || preg_match('/[\x00-\x1f\x7f]/', $raw)) {
                $zip->close();
                return $this->fail('The .zip has file names that can\'t be read. Nothing was imported.');
            }
            if (!$this->safeRelative($raw) || str_starts_with($raw, '/') || preg_match('#^[A-Za-z]:#', $raw)) {
                $zip->close();
                return $this->fail('The .zip has paths that point outside its own folder, so it was refused. Nothing was imported.');
            }
            $opsys = 0;
            $attr = 0;
            if ($zip->getExternalAttributesIndex($i, $opsys, $attr) && $opsys === ZipArchive::OPSYS_UNIX
                && ((($attr >> 16) & 0170000) === 0120000)) {
                $links++;
                continue;
            }
            $segments = explode('/', $raw);
            $skipName = null;
            foreach (array_slice($segments, 0, -1) as $seg) {
                if (in_array($seg, self::SKIP_DIRS, true)) {
                    $skipName = $seg;
                    break;
                }
            }
            if ($skipName === null && in_array(end($segments), self::SKIP_FILES, true)) {
                $skipName = end($segments);
            }
            if ($skipName !== null) {
                $skipped[$skipName] = ($skipped[$skipName] ?? 0) + 1;
                continue;
            }
            $entries[] = [$i, $raw, (int)$stat['size']];
        }

        if ($entries === []) {
            $zip->close();
            return $this->fail('There are no files in that .zip to import.');
        }
        if (count($entries) > self::MAX_FILES) {
            $zip->close();
            return $this->fail('The .zip has ' . count($entries) . ' files; at most ' . self::MAX_FILES . ' can be imported.', 413);
        }
        $declared = array_sum(array_column($entries, 2));
        if ($declared > self::MAX_TOTAL_BYTES) {
            $zip->close();
            return $this->fail('Unpacked, the .zip would be ' . $this->mb($declared) . '; at most ' . $this->mb(self::MAX_TOTAL_BYTES) . ' can be imported.', 413);
        }

        // A zip made of one folder ("myapp-main/...") imports that folder's contents.
        $stripped = null;
        $first = explode('/', $entries[0][1])[0];
        $allUnder = true;
        foreach ($entries as $e) {
            if (!str_starts_with($e[1], $first . '/')) {
                $allUnder = false;
                break;
            }
        }
        if ($allUnder) {
            $stripped = $first;
            foreach ($entries as $k => $e) {
                $entries[$k][1] = substr($e[1], strlen($first) + 1);
            }
        }

        // 2. Write.
        try {
            $target = $parentFolder->newFolder($safeName);
        } catch (\Throwable $e) {
            $zip->close();
            return $this->fail('Couldn\'t create the project folder there (is it read-only?).', 403);
        }

        $made = ['' => $target];
        $written = 0;
        $total = 0;
        $failed = [];
        $paths = [];
        foreach ($entries as [$index, $rel, $size]) {
            $stream = $zip->getStream($zip->getNameIndex($index));
            if ($stream === false) {
                $failed[] = $rel;
                continue;
            }
            $content = '';
            while (!feof($stream)) {
                $chunk = fread($stream, 1 << 20);
                if ($chunk === false) {
                    break;
                }
                $content .= $chunk;
                if (strlen($content) > self::MAX_FILE_BYTES || $total + strlen($content) > self::MAX_TOTAL_BYTES) {
                    fclose($stream);
                    $zip->close();
                    $this->removeQuietly($target);
                    return $this->fail(strlen($content) > self::MAX_FILE_BYTES
                        ? "$rel is larger than " . $this->mb(self::MAX_FILE_BYTES) . ' unpacked. Nothing was imported.'
                        : 'Unpacked, the .zip is larger than ' . $this->mb(self::MAX_TOTAL_BYTES) . '. Nothing was imported.', 413);
                }
            }
            fclose($stream);
            $total += strlen($content);

            try {
                $dir = $this->ensureDir($made, dirname($rel) === '.' ? '' : dirname($rel));
                $dir->newFile(basename($rel), $content);
                $written++;
                $paths[] = $rel;
            } catch (\Throwable $e) {
                $failed[] = $rel;
            }
        }
        $zip->close();

        if ($written === 0) {
            $this->removeQuietly($target);
            return $this->fail('None of the files in the .zip could be written. Nothing was imported.', 500);
        }

        // 3. The project file: the zip's own (an exported Boudica Code
        // project) keeps its name and stack, but an import is a copy, so it
        // gets its own project id (and with it its own memory).
        $config = [];
        if (in_array(self::PROJECT_FILE, $paths, true)) {
            $node = $target->get(self::PROJECT_FILE);
            if ($node instanceof File) {
                $config = $this->readConfig($node);
            }
        }
        $config['name'] = is_string($config['name'] ?? null) && $config['name'] !== '' ? $config['name'] : $safeName;
        if (!is_string($config['stack'] ?? null) || $config['stack'] === '') {
            $stack = $this->detectStack($paths);
            if ($stack !== null) {
                $config['stack'] = $stack;
            } else {
                unset($config['stack']);
            }
        }
        $config['project_id'] = $this->uuid();
        $config['created'] = $config['created'] ?? gmdate('c');
        $config['imported'] = ['from' => 'zip', 'file' => $sourceLabel, 'at' => gmdate('c')];
        try {
            $this->writeConfig($target, $config);
        } catch (\Throwable $e) {
            // The files are there; without the project file the switcher
            // won't list it, so say so rather than pretending it worked.
            return $this->fail('The files were unpacked but ' . self::PROJECT_FILE . ' couldn\'t be written.', 500);
        }

        $codeFiles = array_values(array_filter($paths, fn ($p) => $p !== self::PROJECT_FILE));
        $this->activity->record('project_import', [
            'project' => $parent === '' ? $safeName : "$parent/$safeName",
            'path' => $sourceLabel, 'bytes' => $zipBytes, 'sha256' => $zipHash,
            'detail' => ['files' => count($codeFiles), 'unpacked_bytes' => $total, 'failed' => count($failed)],
        ]);
        return new JSONResponse([
            'projectRoot' => $parent === '' ? $safeName : "$parent/$safeName",
            'name' => $config['name'],
            'stack' => $config['stack'] ?? null,
            'files' => count($codeFiles),
            'bytes' => $total,
            'skipped' => $skipped,
            'links' => $links,
            'failed' => array_slice($failed, 0, 20),
            'failedCount' => count($failed),
            'stripped' => $stripped,
            'readme' => $this->findReadme($codeFiles),
        ]);
    }

    // --------------------------------------------------------------- helpers

    private function home(): ?Folder {
        $user = $this->userSession->getUser();
        return $user === null ? null : $this->rootFolder->getUserFolder($user->getUID());
    }

    private function fail(string $message, int $status = 400): JSONResponse {
        return new JSONResponse(['error' => $message], $status);
    }

    /** No empty, "." or ".." segments; a relative path that stays where it is. */
    private function safeRelative(string $path): bool {
        if ($path === '' || str_starts_with($path, '/')) {
            return false;
        }
        foreach (explode('/', $path) as $seg) {
            if ($seg === '' || $seg === '.' || $seg === '..' || strlen($seg) > 255) {
                return false;
            }
        }
        return true;
    }

    private function hasSkippedSegment(string $path): bool {
        foreach (explode('/', $path) as $seg) {
            if (in_array($seg, self::SKIP_DIRS, true)) {
                return true;
            }
        }
        return false;
    }

    private function ensureDir(array &$made, string $rel): Folder {
        if (isset($made[$rel])) {
            return $made[$rel];
        }
        $parentRel = dirname($rel) === '.' ? '' : dirname($rel);
        $parent = $this->ensureDir($made, $parentRel);
        $name = basename($rel);
        $node = $parent->nodeExists($name) ? $parent->get($name) : $parent->newFolder($name);
        if (!($node instanceof Folder)) {
            throw new \RuntimeException("$rel is a file and a folder in the zip");
        }
        return $made[$rel] = $node;
    }

    /** Relative paths of the files under $folder, skipping SKIP_DIRS, at most MAX_FILES. */
    private function walk(Folder $folder, string $prefix, array &$paths, bool &$truncated): void {
        foreach ($folder->getDirectoryListing() as $node) {
            if (count($paths) >= self::MAX_FILES) {
                $truncated = true;
                return;
            }
            $rel = $prefix === '' ? $node->getName() : $prefix . '/' . $node->getName();
            if ($node instanceof Folder) {
                if (!in_array($node->getName(), self::SKIP_DIRS, true)) {
                    $this->walk($node, $rel, $paths, $truncated);
                }
            } elseif (!in_array($node->getName(), self::SKIP_FILES, true)) {
                $paths[] = $rel;
            }
        }
    }

    /**
     * A marker file nearest the top decides (CMakeLists.txt, package.json,
     * ...; root or one folder down); else the most common code extension;
     * null when there is no code to go by.
     */
    private function detectStack(array $paths): ?string {
        $best = null;
        $bestRank = PHP_INT_MAX;
        $markerOrder = array_keys(self::MARKERS);
        $counts = [];
        foreach ($paths as $p) {
            $depth = substr_count($p, '/');
            $base = basename($p);
            if ($depth <= 1 && isset(self::MARKERS[$base])) {
                $rank = $depth * 100 + array_search($base, $markerOrder, true);
                if ($rank < $bestRank) {
                    $bestRank = $rank;
                    $best = self::MARKERS[$base];
                }
            }
            $ext = strtolower(pathinfo($p, PATHINFO_EXTENSION));
            if (isset(self::EXTENSIONS[$ext])) {
                $stack = self::EXTENSIONS[$ext];
                $counts[$stack] = ($counts[$stack] ?? 0) + 1;
            }
        }
        if ($best !== null) {
            return $best;
        }
        if ($counts === []) {
            return null;
        }
        arsort($counts);
        return (string)array_key_first($counts);
    }

    private function findReadme(array $paths): ?string {
        foreach ($paths as $p) {
            if (!str_contains($p, '/') && preg_match('/^readme(\.(md|markdown|txt|rst))?$/i', $p)) {
                return $p;
            }
        }
        return null;
    }

    private function readConfig(File $node): array {
        try {
            if ($node->getSize() > 65536) {
                return [];
            }
            $config = json_decode($node->getContent(), true);
            return is_array($config) ? $config : [];
        } catch (\Throwable $e) {
            return [];
        }
    }

    private function writeConfig(Folder $folder, array $config): void {
        ActivityLog::withOrigin('app', fn () => $this->putConfig($folder, $config));
    }

    private function putConfig(Folder $folder, array $config): void {
        $json = json_encode($config, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
        if ($folder->nodeExists(self::PROJECT_FILE)) {
            $node = $folder->get(self::PROJECT_FILE);
            if ($node instanceof File) {
                $node->putContent($json);
                return;
            }
            throw new \RuntimeException('project file is a folder');
        }
        $folder->newFile(self::PROJECT_FILE, $json);
    }

    private function removeQuietly(Folder $folder): void {
        try {
            $folder->delete();
        } catch (\Throwable $e) {
            // best effort: the caller reports the import as failed either way
        }
    }

    private function uuid(): string {
        $b = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }

    private function mb(int $bytes): string {
        return round($bytes / 1048576) . ' MB';
    }
}
