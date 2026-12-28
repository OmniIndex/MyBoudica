<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Listener;

use OCA\Files_External\Service\GlobalStoragesService;
use OCP\App\IAppManager;
use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\Http\Client\IClientService;
use OCP\IConfig;
use OCP\IUser;
use OCP\User\Events\UserFirstTimeLoggedInEvent;
use OCP\User\Events\UserLoggedInEvent;
use Psr\Container\ContainerInterface;
use Psr\Log\LoggerInterface;

/**
 * Mounts each person's own knowledge-base folder of the shared multiuser RAG
 * corpus (/mnt/boudica_corpus/users/<person id>/public - see
 * product_templates/multiuser's docker-compose.yml,
 * BOUDICA_MULTIUSER_CORPUS_DIR) as personal external storage, "Boudica AI
 * Knowledge Base".
 *
 * Since 2026-12-22 (Boudica J-7f) a personal folder is named by the person's
 * random Boudica person id, never by their address or Nextcloud user name:
 * the folder name is on disk and in backups. Nextcloud does not know that id,
 * so this asks Boudica for it (POST <api>/kb/my_folder with the app's service
 * token, talk_flow_token = Boudica's BOUDICA_TALK_TOKEN, and the person's
 * address; Boudica makes the folder and answers "users/<person id>/public").
 * Runs at the first sign-in and, until a mount exists, at every later
 * sign-in: when Boudica can't answer (not running, token not set) nothing is
 * mounted and the next sign-in tries again. Never blocks a sign-in.
 */
class RagStorageMountListener implements IEventListener {
    private const MOUNT_POINT = 'Boudica AI Knowledge Base';
    private const CORPUS_ROOT = '/mnt/boudica_corpus';
    private const FOLDER_RE = '#^users/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/public$#';

    // The external-storage service is fetched inside handle(), not injected:
    // on an install without the External storage app (a community MyBoudica)
    // injecting it made this listener impossible to build, and every new
    // user's FIRST sign-in ended on an error page (the second one worked).
    public function __construct(
        private ContainerInterface $container,
        private IAppManager $appManager,
        private IConfig $config,
        private IClientService $clientService,
        private LoggerInterface $logger,
    ) {
    }

    public function handle(Event $event): void {
        if ($event instanceof UserFirstTimeLoggedInEvent || $event instanceof UserLoggedInEvent) {
            try {
                $this->mount($event->getUser());
            } catch (\Throwable $e) {
                // Never block a sign-in over this: a missing mount is made at
                // the next sign-in, a blocked sign-in is not recoverable.
                $this->logger->error('RagStorageMountListener: ' . $e->getMessage(), ['app' => 'boudicaai']);
            }
        }
    }

    private function mount(IUser $user): void {
        if (!$this->appManager->isEnabledForAnyone('files_external')) {
            return;
        }
        try {
            /** @var GlobalStoragesService $storagesService */
            $storagesService = $this->container->get(GlobalStoragesService::class);
        } catch (\Throwable $e) {
            $this->logger->error('RagStorageMountListener: external storage is not available: ' . $e->getMessage(), ['app' => 'boudicaai']);
            return;
        }

        $uid = $user->getUID();

        // Already mounted for this person: nothing to do (also stops
        // duplicate mounts stacking up in their Files sidebar).
        foreach ($storagesService->getAllStorages() as $existing) {
            if ($existing->getMountPoint() === self::MOUNT_POINT
                && in_array($uid, $existing->getApplicableUsers(), true)) {
                return;
            }
        }

        $folder = $this->askFolder($user);
        if ($folder === null) {
            return;   // logged; the next sign-in tries again
        }

        $storage = $storagesService->createStorage(
            self::MOUNT_POINT,
            'local',
            'null::null',
            ['datadir' => self::CORPUS_ROOT . '/' . $folder],
            // Not encrypted (2026-12-06): this folder is the Boudica knowledge base,
            // read straight from disk by the ingester; Nextcloud encrypts external
            // storage unless the mount says encrypt = false (strictly false).
            // Look for changes on disk (1 = once per visit): Boudica adds files here
            // itself, and by default Nextcloud would never notice them.
            ['enable_sharing' => false, 'encrypt' => false, 'filesystem_check_changes' => 1],
            [$uid],
            null,
        );
        $storagesService->addStorage($storage);
    }

    /** "users/<person id>/public" from Boudica, or null (logged without the address). */
    private function askFolder(IUser $user): ?string {
        $token = $this->config->getAppValue('boudicaai', 'talk_flow_token', '');
        if (strlen($token) < 32) {
            $this->logger->warning('RagStorageMountListener: talk_flow_token not set, knowledge base not mounted', ['app' => 'boudicaai']);
            return null;
        }
        $email = (string)$user->getEMailAddress();
        if ($email === '' && str_contains($user->getUID(), '@')) {
            $email = $user->getUID();
        }
        if ($email === '') {
            $this->logger->warning('RagStorageMountListener: account has no email address, knowledge base not mounted', ['app' => 'boudicaai']);
            return null;
        }
        $direct = $this->config->getAppValue('boudicaai', 'talk_flow_endpoint', '');
        $endpoint = $direct !== '' ? $direct : $this->config->getAppValue('boudicaai', 'api_endpoint', '');
        if ($endpoint === '') {
            $this->logger->warning('RagStorageMountListener: no Boudica endpoint set, knowledge base not mounted', ['app' => 'boudicaai']);
            return null;
        }
        $url = preg_replace('#/chat/?$#', '', $endpoint) . '/kb/my_folder';
        try {
            $response = $this->clientService->newClient()->post($url, [
                'headers' => ['X-Boudica-Talk-Token' => $token],
                'json' => ['talk_user' => $email],
                'timeout' => 15,
                'verify' => false,
                // Boudica is on the private network: without this Nextcloud
                // refuses the call ("violates local access rules").
                'nextcloud' => ['allow_local_address' => true],
            ]);
            $data = json_decode((string)$response->getBody(), true);
        } catch (\Throwable $e) {
            // The kind of error only: its text can hold the person's address.
            $this->logger->warning('RagStorageMountListener: Boudica did not answer (' . get_class($e) . '), knowledge base mounted at a later sign-in', ['app' => 'boudicaai']);
            return null;
        }
        $folder = is_array($data) && ($data['success'] ?? false) ? (string)($data['folder'] ?? '') : '';
        if (preg_match(self::FOLDER_RE, $folder) !== 1) {
            $this->logger->warning('RagStorageMountListener: Boudica gave no knowledge base folder, mounted at a later sign-in', ['app' => 'boudicaai']);
            return null;
        }
        return $folder;
    }
}
