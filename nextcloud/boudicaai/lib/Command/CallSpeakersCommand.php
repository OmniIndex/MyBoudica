<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Command;

use OCA\BoudicaAi\Service\CallSpeakerMap;
use OCP\IDBConnection;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Read-only check: which person each audio track of a recorded call
 * belongs to (CallSpeakerMap). Transcribes nothing, changes nothing.
 *
 *   occ boudicaai:call-speakers <call row id> [--map=/path/speakers.tsv]
 */
class CallSpeakersCommand extends Command {
    private const RECORDINGS_DIR = '/mnt/janus-recordings';

    public function __construct(
        private IDBConnection $db,
        private CallSpeakerMap $speakers,
    ) {
        parent::__construct();
    }

    protected function configure(): void {
        $this->setName('boudicaai:call-speakers')
            ->setDescription('Show which person each audio track of a recorded call belongs to (read-only)')
            ->addArgument('row', InputArgument::REQUIRED, 'boudicaai_call_transcripts id')
            ->addOption('map', null, InputOption::VALUE_REQUIRED, 'speaker map file to read instead of the default');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int {
        $rowId = (int)$input->getArgument('row');
        $qb = $this->db->getQueryBuilder();
        $qb->select('token', 'call_started_at', 'call_ended_at', 'file_path')
           ->from('boudicaai_call_transcripts')
           ->where($qb->expr()->eq('id', $qb->createNamedParameter($rowId, \PDO::PARAM_INT)));
        $res = $qb->executeQuery();
        $row = $res->fetch();
        $res->closeCursor();
        if (!$row) {
            $output->writeln("<error>No call row {$rowId}</error>");
            return Command::FAILURE;
        }

        if ($input->getOption('map')) {
            $this->speakers->setMapFile((string)$input->getOption('map'));
        }

        $started = (int)$row['call_started_at'];
        $ended = $row['call_ended_at'] !== null ? (int)$row['call_ended_at'] : null;

        // Files already recorded against the row, else the audio files in the
        // recordings folder that started during the call.
        $files = array_values(array_filter(array_map('trim', explode(',', (string)($row['file_path'] ?? '')))));
        if (empty($files) && is_dir(self::RECORDINGS_DIR)) {
            $hi = ($ended ?? time()) + 60;
            foreach (glob(self::RECORDINGS_DIR . '/*-audio-*.mjr') ?: [] as $f) {
                $t = CallSpeakerMap::trackStartSeconds($f);
                if ($t !== null && $t >= $started - 120 && $t <= $hi) {
                    $files[] = $f;
                }
            }
        }
        $files = array_values(array_filter($files, static fn($f) => str_contains(basename($f), '-audio-')));
        if (empty($files)) {
            $output->writeln("No audio tracks found for call row {$rowId}");
            return Command::SUCCESS;
        }

        $named = $this->speakers->speakersForTracks((string)$row['token'], $files, $started, $ended);
        $output->writeln("Call row {$rowId}, room {$row['token']}, " . count($files) . ' audio track(s):');
        foreach ($files as $f) {
            $t = CallSpeakerMap::trackStartSeconds($f);
            $when = $t !== null ? gmdate('H:i:s', $t) . ' UTC' : '?';
            $who = isset($named[$f])
                ? $named[$f]['display_name'] . ' <' . $named[$f]['user_id'] . '> (' . $named[$f]['how'] . ')'
                : 'Unknown speaker';
            $output->writeln("  {$when}  " . basename($f) . "  ->  {$who}");
        }
        return Command::SUCCESS;
    }
}
