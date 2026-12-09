<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Service;

use OCP\Calendar\IManager as ICalendarManager;
use OCP\IConfig;
use OCP\IDBConnection;
use OCP\IURLGenerator;
use OCP\IUser;
use OCP\IUserManager;
use Psr\Log\LoggerInterface;

/**
 * Meeting briefs (2026-12-09).
 *
 * About 15 minutes before a meeting, each attendee with an account here gets
 * one email: the stored summary of the last call with these people, the
 * Boudica action items still open, and files shared lately in the meeting's
 * Talk room. Everything is stored data; no model writes anything here.
 *
 * Which meetings, and for whom:
 *   - Every person's own calendars are searched (OCP calendar search, which
 *     expands repeating events into occurrences). Each person is handled from
 *     their own copy of the event, so the recipient is always that person.
 *   - Skipped: all-day events, cancelled events, invites the person declined,
 *     and events in a calendar shared with them that they are not part of.
 *   - Talk room: a /call/<token> link in LOCATION, DESCRIPTION or URL ties the
 *     meeting to a room. The person must be a member of that room; then the
 *     brief uses that room's last call, its open items and its shared files.
 *   - No room: the other attendees must have accounts here; the brief then
 *     uses only calls the person was in together with at least one of them.
 *   - Nothing to say (no summary, no open items, no files): no email.
 *
 * Sent once per person per occurrence (boudicaai_meeting_briefs).
 *
 * Switches: app config meeting_brief_enabled (yes|no, default yes),
 * meeting_brief_lead_minutes (default 15); each person can turn briefs off
 * (user pref boudicaai/meeting_brief_off = yes) from the link in the email.
 *
 * Headings are English, like the other call emails; the content stays in
 * the language it was written in.
 */
class MeetingBriefService {
    public const PREF_OFF = 'meeting_brief_off';
    private const FILES_DAYS = 30;
    private const MAX_FILES = 10;
    private const MAX_SUMMARY_CHARS = 4000;

    public function __construct(
        private IDBConnection $db,
        private IConfig $config,
        private IUserManager $users,
        private IURLGenerator $urls,
        private ICalendarManager $calendars,
        private ActionTaskService $tasks,
        private TranscriptEmailService $mail,
        private LoggerInterface $logger,
    ) {
    }

    public function enabled(): bool {
        return $this->config->getAppValue('boudicaai', 'meeting_brief_enabled', 'yes') !== 'no';
    }

    public function leadMinutes(): int {
        $m = (int)$this->config->getAppValue('boudicaai', 'meeting_brief_lead_minutes', '15');
        return max(5, min(120, $m ?: 15));
    }

    public function userOff(string $uid): bool {
        return $this->config->getUserValue($uid, 'boudicaai', self::PREF_OFF, 'no') === 'yes';
    }

    public function setUserOff(string $uid, bool $off): void {
        $this->config->setUserValue($uid, 'boudicaai', self::PREF_OFF, $off ? 'yes' : 'no');
    }

    /**
     * The background job: briefs for meetings starting between 1 minute and
     * lead + 5 minutes from $now (the job runs every 5 minutes; a late cron
     * still sends before the meeting starts), for everyone not opted out.
     *
     * @return int emails sent
     */
    public function run(int $now): int {
        if (!$this->enabled()) {
            return 0;
        }
        $from = $now + 60;
        $to = $now + $this->leadMinutes() * 60 + 300;
        $sent = 0;
        $this->users->callForSeenUsers(function (IUser $user) use ($from, $to, &$sent) {
            if (!$user->isEnabled() || !$user->getEMailAddress() || $this->userOff($user->getUID())) {
                return;
            }
            try {
                foreach ($this->briefsFor($user, $from, $to) as $brief) {
                    if ($this->alreadySent($user->getUID(), $brief)) {
                        continue;
                    }
                    if ($this->send($user, $brief)) {
                        $this->markSent($user->getUID(), $brief);
                        $sent++;
                    }
                }
            } catch (\Throwable $e) {
                $this->logger->error('Boudica: meeting briefs for ' . $user->getUID() . ' failed: ' . $e->getMessage());
            }
        });
        if ($sent > 0) {
            $this->logger->info("Boudica: sent {$sent} meeting brief(s)");
        }
        return $sent;
    }

