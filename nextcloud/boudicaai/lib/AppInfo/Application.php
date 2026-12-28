<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\AppInfo;

use OCA\BoudicaAi\Command\TranscribeCallsCommand;
use OCA\BoudicaAi\Command\JanusTranscriptionCommand;
use OCA\BoudicaAi\Listener\TalkBotInvokeListener;
use OCA\BoudicaAi\Listener\CallRecordingListener;
use OCA\BoudicaAi\Listener\LogoutRedirectListener;
use OCA\BoudicaAi\Listener\RagStorageMountListener;
use OCA\BoudicaAi\Login\BoudicaKeycloakLogin;
use OCA\Talk\Events\BotInvokeEvent;
use OCP\AppFramework\App;
use OCP\AppFramework\Bootstrap\IBootContext;
use OCP\AppFramework\Bootstrap\IBootstrap;
use OCP\AppFramework\Bootstrap\IRegistrationContext;
use OCP\AppFramework\Http\Events\BeforeTemplateRenderedEvent;
use OCP\User\Events\UserFirstTimeLoggedInEvent;
use OCP\User\Events\UserLoggedInEvent;

class Application extends App implements IBootstrap {
    public const APP_ID = 'boudicaai';

    public function __construct(array $urlParams = []) {
        parent::__construct(self::APP_ID, $urlParams);
    }

    // public function register(IRegistrationContext $context): void {
    //     $context->registerEventListener(BotInvokeEvent::class, TalkBotInvokeListener::class);
        
    //     // Register call recording listener for transcript processing
    //     try {
    //         if (class_exists('OCA\Talk\Events\RecordingStartedEvent')) {
    //             $context->registerEventListener(\OCA\Talk\Events\RecordingStartedEvent::class, CallRecordingListener::class);
    //         }
    //     } catch (\Throwable $e) {
    //         // Event class may not exist in this Talk version
    //     }
    // }

    public function register(IRegistrationContext $context): void {
        $context->registerEventListener(BotInvokeEvent::class, TalkBotInvokeListener::class);
        $context->registerEventListener(\OCA\Talk\Events\CallStartedEvent::class, CallRecordingListener::class);
        $context->registerEventListener(\OCA\Talk\Events\CallEndedEvent::class, CallRecordingListener::class);

        // "Sign in with Boudica" button on Nextcloud's own login page -
        // registerAlternativeLoginProvider() would be the non-deprecated
        // choice but needs NC 34+; this app's info.xml declares
        // min-version 31, so this deprecated-but-still-functional call is
        // used instead for broader compatibility.
        $context->registerAlternativeLogin(BoudicaKeycloakLogin::class);

        // Fixes "logging out logs me straight back in" - see
        // LogoutRedirectListener's own docblock for the full root cause.
        // Fires on every authenticated page (not just login), so the
        // logout-link interceptor it loads works wherever "Log out" is
        // clicked from.
        $context->registerEventListener(BeforeTemplateRenderedEvent::class, LogoutRedirectListener::class);

        // Mounts each user's own RAG corpus slice as personal external
        // storage on their first ever login - see RagStorageMountListener's
        // own docblock. Previously only ever set up once, by hand, for a
        // single test account.
        $context->registerEventListener(UserFirstTimeLoggedInEvent::class, RagStorageMountListener::class);
        // J-7f (2026-12-22): the folder is named by the Boudica person id and
        // asked of Boudica; if it couldn't answer, the next sign-in retries.
        $context->registerEventListener(UserLoggedInEvent::class, RagStorageMountListener::class);

        // Nextcloud's AI tasks (Mail's thread summary, smart replies, ...) on
        // Boudica (2026-11-16, Boudica Mail phase 3c): only once an admin has
        // set nc_task_token, so installing or upgrading never switches AI on.
        try {
            $token = \OCP\Server::get(\OCP\IAppConfig::class)->getValueString(self::APP_ID, 'nc_task_token', '');
        } catch (\Throwable $e) {
            $token = '';
        }
        if (strlen($token) >= 32) {
            $context->registerTaskProcessingProvider(\OCA\BoudicaAi\TaskProcessing\TextToTextProvider::class);
            $context->registerTaskProcessingProvider(\OCA\BoudicaAi\TaskProcessing\SummaryProvider::class);
            $context->registerTaskProcessingProvider(\OCA\BoudicaAi\TaskProcessing\HeadlineProvider::class);
            $context->registerTaskProcessingProvider(\OCA\BoudicaAi\TaskProcessing\ReformulationProvider::class);
        }
    }

    /** @internal Innermost (20): inside the trash bin and file locks. */
    public function addStorageWrapper(): void {
        \OC\Files\Filesystem::addStorageWrapper('boudicaai_kb',
            [\OCA\BoudicaAi\Storage\KnowledgeBaseStorage::class, 'wrap'], 20);
    }

    public function boot(IBootContext $context): void {
        // Boudica's own files stay out of the Knowledge Base folder.
        \OCP\Util::connectHook('OC_Filesystem', 'preSetup', $this, 'addStorageWrapper');

        // Without Talk or Mail there is nothing for the "Boudica Mail Digest"
        // page to show (it was "Talk Digest" until 2026-11-13): hide its menu entry (a community MyBoudica has no chat between
        // users, so Talk is never installed there). The entry itself is
        // declared in appinfo/info.xml, which cannot be conditional.
        try {
            $appManager = $context->getServerContainer()->get(\OCP\App\IAppManager::class);
            if (!$appManager->isEnabledForAnyone('spreed') && !$appManager->isEnabledForAnyone('mail')) {
                // Inline, not a css/ file: css/ is build output and is not
                // in git, so a file there would not reach other installs.
                \OCP\Util::addHeader('style', [],
                    'li:has(> a[href$="/apps/boudicaai/digest"]), a[href$="/apps/boudicaai/digest"] { display: none !important; }');
            }
        } catch (\Throwable $e) {
            // Cosmetic only: never let it stop the app from booting.
        }
        // CSP registration removed — OCP\Security\CSP\ContentSecurityPolicyManager
        // is not resolvable on this Nextcloud version. Re-add later via the
        // proxy-through-app approach instead of a direct CSP policy if needed.
    }
}