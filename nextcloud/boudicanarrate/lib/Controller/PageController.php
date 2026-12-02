<?php

namespace OCA\BoudicaNarrate\Controller;

use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\FeaturePolicy;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IConfig;
use OCP\IRequest;
use OCP\IUserSession;

class PageController extends Controller {

    public function __construct(
        string $appName,
        IRequest $request,
        private IConfig $config,
        private IUserSession $userSession,
    ) {
        parent::__construct($appName, $request);
    }

    /**
     * The app shell; all logic is in JS (js/src). Same endpoint setting and
     * key pre-seed as boudicaagent's PageController.
     * @NoAdminRequired
     * @NoCSRFRequired
     */
    public function index(): TemplateResponse {
        $endpoint = $this->config->getAppValue('boudicaai', 'api_endpoint', 'https://boudi.ca/api/boudica/chat');
        $apiBase = preg_replace('#/chat/?$#', '', $endpoint);

        $uid = $this->userSession->getUser()?->getUID() ?? '';
        $apiKey = $uid !== '' ? $this->config->getUserValue($uid, 'boudicaai', 'boudica_api_key', '') : '';

        $response = new TemplateResponse('boudicanarrate', 'main', [
            'boudica_api_base' => $apiBase,
            'boudica_provisioned_key' => $apiKey,
            'boudica_provisioned_email' => $uid,
        ]);

        // The video and each spoken line are played from blob: URLs made in
        // the browser (the files come from the server in pieces).
        $csp = new ContentSecurityPolicy();
        $csp->addAllowedMediaDomain('blob:');
        $response->setContentSecurityPolicy($csp);

        // Recording notes over the video and recording your own voice need the
        // microphone on this page (Nextcloud turns it off by default).
        $fp = new FeaturePolicy();
        $fp->addAllowedMicrophoneDomain('\'self\'');
        $response->setFeaturePolicy($fp);

        return $response;
    }
}