    /**
     * The briefs one person would get for meetings starting in [$from, $to].
     * Briefs with nothing in them are left out.
     *
     * @return array<int, array<string, mixed>>
     */
    public function briefsFor(IUser $user, int $from, int $to): array {
        $uid = $user->getUID();
        $email = strtolower((string)$user->getEMailAddress());
        $q = $this->calendars->newQuery('principals/users/' . $uid);
        $q->setTimerangeStart(new \DateTimeImmutable('@' . $from));
        $q->setTimerangeEnd(new \DateTimeImmutable('@' . $to));
        $q->addType('VEVENT');
        $shared = $this->sharedCalendarKeys($uid);

        $out = [];
        foreach ($this->calendars->searchForPrincipal($q) as $result) {
            foreach ($result['objects'] ?? [] as $ev) {
                $start = $this->first($ev['DTSTART'] ?? null);
                if (!$start instanceof \DateTimeInterface || $this->isAllDay($ev['DTSTART'] ?? null)) {
                    continue;
                }
                $ts = $start->getTimestamp();
                if ($ts < $from || $ts > $to) {
                    continue;
                }
                if (strtoupper((string)$this->first($ev['STATUS'] ?? null)) === 'CANCELLED') {
                    continue;
                }
                $organizer = $this->mailOf($this->first($ev['ORGANIZER'] ?? null));
                $attendees = [];       // email => partstat
                foreach ($this->all($ev['ATTENDEE'] ?? null) as [$value, $params]) {
                    $m = $this->mailOf($value);
                    if ($m !== '') {
                        $attendees[$m] = strtoupper((string)($params['PARTSTAT'] ?? 'NEEDS-ACTION'));
                    }
                }
                $isOrganizer = $organizer !== '' && $organizer === $email;
                $isAttendee = isset($attendees[$email]);
                if ($isAttendee && $attendees[$email] === 'DECLINED') {
                    continue;
                }
                $inShared = isset($shared[(string)($result['calendar-key'] ?? '')]);
                if (!$isOrganizer && !$isAttendee && ($inShared || !empty($attendees))) {
                    continue;   // someone else's meeting
                }

                $title = trim((string)$this->first($ev['SUMMARY'] ?? null));
                $token = $this->roomToken($ev);
                $brief = [
                    'uid' => (string)($result['uid'] ?? $this->first($ev['UID'] ?? null) ?? ''),
                    'start' => $ts,
                    'title' => $title,
                    'token' => null,
                    'room_name' => '',
                    'room_url' => '',
                    'last' => null,
                    'mine' => [],
                    'others' => [],
                    'files' => [],
                ];
                if ($token !== null && $this->isRoomMember($token, $uid)) {
                    $this->fillFromRoom($brief, $token, $uid);
                } else {
                    $others = [];
                    foreach (array_merge(array_keys($attendees), [$organizer]) as $m) {
                        if ($m === '' || $m === $email) {
                            continue;
                        }
                        foreach ($this->users->getByEmail($m) as $u) {
                            if ($u->getUID() !== $uid) {
                                $others[$u->getUID()] = true;
                            }
                        }
                    }
                    if (empty($others)) {
                        continue;
                    }
                    $this->fillFromPeople($brief, $uid, array_keys($others));
                }
                if ($brief['last'] === null && empty($brief['mine']) && empty($brief['others']) && empty($brief['files'])) {
                    continue;
                }
                $out[] = $brief;
            }
        }
        return $out;
    }

