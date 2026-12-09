<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Service;

use OCP\IConfig;
use OCP\IDBConnection;
use OCP\IURLGenerator;
use Psr\Log\LoggerInterface;
use Sabre\VObject\Component\VCalendar;
use Sabre\VObject\Reader;

/**
 * Call action items in each owner's Tasks list (2026-12-09).
 *
 * After a recorded Talk call is summarised, every action item that
 * ActionItems::assign() gave to a person (never a guessed one: unassigned
 * items go in nobody's list) becomes a to-do in that person's own
 * "Boudica" task list. Ticking it in the Tasks app (or any CalDAV client)
 * closes it; deleting it removes it. When the next call starts in the same
 * Talk conversation, the Boudica bot posts the items that are still open,
 * once per call, mentioning each owner. The people in that conversation
 * already got these items in the summary email, so nobody new sees them.
 *
 * The task list:
 *   - one per person, uri "boudica-actions", display name "Boudica",
 *     to-dos only, created when their first item is written. Personal
 *     calendars on our sites take events only (checked ts-1 12-09: 24/24),
 *     so a separate list is needed anyway, and it keeps Boudica's items
 *     apart and easy to hide or delete.
 *   - if the person deletes the list, it is never created again (user
 *     preference boudicaai/tasks_list_made remembers it existed).
 *
 * Uses OCA\DAV\CalDAV\CalDavBackend (Nextcloud's own calendar store):
 * creating a calendar has no public OCP interface. Written against
 * Nextcloud 34.0.2; check createCalendar/createCalendarObject/
 * getCalendarObject/getCalendarsForUser after any Nextcloud upgrade.
 *
 * Text: the to-do title is the item exactly as the summary wrote it (the
 * call's language). The post at the next call has no fixed words: an
 * hourglass and the call date, then "@owner item" lines (raiseHeader()).
 */
class ActionTaskService {
    public const LIST_URI = 'boudica-actions';
    private const LIST_NAME = 'Boudica';
    private const LIST_COLOR = '#6d3fc0';
    private const PREF_MADE = 'tasks_list_made';
    private const BOT_URL = 'nextcloudapp://boudicaai';
    private const MAX_RAISED = 15;

    public function __construct(
        private IDBConnection $db,
        private IConfig $config,
        private IURLGenerator $urls,
        private LoggerInterface $logger,
    ) {
    }

    private function backend(): \OCA\DAV\CalDAV\CalDavBackend {
        return \OCP\Server::get(\OCA\DAV\CalDAV\CalDavBackend::class);
    }

    /**
     * Writes each owned item of a call to its owner's list (no duplicates:
     * an item already stored for this call and owner is skipped).
     *
     * @param array<string, string[]> $mine user id => tasks (ActionItems::assign()['mine'])
     * @return array<string, int> user id => number of items now in their list for this call
     */
    public function writeForCall(int $rowId, string $token, int $startedAt, string $roomName, array $mine): array {
        $written = [];
        if (empty($mine)) {
            return $written;
        }
        $header = $this->raiseHeader($startedAt);
        foreach ($mine as $uid => $tasks) {
            $uid = (string)$uid;
            $calendarId = $this->listFor($uid);
            if ($calendarId === null) {
                continue;
            }
            foreach (array_unique($tasks) as $task) {
                $task = trim((string)$task);
                if ($task === '') {
                    continue;
                }
                $hash = sha1($task);
                if ($this->itemExists($rowId, $uid, $hash)) {
                    $written[$uid] = ($written[$uid] ?? 0) + 1;
                    continue;
                }
                try {
                    $objectUri = 'boudica-' . $rowId . '-' . substr(sha1($uid . "\n" . $hash), 0, 16) . '.ics';
                    $this->backend()->createCalendarObject($calendarId, $objectUri,
                        $this->todoIcs($objectUri, $task, $roomName, $startedAt, $token));
                    $qb = $this->db->getQueryBuilder();
                    $qb->insert('boudicaai_action_items')->values([
                        'call_transcript_id' => $qb->createNamedParameter($rowId, \PDO::PARAM_INT),
                        'token' => $qb->createNamedParameter($token),
                        'owner_user_id' => $qb->createNamedParameter($uid),
                        'task' => $qb->createNamedParameter($task),
                        'task_hash' => $qb->createNamedParameter($hash),
                        'calendar_id' => $qb->createNamedParameter($calendarId, \PDO::PARAM_INT),
                        'object_uri' => $qb->createNamedParameter($objectUri),
                        'status' => $qb->createNamedParameter('open'),
                        'raise_header' => $qb->createNamedParameter(mb_substr($header, 0, 250)),
                        'created_at' => $qb->createNamedParameter(time(), \PDO::PARAM_INT),
                    ]);
                    $qb->executeStatement();
                    $written[$uid] = ($written[$uid] ?? 0) + 1;
                } catch (\Throwable $e) {
                    $this->logger->error("Boudica: could not add an action item to {$uid}'s task list for call row {$rowId}: " . $e->getMessage());
                }
            }
        }
        if (!empty($written)) {
            $this->logger->info("Boudica: call row {$rowId}: action items in task lists: " . json_encode($written));
        }
        return $written;
    }

