<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Command;

use OCA\BoudicaAi\Service\ActionItems;
use OCA\BoudicaAi\Service\ActionTaskService;
use OCA\BoudicaAi\Service\CallParticipantService;
use OCP\IDBConnection;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Check (and, when asked, redo) a call's action items in task lists.
 * Sends no email.
 *
 *   occ boudicaai:action-items <call row id>           shows items, owners, stored to-dos and their state
 *   occ boudicaai:action-items <call row id> --write   puts owned items in the owners' Boudica lists (no duplicates)
 *   occ boudicaai:action-items <call row id> --raise   posts the room's open items now, as at a call start
 */
class ActionItemsCommand extends Command {
    public function __construct(
        private IDBConnection $db,
        private CallParticipantService $participants,
        private ActionTaskService $tasks,
    ) {
        parent::__construct();
    }

    protected function configure(): void {
        $this->setName('boudicaai:action-items')
            ->setDescription("Show a recorded call's action items and their to-dos; --write puts them in task lists, --raise posts open ones (no email)")
            ->addArgument('row', InputArgument::REQUIRED, 'boudicaai_call_transcripts id')
            ->addOption('write', null, InputOption::VALUE_NONE, "put owned items in the owners' Boudica task lists")
            ->addOption('raise', null, InputOption::VALUE_NONE, "post the conversation's open items now, as the Boudica bot");
    }

    protected function execute(InputInterface $input, OutputInterface $output): int {
        $rowId = (int)$input->getArgument('row');
        $qb = $this->db->getQueryBuilder();
        $qb->select('token', 'call_started_at', 'transcript_text', 'speaker_users')
           ->from('boudicaai_call_transcripts')
           ->where($qb->expr()->eq('id', $qb->createNamedParameter($rowId, \PDO::PARAM_INT)));
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();
        if (!$row) {
            $output->writeln("<error>No call row {$rowId}</error>");
            return Command::FAILURE;
        }
        $token = (string)$row['token'];
        $startedAt = (int)($row['call_started_at'] ?? 0);
        $speakers = json_decode((string)($row['speaker_users'] ?? ''), true);
        $speakers = is_array($speakers) ? $speakers : [];

        $people = [];
        foreach ($this->participants->getCallParticipants($rowId) as $p) {
            $uid = (string)($p['participant_user_id'] ?? '');
            if ($uid !== '' && !isset($people[$uid])) {
                $people[$uid] = [
                    'user_id' => $uid,
                    'display_name' => (string)($p['participant_display_name'] ?? ''),
                    'email' => (string)($p['participant_email'] ?? ''),
                ];
            }
        }
        $split = ActionItems::assign(ActionItems::parse((string)($row['transcript_text'] ?? '')), array_values($people), $speakers);

        $output->writeln("Call row {$rowId}, room {$token}, " . ($startedAt ? date('Y-m-d H:i', $startedAt) : '?')
            . ', ' . count($people) . ' participant(s), speaker map ' . (empty($speakers) ? 'none' : count($speakers) . ' name(s)'));
        foreach ($split['mine'] as $uid => $items) {
            foreach ($items as $t) {
                $output->writeln("  owner {$uid}: {$t}");
            }
        }
        foreach ($split['unassigned'] as $t) {
            $output->writeln("  unassigned (no list): {$t}");
        }

        if ($input->getOption('write')) {
            $roomName = $this->roomName($token);
            $done = $this->tasks->writeForCall($rowId, $token, $startedAt, $roomName, $split['mine']);
            $output->writeln('Written: ' . (empty($done) ? 'nothing' : json_encode($done)));
        }

        $output->writeln('Stored to-dos for this call:');
        $qb = $this->db->getQueryBuilder();
        $qb->select('*')->from('boudicaai_action_items')
           ->where($qb->expr()->eq('call_transcript_id', $qb->createNamedParameter($rowId, \PDO::PARAM_INT)))
           ->orderBy('id', 'ASC');
        $res = $qb->executeQuery();
        $stored = $res->fetchAll();
        $res->closeCursor();
        if (empty($stored)) {
            $output->writeln('  none');
        }
        foreach ($stored as $it) {
            $output->writeln(sprintf('  #%d %s [%s, now %s]%s: %s', (int)$it['id'], $it['owner_user_id'], $it['status'],
                $this->tasks->currentStatus($it), $it['last_raised_row'] !== null ? ' raised in row ' . $it['last_raised_row'] : '',
                $it['task']));
        }
        if (!empty($stored)) {
            $output->writeln('  header: ' . (string)$stored[0]['raise_header']);
        }

        if ($input->getOption('raise')) {
            try {
                $room = \OCP\Server::get(\OCA\Talk\Manager::class)->getRoomByToken($token);
            } catch (\Throwable $e) {
                $output->writeln("<error>Talk room {$token} not found: {$e->getMessage()}</error>");
                return Command::FAILURE;
            }
            $n = $this->tasks->raiseOpenItems($room, -time(), false);
            $output->writeln("Posted {$n} open item(s) in {$token}" . ($n === 0 ? ' (none open, or the Boudica bot is off in this conversation)' : ''));
        }
        return Command::SUCCESS;
    }

    private function roomName(string $token): string {
        try {
            $qb = $this->db->getQueryBuilder();
            $qb->select('name', 'type')->from('talk_rooms')
               ->where($qb->expr()->eq('token', $qb->createNamedParameter($token)));
            $res = $qb->executeQuery();
            $r = $res->fetch();
            $res->closeCursor();
            if ($r && (int)$r['type'] !== 1 && trim((string)$r['name']) !== '') {
                return trim((string)$r['name']);
            }
        } catch (\Throwable $e) {
        }
        return 'your call';
    }
}