    /** Meeting tied to a Talk room: that room's last call, open items, files. */
    private function fillFromRoom(array &$brief, string $token, string $uid): void {
        $brief['token'] = $token;
        $brief['room_url'] = $this->tasks->roomUrl($token);
        $brief['room_name'] = $this->roomName($token, $uid);

        $qb = $this->db->getQueryBuilder();
        $qb->select('id', 'call_started_at', 'transcript_text')->from('boudicaai_call_transcripts')
           ->where($qb->expr()->eq('token', $qb->createNamedParameter($token)))
           ->andWhere($qb->expr()->eq('transcription_status', $qb->createNamedParameter('completed')))
           ->andWhere($qb->expr()->isNotNull('transcript_text'))
           ->orderBy('call_started_at', 'DESC')->addOrderBy('id', 'DESC')
           ->setMaxResults(1);
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();
        if ($row && trim((string)$row['transcript_text']) !== '') {
            $brief['last'] = ['date' => (int)$row['call_started_at'], 'text' => $this->cut((string)$row['transcript_text'])];
        }

        $this->splitItems($brief, $this->tasks->refreshOpen($token), $uid);
        $brief['files'] = $this->roomFiles($token);
    }

    /** Meeting without a room: only calls this person was in with at least one of $others. */
    private function fillFromPeople(array &$brief, string $uid, array $others): void {
        $callIds = [];
        foreach ($this->callsWith($uid) as $id => $people) {
            if (array_intersect($others, $people)) {
                $callIds[] = $id;
            }
        }
        if (empty($callIds)) {
            return;
        }
        $qb = $this->db->getQueryBuilder();
        $qb->select('id', 'call_started_at', 'transcript_text')->from('boudicaai_call_transcripts')
           ->where($qb->expr()->in('id', $qb->createNamedParameter($callIds, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT_ARRAY)))
           ->andWhere($qb->expr()->eq('transcription_status', $qb->createNamedParameter('completed')))
           ->andWhere($qb->expr()->isNotNull('transcript_text'))
           ->orderBy('call_started_at', 'DESC')->addOrderBy('id', 'DESC')
           ->setMaxResults(1);
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();
        if ($row && trim((string)$row['transcript_text']) !== '') {
            $brief['last'] = ['date' => (int)$row['call_started_at'], 'text' => $this->cut((string)$row['transcript_text'])];
        }

        $qb = $this->db->getQueryBuilder();
        $qb->select('*')->from('boudicaai_action_items')
           ->where($qb->expr()->in('call_transcript_id', $qb->createNamedParameter($callIds, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT_ARRAY)))
           ->andWhere($qb->expr()->eq('status', $qb->createNamedParameter('open')))
           ->andWhere($qb->expr()->in('owner_user_id', $qb->createNamedParameter(array_merge([$uid], $others), \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_STR_ARRAY)))
           ->orderBy('call_transcript_id', 'ASC')->addOrderBy('id', 'ASC');
        $res = $qb->executeQuery();
        $items = $res->fetchAll();
        $res->closeCursor();
        $this->splitItems($brief, $this->tasks->keepOpen($items), $uid);
    }

    private function splitItems(array &$brief, array $open, string $uid): void {
        foreach ($open as $it) {
            $owner = (string)$it['owner_user_id'];
            if ($owner === $uid) {
                $brief['mine'][] = (string)$it['task'];
            } else {
                $name = $this->users->getDisplayName($owner) ?: $owner;
                $brief['others'][] = ['who' => $name, 'task' => (string)$it['task']];
            }
        }
    }