    /**
     * The person's "Boudica" to-do list, made on first use; null when they
     * deleted it (never made again) or it cannot be made.
     */
    public function listFor(string $uid): ?int {
        $principal = 'principals/users/' . $uid;
        try {
            foreach ($this->backend()->getCalendarsForUser($principal) as $cal) {
                if (($cal['uri'] ?? '') === self::LIST_URI) {
                    return (int)$cal['id'];
                }
            }
            if ($this->config->getUserValue($uid, 'boudicaai', self::PREF_MADE, '') === '1') {
                return null;   // they deleted it
            }
            $id = $this->backend()->createCalendar($principal, self::LIST_URI, [
                '{DAV:}displayname' => self::LIST_NAME,
                '{http://apple.com/ns/ical/}calendar-color' => self::LIST_COLOR,
                '{urn:ietf:params:xml:ns:caldav}supported-calendar-component-set'
                    => new \Sabre\CalDAV\Xml\Property\SupportedCalendarComponentSet(['VTODO']),
            ]);
            $this->config->setUserValue($uid, 'boudicaai', self::PREF_MADE, '1');
            $this->logger->info("Boudica: made the Boudica task list for {$uid}");
            return (int)$id;
        } catch (\Throwable $e) {
            $this->logger->error("Boudica: could not find or make the Boudica task list for {$uid}: " . $e->getMessage());
            return null;
        }
    }

    private function itemExists(int $rowId, string $uid, string $hash): bool {
        $qb = $this->db->getQueryBuilder();
        $qb->select('id')->from('boudicaai_action_items')
           ->where($qb->expr()->eq('call_transcript_id', $qb->createNamedParameter($rowId, \PDO::PARAM_INT)))
           ->andWhere($qb->expr()->eq('owner_user_id', $qb->createNamedParameter($uid)))
           ->andWhere($qb->expr()->eq('task_hash', $qb->createNamedParameter($hash)));
        $res = $qb->executeQuery();
        $found = $res->fetch() !== false;
        $res->closeCursor();
        return $found;
    }

    public function roomUrl(string $token): string {
        return $this->urls->getAbsoluteURL('/index.php/call/' . rawurlencode($token));
    }

    private function todoIcs(string $objectUri, string $task, string $roomName, int $startedAt, string $token): string {
        $now = new \DateTime('now', new \DateTimeZone('UTC'));
        $url = $this->roomUrl($token);
        $vcal = new VCalendar(['PRODID' => '-//Boudica AI//Call action items//EN']);
        $vcal->add('VTODO', [
            'UID' => preg_replace('/\.ics$/', '', $objectUri),
            'DTSTAMP' => $now,
            'CREATED' => $now,
            'SUMMARY' => $task,
            'DESCRIPTION' => $roomName . ' - ' . date('Y-m-d H:i', $startedAt) . "\n" . $url,
            'URL' => $url,
            'STATUS' => 'NEEDS-ACTION',
            'CATEGORIES' => 'Boudica',
        ]);
        return $vcal->serialize();
    }

