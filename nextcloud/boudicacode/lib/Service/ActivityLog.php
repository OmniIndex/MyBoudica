<?php

namespace OCA\BoudicaCode\Service;

use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\Http\Client\IClientService;
use OCP\IAppConfig;
use OCP\IConfig;
use OCP\IDBConnection;
use OCP\IRequest;
use OCP\IUserSession;
use Psr\Log\LoggerInterface;

/**
 * Boudica Code activity log (2026-12-05): who moved which project data,
 * when, so an admin can find where data left the box. Events are kept in
 * this Nextcloud's own table (boudicacode_activity_queue) the moment they
 * happen, then sent in batches by the SendActivity background job to
 * Boudica (POST /api/boudica/code_audit/ingest), which stores them append
 * only and hash chained (boudica_slm src/code_audit.hpp). Recording never
 * fails the action being recorded.
 *
 * App config (occ config:app:set boudicacode ...):
 *   audit_token  BOUDICA_AUDIT_TOKEN of the Boudica box (sensitive). Unset =
 *                events wait in the queue until it is set.
 *   audit_url    default http://web/api/boudica/code_audit/ingest
 *   audit_instance  name for this Nextcloud in the log (default: its host).
 */
class ActivityLog {

    public const QUEUE_TABLE = 'boudicacode_activity_queue';
    private const QUEUE_MAX = 200000;           // oldest dropped (and counted) past this
    private const BATCH = 500;
    public const ORIGINS = ['person', 'ai', 'restore', 'backup', 'app', 'test_environment'];

    /** Reads made while the app packs a project itself are covered by one summary event. */
    private static int $readsSuppressed = 0;
    /** Origin of writes the app makes itself on the server (withOrigin), over any request header. */
    private static ?string $originOverride = null;

    public function __construct(
        private IDBConnection $db,
        private IRequest $request,
        private IUserSession $userSession,
        private IAppConfig $appConfig,
        private IConfig $config,
        private IClientService $clients,
        private LoggerInterface $logger,
    ) {
    }

    public static function withoutReads(callable $fn) {
        self::$readsSuppressed++;
        try {
            return $fn();
        } finally {
            self::$readsSuppressed--;
        }
    }

    /** Runs $fn with the app's own server-side writes marked as $origin (e.g. 'app'). */
    public static function withOrigin(string $origin, callable $fn) {
        $before = self::$originOverride;
        self::$originOverride = $origin;
        try {
            return $fn();
        } finally {
            self::$originOverride = $before;
        }
    }

    public static function readsSuppressed(): bool {
        return self::$readsSuppressed > 0;
    }

    /** Where a write says it came from: X-Boudica-Origin from Boudica Code, else "other" (Files app, desktop sync, ...). */
    public function origin(): string {
        if (self::$originOverride !== null) {
            return self::$originOverride;
        }
        $o = strtolower(trim((string)$this->request->getHeader('X-Boudica-Origin')));
        return in_array($o, self::ORIGINS, true) ? $o : 'other';
    }

    /** Boudica request ids an AI change came from (X-Boudica-Request, checked). */
    public function requests(): array {
        $out = [];
        foreach (explode(',', (string)$this->request->getHeader('X-Boudica-Request')) as $r) {
            $r = trim($r);
            if (preg_match('/^[A-Za-z0-9-]{1,64}$/', $r)) {
                $out[] = $r;
            }
        }
        return array_slice(array_values(array_unique($out)), 0, 20);
    }

    /** How the request reached Nextcloud (for an investigator; not a security decision). */
    private function via(): string {
        $ua = (string)$this->request->getHeader('User-Agent');
        $uri = (string)($this->request->getRequestUri() ?? '');
        if (stripos($ua, 'mirall') !== false || stripos($ua, 'Nextcloud-desktop') !== false) {
            return 'desktop_sync';
        }
        if (stripos($ua, 'Nextcloud-android') !== false || stripos($ua, 'Nextcloud-iOS') !== false) {
            return 'mobile_app';
        }
        if (str_contains($uri, '/apps/boudicacode/')) {
            return 'boudicacode';
        }
        if (str_contains($uri, '/public.php') || str_contains($uri, '/s/')) {
            return 'public_link';
        }
        if (str_contains($uri, '/remote.php/')) {
            return 'webdav';
        }
        return PHP_SAPI === 'cli' ? 'server' : 'web';
    }