    /**
     * Completed calls this person was in => user ids of everyone in each
     * (recorded participants and named speakers).
     *
     * @return array<int, string[]>
     */
    private function callsWith(string $uid): array {
        $calls = [];
        $qb = $this->db->getQueryBuilder();
        $qb->select('call_transcript_id', 'participant_user_id')->from('boudicaai_call_participants');
        $res = $qb->executeQuery();
        while ($r = $res->fetch()) {
            $calls[(int)$r['call_transcript_id']][(string)$r['participant_user_id']] = true;
        }
        $res->closeCursor();
        $qb = $this->db->getQueryBuilder();
        $qb->select('id', 'speaker_users')->from('boudicaai_call_transcripts')
           ->where($qb->expr()->isNotNull('speaker_users'));
        $res = $qb->executeQuery();
        while ($r = $res->fetch()) {
            foreach ((array)json_decode((string)$r['speaker_users'], true) as $u) {
                if (is_string($u) && $u !== '') {
                    $calls[(int)$r['id']][$u] = true;
                }
            }
        }
        $res->closeCursor();
        $out = [];
        foreach ($calls as $id => $people) {
            if (isset($people[$uid])) {
                unset($people[$uid]);
                $out[$id] = array_map('strval', array_keys($people));
            }
        }
        return $out;
    }

    /** @return array<int, array{name:string, url:string}> */
    private function roomFiles(string $token): array {
        $qb = $this->db->getQueryBuilder();
        $qb->select('file_source', 'file_target', 'stime')->from('share')
           ->where($qb->expr()->eq('share_type', $qb->createNamedParameter(10, \PDO::PARAM_INT)))   // IShare::TYPE_ROOM
           ->andWhere($qb->expr()->eq('share_with', $qb->createNamedParameter($token)))
           ->andWhere($qb->expr()->gte('stime', $qb->createNamedParameter(time() - self::FILES_DAYS * 86400, \PDO::PARAM_INT)))
           ->orderBy('stime', 'DESC')
           ->setMaxResults(self::MAX_FILES);
        $res = $qb->executeQuery();
        $files = [];
        $seen = [];
        while ($r = $res->fetch()) {
            $id = (int)$r['file_source'];
            if (isset($seen[$id])) {
                continue;
            }
            $seen[$id] = true;
            $files[] = [
                'name' => basename((string)$r['file_target']),
                'url' => $this->urls->getAbsoluteURL('/index.php/f/' . $id),
            ];
        }
        $res->closeCursor();
        return $files;
    }

    private function isRoomMember(string $token, string $uid): bool {
        $qb = $this->db->getQueryBuilder();
        $qb->select('a.id')->from('talk_attendees', 'a')
           ->innerJoin('a', 'talk_rooms', 'r', $qb->expr()->eq('a.room_id', 'r.id'))
           ->where($qb->expr()->eq('r.token', $qb->createNamedParameter($token)))
           ->andWhere($qb->expr()->eq('a.actor_type', $qb->createNamedParameter('users')))
           ->andWhere($qb->expr()->eq('a.actor_id', $qb->createNamedParameter($uid)))
           ->setMaxResults(1);
        $res = $qb->executeQuery();
        $ok = $res->fetch() !== false;
        $res->closeCursor();
        return $ok;
    }

    private function roomName(string $token, string $uid): string {
        try {
            $room = \OCP\Server::get(\OCA\Talk\Manager::class)->getRoomByToken($token);
            return (string)$room->getDisplayName($uid);
        } catch (\Throwable $e) {
            return '';
        }
    }

    /** Talk room token from a /call/<token> link in the event. */
    private function roomToken(array $ev): ?string {
        $text = '';
        foreach (['LOCATION', 'DESCRIPTION', 'URL'] as $k) {
            foreach ($this->all($ev[$k] ?? null) as [$v]) {
                $text .= ' ' . (is_scalar($v) ? (string)$v : '');
            }
        }
        if (preg_match('#/call/([a-z0-9]{4,32})\b#i', $text, $m)) {
            return $m[1];
        }
        return null;
    }

    /** Calendar keys shared with this person (not their own). */
    private function sharedCalendarKeys(string $uid): array {
        $keys = [];
        foreach ($this->calendars->getCalendarsForPrincipal('principals/users/' . $uid) as $cal) {
            if ($cal instanceof \OCP\Calendar\ICalendarIsShared && $cal->isShared()) {
                $keys[(string)$cal->getKey()] = true;
            }
        }
        return $keys;
    }

