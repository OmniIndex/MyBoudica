<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Service;

/**
 * Reads the ACTION ITEMS section of a call summary and works out whose
 * each item is, so each participant's email can start with their own
 * items (JanusTranscriptionCommand::sendTranscriptEmail).
 *
 * The summary has already been through
 * TranscriptCleanupService::formatTranscriptSummary(), so the section is a
 * line "ACTION ITEMS" followed by "- ..." lines. With a named transcript
 * the model writes "- Name: task" or "- Unassigned: task"
 * (TranscriptCleanupService's named prompt).
 *
 * An owner is matched to a participant only when it is certain:
 *   - the participant's display name (case and spacing ignored), or
 *   - "Display name (user id)" as SpeakerAttribution writes it when two
 *     people share a display name, or
 *   - the participant's user id, or
 *   - a first name alone, when exactly one participant has that first name.
 * Anything else stays unmatched: it is shown to everyone with the other
 * items nobody has, never put in a guessed person's list.
 */
class ActionItems {
    private const SECTION = 'ACTION ITEMS';
    private const OTHER_SECTIONS = ['OVERVIEW', 'KEY DISCUSSION POINTS', 'DECISIONS'];

    /**
     * @return array<int, array{owner: ?string, task: string, line: string}>
     */
    public static function parse(string $summary): array {
        $items = [];
        $in = false;
        foreach (preg_split('/\r\n|\r|\n/', $summary) as $raw) {
            $line = trim($raw);
            $upper = strtoupper(rtrim($line, ':'));
            if ($upper === self::SECTION) {
                $in = true;
                continue;
            }
            if (in_array($upper, self::OTHER_SECTIONS, true)) {
                $in = false;
                continue;
            }
            if (!$in || !str_starts_with($line, '-')) {
                continue;
            }
            $body = trim(substr($line, 1));
            if ($body === '') {
                continue;
            }
            $owner = null;
            $task = $body;
            // "Name: task" - a name is short and has no sentence punctuation.
            if (preg_match('/^([^:.!?]{1,80}):\s*(.+)$/u', $body, $m)) {
                $owner = trim($m[1]);
                $task = trim($m[2]);
                if (strcasecmp($owner, 'Unassigned') === 0) {
                    $owner = null;
                }
            }
            $items[] = ['owner' => $owner, 'task' => $task, 'line' => $body];
        }
        return $items;
    }

    /**
     * Splits items by participant.
     *
     * @param array $items        from parse()
     * @param array $participants [['user_id'=>..., 'display_name'=>..., 'email'=>...], ...]
     * @return array{mine: array<string, string[]>, unassigned: string[], matched: int}
     *         mine is keyed by user id; unassigned holds items with no owner
     *         or an owner that matches nobody (shown with the owner text)
     */
    public static function assign(array $items, array $participants): array {
        $byFull = [];
        $byFirst = [];
        $byId = [];
        foreach ($participants as $p) {
            $uid = (string)$p['user_id'];
            $name = (string)($p['display_name'] ?? '');
            $byId[self::norm($uid)] = $uid;
            if ($name !== '') {
                $byFull[self::norm($name)][] = $uid;
                $first = self::norm(preg_split('/\s+/', trim($name))[0] ?? '');
                if ($first !== '') {
                    $byFirst[$first][] = $uid;
                }
            }
        }

        $mine = [];
        $unassigned = [];
        $matched = 0;
        foreach ($items as $it) {
            $uid = null;
            if ($it['owner'] !== null) {
                $o = $it['owner'];
                if (preg_match('/\(([^()]+)\)\s*$/', $o, $m) && isset($byId[self::norm($m[1])])) {
                    $uid = $byId[self::norm($m[1])];
                } elseif (count($byFull[self::norm($o)] ?? []) === 1) {
                    $uid = $byFull[self::norm($o)][0];
                } elseif (isset($byId[self::norm($o)])) {
                    $uid = $byId[self::norm($o)];
                } elseif (!str_contains(trim($o), ' ') && count($byFirst[self::norm($o)] ?? []) === 1) {
                    $uid = $byFirst[self::norm($o)][0];
                }
            }
            if ($uid !== null) {
                $mine[$uid][] = $it['task'];
                $matched++;
            } else {
                $unassigned[] = $it['owner'] === null ? $it['task'] : $it['line'];
            }
        }
        return ['mine' => $mine, 'unassigned' => $unassigned, 'matched' => $matched];
    }

    private static function norm(string $s): string {
        return mb_strtolower(preg_replace('/\s+/u', ' ', trim($s)));
    }
}