    /**
     * Queues one event. $f: project, path, sha256, bytes, detail (array),
     * actor (default: the signed-in person, else "public-link"/"system").
     */
    public function record(string $event, array $f = []): void {
        try {
            $user = $this->userSession->getUser();
            $actor = $f['actor'] ?? ($user ? $user->getUID() : (PHP_SAPI === 'cli' ? 'system' : 'public-link'));
            $detail = $f['detail'] ?? [];
            $detail['via'] = $detail['via'] ?? $this->via();
            $ua = substr((string)$this->request->getHeader('User-Agent'), 0, 200);
            if ($ua !== '') {
                $detail['user_agent'] = $ua;
            }
            $t = microtime(true);
            $e = array_filter([
                'event' => $event,
                'actor' => $actor,
                'project' => $f['project'] ?? null,
                'path' => $f['path'] ?? null,
                'sha256' => $f['sha256'] ?? null,
                'bytes' => isset($f['bytes']) ? (int)$f['bytes'] : null,
                'client_ip' => PHP_SAPI === 'cli' ? null : $this->request->getRemoteAddress(),
                'ts' => gmdate('Y-m-d\TH:i:s', (int)$t) . sprintf('.%03d+00:00', (int)(($t - floor($t)) * 1000)),
                'detail' => $detail,
            ], fn($v) => $v !== null && $v !== '');
            $q = $this->db->getQueryBuilder();
            $q->insert(self::QUEUE_TABLE)
                ->values([
                    'payload' => $q->createNamedParameter(json_encode($e, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE)),
                    'created_at' => $q->createNamedParameter(time()),
                ])
                ->executeStatement();
        } catch (\Throwable $ex) {
            $this->logger->error('Boudica Code activity log: event not queued: ' . $ex->getMessage(),
                ['app' => 'boudicacode', 'event' => $event]);
        }
    }

    /** Sends queued events to Boudica (background job). Returns how many were delivered. */
    public function flush(int $maxBatches = 20): int {
        $token = $this->appConfig->getValueString('boudicacode', 'audit_token', '');
        if (strlen($token) < 32) {
            return 0;                       // not set up yet: events wait
        }
        $url = $this->appConfig->getValueString('boudicacode', 'audit_url', 'http://web/api/boudica/code_audit/ingest');
        $this->trimQueue();
        $sent = 0;
        $client = $this->clients->newClient();
        for ($b = 0; $b < $maxBatches; $b++) {
            $q = $this->db->getQueryBuilder();
            $rows = $q->select('id', 'payload')->from(self::QUEUE_TABLE)
                ->orderBy('id', 'ASC')->setMaxResults(self::BATCH)
                ->executeQuery()->fetchAll();
            if (!$rows) {
                break;
            }
            $events = [];
            foreach ($rows as $r) {
                $ev = json_decode($r['payload'], true);
                if (is_array($ev)) {
                    $events[] = $ev;
                }
            }
            $status = 0;
            $body = '';
            try {
                $res = $client->post($url, [
                    'json' => ['events' => $events],
                    'headers' => ['X-Boudica-Audit-Token' => $token, 'X-Boudica-Instance' => $this->instance()],
                    'timeout' => 30,
                    'http_errors' => false,
                    'nextcloud' => ['allow_local_address' => true],   // Boudica is on the private network
                ]);
                $status = $res->getStatusCode();
                $body = substr((string)$res->getBody(), 0, 300);
            } catch (\Throwable $ex) {
                $body = $ex->getMessage();
            }
            if ($status === 200) {
                $this->deleteRows(array_column($rows, 'id'));
                $sent += count($rows);
                continue;
            }
            if ($status === 400) {
                // Refused as malformed: a retry can't help and would block the
                // rest. Dropped, and a log_gap event says how many.
                $this->logger->error('Boudica Code activity log: Boudica refused a batch: ' . $body, ['app' => 'boudicacode']);
                $this->deleteRows(array_column($rows, 'id'));
                $this->record('log_gap', ['actor' => 'system', 'detail' => ['dropped' => count($rows), 'why' => 'refused: ' . $body]]);
                continue;
            }
            $this->logger->warning("Boudica Code activity log: not delivered ($status): $body", ['app' => 'boudicacode']);
            break;                          // try again next run
        }
        return $sent;
    }

    private function instance(): string {
        $name = $this->appConfig->getValueString('boudicacode', 'audit_instance', '');
        if ($name === '') {
            $name = (string)(parse_url($this->config->getSystemValueString('overwrite.cli.url', ''), PHP_URL_HOST) ?: '');
        }
        if ($name === '') {
            $name = $this->config->getSystemValueString('instanceid', 'unnamed');
        }
        return $name;
    }

    private function deleteRows(array $ids): void {
        foreach (array_chunk($ids, 500) as $chunk) {
            $q = $this->db->getQueryBuilder();
            $q->delete(self::QUEUE_TABLE)
                ->where($q->expr()->in('id', $q->createNamedParameter($chunk, IQueryBuilder::PARAM_INT_ARRAY)))
                ->executeStatement();
        }
    }

    /** Keeps the queue bounded while Boudica can't be reached: oldest dropped, counted in a log_gap event. */
    private function trimQueue(): void {
        $q = $this->db->getQueryBuilder();
        $count = (int)$q->select($q->func()->count('*'))->from(self::QUEUE_TABLE)->executeQuery()->fetchOne();
        if ($count <= self::QUEUE_MAX) {
            return;
        }
        $over = $count - self::QUEUE_MAX;
        $q = $this->db->getQueryBuilder();
        $ids = $q->select('id')->from(self::QUEUE_TABLE)->orderBy('id', 'ASC')->setMaxResults($over)
            ->executeQuery()->fetchAll(\PDO::FETCH_COLUMN);
        $this->deleteRows($ids);
        $this->record('log_gap', ['actor' => 'system', 'detail' => ['dropped' => count($ids), 'why' => 'queue full']]);
    }
}