    /**
     * open | done | removed, read from the to-do itself (the person may have
     * ticked or deleted it in Tasks or on a phone).
     */
    public function currentStatus(array $item): string {
        if ($item['calendar_id'] === null || $item['object_uri'] === null) {
            return 'removed';
        }
        try {
            $obj = $this->backend()->getCalendarObject((int)$item['calendar_id'], (string)$item['object_uri']);
        } catch (\Throwable $e) {
            return (string)$item['status'];   // cannot tell; keep what we had
        }
        if (!is_array($obj) || empty($obj['calendardata'])) {
            return 'removed';
        }
        try {
            $vcal = Reader::read($obj['calendardata']);
            $todo = $vcal->VTODO ?? null;
            if ($todo === null) {
                return 'removed';
            }
            $status = strtoupper((string)($todo->STATUS ?? ''));
            if ($status === 'CANCELLED') {
                return 'removed';
            }
            if ($status === 'COMPLETED' || isset($todo->COMPLETED) || (int)(string)($todo->{'PERCENT-COMPLETE'} ?? 0) >= 100) {
                return 'done';
            }
            return 'open';
        } catch (\Throwable $e) {
            return (string)$item['status'];
        }
    }

    /** Re-reads open items of a conversation from the to-dos; returns those still open. */
    public function refreshOpen(string $token, ?int $beforeRowId = null): array {
        $qb = $this->db->getQueryBuilder();
        $qb->select('*')->from('boudicaai_action_items')
           ->where($qb->expr()->eq('token', $qb->createNamedParameter($token)))
           ->andWhere($qb->expr()->eq('status', $qb->createNamedParameter('open')))
           ->orderBy('call_transcript_id', 'ASC')->addOrderBy('id', 'ASC');
        if ($beforeRowId !== null) {
            $qb->andWhere($qb->expr()->lt('call_transcript_id', $qb->createNamedParameter($beforeRowId, \PDO::PARAM_INT)));
        }
        $res = $qb->executeQuery();
        $items = $res->fetchAll();
        $res->closeCursor();
        return $this->keepOpen($items);
    }

    /**
     * Reads each stored item's to-do back from Tasks, records any that were
     * ticked off or deleted, and returns only those still open.
     *
     * @param array<int, array<string, mixed>> $items rows of boudicaai_action_items
     * @return array<int, array<string, mixed>>
     */
    public function keepOpen(array $items): array {
        $open = [];
        foreach ($items as $it) {
            $now = $this->currentStatus($it);
            if ($now !== 'open') {
                $u = $this->db->getQueryBuilder();
                $u->update('boudicaai_action_items')
                  ->set('status', $u->createNamedParameter($now))
                  ->set('closed_at', $u->createNamedParameter(time(), \PDO::PARAM_INT))
                  ->where($u->expr()->eq('id', $u->createNamedParameter((int)$it['id'], \PDO::PARAM_INT)));
                $u->executeStatement();
                continue;
            }
            $open[] = $it;
        }
        return $open;
    }

