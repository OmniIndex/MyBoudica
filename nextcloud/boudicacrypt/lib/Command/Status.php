<?php

namespace OCA\BoudicaCrypt\Command;

use OCA\BoudicaCrypt\Crypto\Module;
use OCA\BoudicaCrypt\Service\KeyClient;
use OCP\Encryption\IManager;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/** occ boudicacrypt:status - can this Nextcloud reach its key service, and is the module in use. */
class Status extends Command {

    public function __construct(
        private KeyClient $keys,
        private IManager $manager,
        private \OCP\IAppConfig $appConfig,
    ) {
        parent::__construct();
    }

    protected function configure(): void {
        $this->setName('boudicacrypt:status')
            ->setDescription('Show whether the Boudica key service answers this Nextcloud and which module is the default');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int {
        $output->writeln('encryption enabled: ' . ($this->manager->isEnabled() ? 'yes' : 'no'));
        $bad = 1;
        // Nextcloud's own "occ encryption:decrypt-all <user>" writes this flag back as a typed
        // boolean, which its encryption manager reads as off: new files are then stored plain
        // while everything looks enabled (found 2026-12-06).
        if (!$this->manager->isEnabled() && $this->appConfig->getValueBool('core', 'encryption_enabled', false, true) === true) {
            $output->writeln('<error>Encryption is switched on but Nextcloud reads it as off (flag stored as a boolean '
                . 'after "occ encryption:decrypt-all <user>"): new files are stored unencrypted.</error>');
            $output->writeln('Fix: occ config:app:delete core encryption_enabled && occ encryption:enable');
        } else {
            $bad = 0;
        }
        $output->writeln('default module: ' . $this->manager->getDefaultEncryptionModuleId()
            . ($this->manager->getDefaultEncryptionModuleId() === Module::ID ? ' (this app)' : ''));
        try {
            $h = $this->keys->health();
            $output->writeln('key service: answers, key versions ' . implode(',', $h['versions'] ?? []));
            return $bad;
        } catch (\Throwable $e) {
            $output->writeln('<error>key service: ' . $e->getMessage() . '</error>');
            return 1;
        }
    }
}
