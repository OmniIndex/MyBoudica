<?php

namespace OCA\BoudicaCrypt\Service;

use OCP\Encryption\Exceptions\GenericEncryptionException;
use OCP\IAppConfig;
use Psr\Log\LoggerInterface;

/**
 * Talks to the Boudica key service (boudica_slm src/file_keys_server.cpp)
 * over this Nextcloud's own Unix socket: one JSON object per line each way.
 *
 * Unlocked file keys are kept only for the current request (a PHP array
 * that dies with it); nothing is written to disk or shared memory.
 *
 * App config (occ config:app:set boudicacrypt ...):
 *   token   this Nextcloud's token (sensitive), from boudica_keys --add-instance
 *   socket  default /var/run/boudica/keys/keys.sock
 */
class KeyClient {

    private const DEFAULT_SOCKET = '/var/run/boudica/keys/keys.sock';
    private const UNAVAILABLE = 'File keys are not available right now. Please try again in a moment; if it keeps happening, tell your administrator.';

    /** @var resource|null */
    private static $conn = null;
    /** sha256(domain|wrapped) -> file key, this request only */
    private static array $cache = [];

    public function __construct(
        private IAppConfig $appConfig,
        private LoggerInterface $logger,
    ) {
    }

    /** @return array{key: string, wrapped: string, v: int} a new file key, plain and wrapped */
    public function newKey(string $domain, string $pathHint): array {
        $r = $this->call(['op' => 'new_key', 'domain' => $domain, 'path' => $this->hint($pathHint)]);
        $key = base64_decode((string)($r['key'] ?? ''), true);
        if (!is_string($key) || strlen($key) !== 32 || !is_string($r['wrapped'] ?? null)) {
            throw $this->unavailable('key service sent an unexpected answer to new_key');
        }
        self::$cache[hash('sha256', $domain . '|' . $r['wrapped'])] = $key;
        return ['key' => $key, 'wrapped' => $r['wrapped'], 'v' => (int)($r['v'] ?? 0)];
    }

    public function unwrap(string $domain, string $wrapped, string $pathHint): string {
        $id = hash('sha256', $domain . '|' . $wrapped);
        if (isset(self::$cache[$id])) {
            return self::$cache[$id];
        }
        $r = $this->call(['op' => 'unwrap', 'domain' => $domain, 'wrapped' => $wrapped, 'path' => $this->hint($pathHint)]);
        $key = base64_decode((string)($r['key'] ?? ''), true);
        if (!is_string($key) || strlen($key) !== 32) {
            throw $this->unavailable('key service sent an unexpected answer to unwrap');
        }
        return self::$cache[$id] = $key;
    }

    /**
     * Box key rotation: the same file key locked again with the current
     * box-key version. The service never sends the file key back for this.
     * @return array{wrapped: string, v: int, from: int}
     */
    public function rewrap(string $domain, string $wrapped, string $pathHint): array {
        $r = $this->call(['op' => 'rewrap', 'domain' => $domain, 'wrapped' => $wrapped, 'path' => $this->hint($pathHint)]);
        if (!is_string($r['wrapped'] ?? null) || !is_int($r['v'] ?? null) || !is_int($r['from'] ?? null)) {
            throw $this->unavailable('key service sent an unexpected answer to rewrap');
        }
        return ['wrapped' => $r['wrapped'], 'v' => $r['v'], 'from' => $r['from']];
    }

    /** Box-key version a wrapped key was locked with (read from its header, no key needed), 0 if unreadable. */
    public static function versionOf(string $wrapped): int {
        $b = base64_decode($wrapped, true);
        if (!is_string($b) || strlen($b) < 5 || ord($b[0]) !== 1) {
            return 0;
        }
        return unpack('N', substr($b, 1, 4))[1];
    }

    /** True when the key service answers this Nextcloud's token. */
    public function health(): array {
        return $this->call(['op' => 'health']);
    }

    private function call(array $req): array {
        $token = $this->appConfig->getValueString('boudicacrypt', 'token', '');
        if (strlen($token) < 32) {
            throw $this->unavailable('boudicacrypt token is not set');
        }
        $req['token'] = $token;
        $line = json_encode($req, JSON_UNESCAPED_SLASHES) . "\n";
        for ($attempt = 0; $attempt < 2; $attempt++) {
            $c = $this->connection();
            if (@fwrite($c, $line) === strlen($line)) {
                $answer = fgets($c, 65536);
                if ($answer !== false) {
                    $r = json_decode($answer, true);
                    if (!is_array($r) || ($r['ok'] ?? false) !== true) {
                        // Refused: the service records why; nothing more is said here.
                        throw $this->unavailable('key service refused ' . ($req['op'] ?? '?'));
                    }
                    return $r;
                }
            }
            $this->drop();                  // stale connection (service restarted): one retry
        }
        throw $this->unavailable('key service did not answer');
    }

    /** @return resource */
    private function connection() {
        if (is_resource(self::$conn)) {
            return self::$conn;
        }
        $path = $this->appConfig->getValueString('boudicacrypt', 'socket', self::DEFAULT_SOCKET);
        $c = @stream_socket_client('unix://' . $path, $errno, $errstr, 3);
        if (!is_resource($c)) {
            throw $this->unavailable("cannot reach the key service at $path: $errstr");
        }
        stream_set_timeout($c, 10);
        return self::$conn = $c;
    }

    private function drop(): void {
        if (is_resource(self::$conn)) {
            @fclose(self::$conn);
        }
        self::$conn = null;
    }

    private function hint(string $path): string {
        // "/<user>/files/<path>" -> "<user>/<path>": enough to find the file, no more.
        return mb_substr(preg_replace('#^/([^/]+)/files/#', '$1/', $path), 0, 500);
    }

    private function unavailable(string $why): GenericEncryptionException {
        $this->logger->error('Boudica file encryption: ' . $why, ['app' => 'boudicacrypt']);
        return new GenericEncryptionException($why, self::UNAVAILABLE);
    }
}