    /**
     * At the start of a call: posts the conversation's still-open items as
     * the Boudica bot, once per call, only where the bot is switched on for
     * the conversation. $room is the Talk room (OCA\Talk\Room).
     *
     * $newRowId is the new call's row; items are raised at most once per
     * row. $onlyEarlier false (occ test) takes every open item of the room;
     * the test passes a negative $newRowId so no real call is affected.
     *
     * @return int number of items posted
     */
    public function raiseOpenItems(object $room, int $newRowId, bool $onlyEarlier = true): int {
        $token = (string)$room->getToken();
        $open = $this->refreshOpen($token, $onlyEarlier ? $newRowId : null);
        $open = array_values(array_filter($open, static fn($it) =>
            $it['last_raised_row'] === null || (int)$it['last_raised_row'] !== $newRowId));
        if (empty($open)) {
            return 0;
        }
        $bot = $this->botFor($token);
        if ($bot === null) {
            $this->logger->info("Boudica: {$token} has " . count($open) . ' open action item(s) but the Boudica bot is not switched on there; not posted');
            return 0;
        }
        $open = array_slice($open, -self::MAX_RAISED);   // the newest when there are many

        $byCall = [];
        foreach ($open as $it) {
            $byCall[(int)$it['call_transcript_id']][] = $it;
        }
        $parts = [];
        foreach ($byCall as $items) {
            $header = trim((string)($items[0]['raise_header'] ?? ''));
            $lines = [$header !== '' ? $header : "\u{23F3}"];
            foreach ($items as $it) {
                $lines[] = '- @"' . str_replace('"', '', (string)$it['owner_user_id']) . '" ' . trim((string)$it['task']);
            }
            $parts[] = implode("\n", $lines);
        }
        $message = AiMark::mark(implode("\n\n", $parts));

        try {
            $chat = \OCP\Server::get(\OCA\Talk\Chat\ChatManager::class);
            $chat->sendMessage($room, null, 'bots', 'bot-' . $bot, $message,
                new \DateTime('now', new \DateTimeZone('UTC')), null, '', false, false);
        } catch (\Throwable $e) {
            $this->logger->error("Boudica: could not post open action items in {$token}: " . $e->getMessage());
            return 0;
        }
        $ids = array_map(static fn($it) => (int)$it['id'], $open);
        $u = $this->db->getQueryBuilder();
        $u->update('boudicaai_action_items')
          ->set('last_raised_row', $u->createNamedParameter($newRowId, \PDO::PARAM_INT))
          ->where($u->expr()->in('id', $u->createNamedParameter($ids, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT_ARRAY)));
        $u->executeStatement();
        $this->logger->info("Boudica: posted " . count($open) . " open action item(s) in {$token} at the start of call row {$newRowId}");
        return count($open);
    }

    /** The Boudica bot's url hash when it is switched on in this conversation, else null. */
    private function botFor(string $token): ?string {
        try {
            $qb = $this->db->getQueryBuilder();
            $qb->select('s.url_hash')
               ->from('talk_bots_server', 's')
               ->innerJoin('s', 'talk_bots_conversation', 'c', $qb->expr()->eq('c.bot_id', 's.id'))
               ->where($qb->expr()->eq('s.url', $qb->createNamedParameter(self::BOT_URL)))
               ->andWhere($qb->expr()->eq('s.state', $qb->createNamedParameter(1, \PDO::PARAM_INT)))
               ->andWhere($qb->expr()->eq('c.token', $qb->createNamedParameter($token)))
               ->andWhere($qb->expr()->eq('c.state', $qb->createNamedParameter(1, \PDO::PARAM_INT)));
            $res = $qb->executeQuery();
            $hash = $res->fetchOne();
            $res->closeCursor();
            return is_string($hash) && $hash !== '' ? $hash : null;
        } catch (\Throwable $e) {
            $this->logger->info('Boudica: could not read Talk bot state for ' . $token . ': ' . $e->getMessage());
            return null;
        }
    }

    /**
     * The line shown above a call's open items: an hourglass and the call's
     * date, no words. Tried 12-09 with English once + model translation
     * ("Still open from the call"): the 8B (Base tier) gave nonsense in
     * Welsh and left Spanish/Bangla in English; the 27B was usable but
     * clumsy in Welsh/Bangla. A wrong line above someone's tasks is worse
     * than none, and the owners' mentions and the items (in the call's own
     * language) carry the meaning.
     */
    private function raiseHeader(int $startedAt): string {
        return "\u{23F3} " . date('Y-m-d', $startedAt);
    }
}
