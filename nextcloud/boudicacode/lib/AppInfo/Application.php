<?php

namespace OCA\BoudicaCode\AppInfo;

use OCP\AppFramework\App;
use OCP\AppFramework\Bootstrap\IBootContext;
use OCP\AppFramework\Bootstrap\IBootstrap;
use OCP\AppFramework\Bootstrap\IRegistrationContext;
use OCA\BoudicaCode\Listener\FileActivityListener;
use OCP\Files\Events\Node\BeforeNodeDeletedEvent;
use OCP\Files\Events\Node\BeforeNodeReadEvent;
use OCP\Files\Events\Node\NodeCopiedEvent;
use OCP\Files\Events\Node\NodeCreatedEvent;
use OCP\Files\Events\Node\NodeRenamedEvent;
use OCP\Files\Events\Node\NodeWrittenEvent;

class Application extends App implements IBootstrap {

    public const APP_ID = 'boudicacode';

    public function __construct(array $urlParams = []) {
        parent::__construct(self::APP_ID, $urlParams);
    }

    public function register(IRegistrationContext $context): void {
        // Activity log (2026-12-05, Service/ActivityLog.php): files inside
        // Boudica Code projects, however they are read or changed.
        foreach ([BeforeNodeReadEvent::class, NodeCreatedEvent::class, NodeWrittenEvent::class,
                  BeforeNodeDeletedEvent::class, NodeRenamedEvent::class, NodeCopiedEvent::class] as $event) {
            $context->registerEventListener($event, FileActivityListener::class);
        }
    }

    public function boot(IBootContext $context): void {
        // Nothing needed at boot time yet.
    }
}
