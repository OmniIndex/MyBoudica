<?php

namespace OCA\BoudicaCrypt\AppInfo;

use OCA\BoudicaCrypt\Crypto\Module;
use OCA\BoudicaCrypt\Service\KeyClient;
use OCP\AppFramework\App;
use OCP\AppFramework\Bootstrap\IBootContext;
use OCP\AppFramework\Bootstrap\IBootstrap;
use OCP\AppFramework\Bootstrap\IRegistrationContext;
use OCP\Encryption\IManager;

/**
 * Boudica file encryption (2026-12-06). Registers the BOUDICA_KEYS module
 * with Nextcloud's server-side encryption; it is used for new files once
 * it is the default module (occ encryption:set-default-module BOUDICA_KEYS).
 * Design note kept outside git on purpose (security design).
 */
class Application extends App implements IBootstrap {

    public const APP_ID = 'boudicacrypt';

    public function __construct(array $urlParams = []) {
        parent::__construct(self::APP_ID, $urlParams);
    }

    public function register(IRegistrationContext $context): void {
    }

    public function boot(IBootContext $context): void {
        $context->injectFn(function (IManager $manager): void {
            if (!($manager instanceof \OC\Encryption\Manager) || !$manager->isReady()) {
                return;
            }
            $container = $this->getContainer();
            // A new module for every stream: a copy reads the source and
            // writes the target at the same time, each with its own key and
            // version (the container's shared instance would mix the two).
            $manager->registerEncryptionModule(Module::ID, Module::DISPLAY_NAME,
                fn () => new Module(
                    $container->get(KeyClient::class),
                    $container->get(\OCP\Encryption\Keys\IStorage::class),
                    $container->get(\Psr\Log\LoggerInterface::class),
                ));
        });
    }
}
