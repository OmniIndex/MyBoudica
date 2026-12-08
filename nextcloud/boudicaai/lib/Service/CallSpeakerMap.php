<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Service;

use OCP\IDBConnection;
use OCP\IUserManager;
use Psr\Log\LoggerInterface;

/**
 * Works out which Nextcloud user each Janus audio track of a call belongs
 * to, so a call summary can name who said what.
 *
 * Janus records each person's audio as its own .mjr file, named
 *   videoroom-<janus room>-user-<n>-<microseconds>-audio-0.mjr
 * The "user-<n>" part is NOT a person: the signalling server gives every
 * publisher their own Janus room, and n is 1 in each of them (seen on a
 * real ts-1 call, 2026-12-08: both people's tracks were "user-1"). The
 * Janus room number is what identifies the track.
 *
 * 1. Signalling map (exact). The signaling container writes
 *    /mnt/call-speakers/speakers.tsv (product_templates/collabora/
 *    signaling/speakermap.awk) with three kinds of line:
 *      S <time> <public session id> <user id>
 *      J <time> <public session id> <Talk room token>
 *      R <time> <Janus room number> <public session id>
 *    Janus room -> session -> user. The user must also be an attendee of
 *    this call's Talk room, so a stale or wrong line can never put a
 *    stranger's name on a track.
 * 2. Join time (fallback). Talk's talk_attendees.last_joined_call is the
 *    time someone last joined the call; a track starts when its owner
 *    starts publishing (measured 0-4 s apart). Used only when exactly one
 *    not-yet-matched attendee joined within JOIN_WINDOW seconds of the
 *    track's start, so two people joining together are never guessed.
 * 3. Otherwise no name: the caller labels that track "Unknown speaker".
 */
class CallSpeakerMap {
    public const MAP_FILE = '/mnt/call-speakers/speakers.tsv';
    private const JOIN_WINDOW = 10;

    private IDBConnection $db;
    private IUserManager $userManager;
    private LoggerInterface $logger;
    private string $mapFile;

    public function __construct(IDBConnection $db, IUserManager $userManager, LoggerInterface $logger) {
        $this->db = $db;
        $this->userManager = $userManager;
        $this->logger = $logger;
        $this->mapFile = self::MAP_FILE;
    }

    /** For tests: read the map from another file. */
    public function setMapFile(string $path): void {
        $this->mapFile = $path;
    }

    /**
     * @param string   $token        Talk room token of the call
     * @param string[] $mjrFiles     the call's audio .mjr paths
     * @param int      $callStarted  call_started_at (seconds)
     * @param int|null $callEnded    call_ended_at (seconds), null if unknown
     * @return array<string, array{user_id:string, display_name:string, how:string}>
     *         keyed by the .mjr path; tracks with no reliable owner are absent
     */
    public function speakersForTracks(string $token, array $mjrFiles, int $callStarted, ?int $callEnded = null): array {
        $attendees = $this->callAttendees($token);   // user_id => last_joined_call
        if (empty($attendees)) {
            $this->logger->info("Boudica speakers: no user attendees found for room {$token}");
            return [];
        }

        $result = [];
        $taken = [];

        // 1. Signalling map.
        $map = $this->readMap();
        foreach ($mjrFiles as $file) {
            $room = self::janusRoomFromFile($file);
            if ($room === null || !isset($map['room'][$room])) {
                continue;
            }
            $session = $map['room'][$room];
            $userId = $map['session'][$session] ?? null;
            if ($userId === null || !array_key_exists($userId, $attendees)) {
                continue;
            }
            // If the map recorded which Talk rooms this session joined, it
            // must include this one.
            if (!empty($map['joined'][$session]) && !in_array($token, $map['joined'][$session], true)) {
                continue;
            }
            $result[$file] = $this->entry($userId, 'signalling');
            $taken[$userId] = true;
        }

        // 2. Join time, only for tracks still without an owner.
        $lo = $callStarted - 120;
        $hi = ($callEnded ?? time()) + 60;
        foreach ($mjrFiles as $file) {
            if (isset($result[$file])) {
                continue;
            }
            $start = self::trackStartSeconds($file);
            if ($start === null) {
                continue;
            }
            $candidates = [];
            foreach ($attendees as $userId => $joined) {
                if (isset($taken[$userId]) || $joined < $lo || $joined > $hi) {
                    continue;
                }
                if (abs($joined - $start) <= self::JOIN_WINDOW) {
                    $candidates[] = $userId;
                }
            }
            if (count($candidates) === 1) {
                $result[$file] = $this->entry($candidates[0], 'join_time');
                $taken[$candidates[0]] = true;
            }
        }

        $named = count($result);
        $this->logger->info("Boudica speakers: room {$token}: {$named} of " . count($mjrFiles) . ' track(s) named');
        return $result;
    }

    /** Janus room number from a recording file name, or null. */
    public static function janusRoomFromFile(string $path): ?string {
        return preg_match('/^videoroom-(\d+)-user-/', basename($path), $m) ? $m[1] : null;
    }

    /** Track start (whole seconds) from a recording file name, or null. */
    public static function trackStartSeconds(string $path): ?int {
        if (preg_match('/-(\d{15,17})-(?:audio|video|data)-\d+\.mjr$/', basename($path), $m)) {
            return intdiv((int)$m[1], 1_000_000);
        }
        return null;
    }

    private function entry(string $userId, string $how): array {
        $user = $this->userManager->get($userId);
        $name = $user !== null ? $user->getDisplayName() : $userId;
        return ['user_id' => $userId, 'display_name' => $name !== '' ? $name : $userId, 'how' => $how];
    }

    /** @return array<string,int> user id => last_joined_call */
    protected function callAttendees(string $token): array {
        $qb = $this->db->getQueryBuilder();
        $qb->select('a.actor_id', 'a.last_joined_call')
           ->from('talk_attendees', 'a')
           ->innerJoin('a', 'talk_rooms', 'r', $qb->expr()->eq('r.id', 'a.room_id'))
           ->where($qb->expr()->eq('r.token', $qb->createNamedParameter($token)))
           ->andWhere($qb->expr()->eq('a.actor_type', $qb->createNamedParameter('users')));
        $res = $qb->executeQuery();
        $out = [];
        while ($row = $res->fetch()) {
            $out[(string)$row['actor_id']] = (int)$row['last_joined_call'];
        }
        $res->closeCursor();
        return $out;
    }

    /**
     * Reads <map>.1 then <map>, so later lines win.
     * @return array{room: array<string,string>, session: array<string,string>, joined: array<string,string[]>}
     */
    private function readMap(): array {
        $map = ['room' => [], 'session' => [], 'joined' => []];
        foreach ([$this->mapFile . '.1', $this->mapFile] as $path) {
            if (!is_readable($path)) {
                continue;
            }
            $fh = @fopen($path, 'r');
            if ($fh === false) {
                continue;
            }
            while (($line = fgets($fh)) !== false) {
                $f = explode("\t", rtrim($line, "\r\n"));
                if (count($f) !== 4) {
                    continue;
                }
                [$kind, , $a, $b] = $f;
                if ($kind === 'R') {
                    $map['room'][$a] = $b;
                } elseif ($kind === 'S') {
                    $map['session'][$a] = $b;
                } elseif ($kind === 'J') {
                    $map['joined'][$a][] = $b;
                }
            }
            fclose($fh);
        }
        if (empty($map['room']) && !is_readable($this->mapFile)) {
            $this->logger->info('Boudica speakers: no speaker map at ' . $this->mapFile . ' (signaling image without speakermap, or volume not mounted) - join-time matching only');
        }
        return $map;
    }
}