    private function alreadySent(string $uid, array $brief): bool {
        $qb = $this->db->getQueryBuilder();
        $qb->select('id')->from('boudicaai_meeting_briefs')
           ->where($qb->expr()->eq('user_id', $qb->createNamedParameter($uid)))
           ->andWhere($qb->expr()->eq('event_hash', $qb->createNamedParameter(sha1($brief['uid']))))
           ->andWhere($qb->expr()->eq('occurrence_start', $qb->createNamedParameter($brief['start'], \PDO::PARAM_INT)))
           ->setMaxResults(1);
        $res = $qb->executeQuery();
        $found = $res->fetch() !== false;
        $res->closeCursor();
        return $found;
    }

    private function markSent(string $uid, array $brief): void {
        try {
            $qb = $this->db->getQueryBuilder();
            $qb->insert('boudicaai_meeting_briefs')->values([
                'user_id' => $qb->createNamedParameter($uid),
                'event_hash' => $qb->createNamedParameter(sha1($brief['uid'])),
                'occurrence_start' => $qb->createNamedParameter($brief['start'], \PDO::PARAM_INT),
                'token' => $qb->createNamedParameter($brief['token']),
                'sent_at' => $qb->createNamedParameter(time(), \PDO::PARAM_INT),
            ]);
            $qb->executeStatement();
        } catch (\Throwable $e) {
            $this->logger->error("Boudica: could not record meeting brief for {$uid}: " . $e->getMessage());
        }
    }

    public function send(IUser $user, array $brief): bool {
        return $this->mail->sendMeetingBrief(
            (string)$user->getEMailAddress(),
            $user->getDisplayName(),
            $brief,
            $this->localTime($user->getUID(), $brief['start']),
            $this->localTime($user->getUID(), (int)($brief['last']['date'] ?? 0)),
            $this->urls->linkToRouteAbsolute('boudicaai.brief.index')
        );
    }

    /** "2026-12-09 14:30" in the person's own time zone. */
    public function localTime(string $uid, int $ts): string {
        if ($ts <= 0) {
            return '';
        }
        $tz = $this->config->getUserValue($uid, 'core', 'timezone', '')
            ?: $this->config->getSystemValueString('default_timezone', 'UTC');
        try {
            $zone = new \DateTimeZone($tz);
        } catch (\Throwable $e) {
            $zone = new \DateTimeZone('UTC');
        }
        return (new \DateTimeImmutable('@' . $ts))->setTimezone($zone)->format('Y-m-d H:i');
    }

    private function cut(string $text): string {
        $text = trim($text);
        return mb_strlen($text) > self::MAX_SUMMARY_CHARS ? rtrim(mb_substr($text, 0, self::MAX_SUMMARY_CHARS)) . ' …' : $text;
    }

    // --- parsed-event helpers (OCP calendar search returns [value, params] pairs) ---

    /** @return array<int, array{0:mixed, 1:array}> */
    private function all($prop): array {
        if ($prop === null) {
            return [];
        }
        if (is_array($prop) && isset($prop[0]) && is_array($prop[0]) && array_key_exists(0, $prop[0])) {
            return array_map(fn($p) => [$p[0], (array)($p[1] ?? [])], $prop);
        }
        if (is_array($prop) && array_key_exists(0, $prop)) {
            return [[$prop[0], (array)($prop[1] ?? [])]];
        }
        return [[$prop, []]];
    }

    private function first($prop) {
        $a = $this->all($prop);
        return $a[0][0] ?? null;
    }

    private function isAllDay($prop): bool {
        $a = $this->all($prop);
        return strtoupper((string)($a[0][1]['VALUE'] ?? '')) === 'DATE';
    }

    private function mailOf($value): string {
        $v = is_scalar($value) ? (string)$value : '';
        if (stripos($v, 'mailto:') === 0) {
            $v = substr($v, 7);
        }
        return strtolower(trim($v));
    }
}
