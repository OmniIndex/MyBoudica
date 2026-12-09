<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Command;

use OCA\BoudicaAi\Service\MeetingBriefService;
use OCP\IUserManager;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * occ boudicaai:meeting-brief --user <id> [--at "<time>"]
 *   Shows the briefs that person would get for meetings starting between 1
 *   minute and lead + 5 minutes after --at (default now). Sends nothing.
 * occ boudicaai:meeting-brief --run [--at "<time>"]
 *   Runs the background job once (sends, records as sent).
 */
class MeetingBriefCommand extends Command {

    public function __construct(
        private MeetingBriefService $briefs,
        private IUserManager $users,
    ) {
        parent::__construct();
    }

    protected function configure(): void {
        $this->setName('boudicaai:meeting-brief')
            ->setDescription('Show the meeting briefs a person would get (sends nothing); --run runs the background job once')
            ->addOption('user', null, InputOption::VALUE_REQUIRED, 'user id to preview')
            ->addOption('at', null, InputOption::VALUE_REQUIRED, 'pretend it is this time (e.g. "2026-12-10 09:45")')
            ->addOption('run', null, InputOption::VALUE_NONE, 'run the job once: send and record');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int {
        $at = $input->getOption('at');
        $now = $at ? strtotime((string)$at) : time();
        if ($now === false) {
            $output->writeln('<error>Cannot read --at</error>');
            return 1;
        }
        $output->writeln('Briefs ' . ($this->briefs->enabled() ? 'on' : 'OFF (meeting_brief_enabled=no)')
            . ', lead ' . $this->briefs->leadMinutes() . ' min, window '
            . gmdate('Y-m-d H:i', $now + 60) . ' .. ' . gmdate('Y-m-d H:i', $now + $this->briefs->leadMinutes() * 60 + 300) . ' UTC');

        if ($input->getOption('run')) {
            $output->writeln('Sent: ' . $this->briefs->run((int)$now));
            return 0;
        }
        $uid = (string)$input->getOption('user');
        $user = $uid !== '' ? $this->users->get($uid) : null;
        if ($user === null) {
            $output->writeln('<error>--user <id> (or --run) needed</error>');
            return 1;
        }
        if ($this->briefs->userOff($uid)) {
            $output->writeln("{$uid} has turned briefs off (shown anyway)");
        }
        $list = $this->briefs->briefsFor($user, (int)$now + 60, (int)$now + $this->briefs->leadMinutes() * 60 + 300);
        if (empty($list)) {
            $output->writeln('No brief (no meeting in the window, or nothing to say).');
        }
        foreach ($list as $b) {
            $output->writeln('');
            $output->writeln('Meeting: ' . ($b['title'] ?: '(no title)') . ' at ' . $this->briefs->localTime($uid, $b['start'])
                . ($b['token'] ? ' — room ' . $b['token'] . ' "' . $b['room_name'] . '"' : ' — no room'));
            $output->writeln('  Last time: ' . ($b['last'] ? $this->briefs->localTime($uid, $b['last']['date']) . ', ' . mb_strlen($b['last']['text']) . ' chars' : 'none'));
            foreach ($b['mine'] as $t) {
                $output->writeln('  Yours: ' . $t);
            }
            foreach ($b['others'] as $o) {
                $output->writeln('  Others: ' . $o['who'] . ': ' . $o['task']);
            }
            foreach ($b['files'] as $f) {
                $output->writeln('  File: ' . $f['name']);
            }
        }
        return 0;
    }
}
