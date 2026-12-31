<?php

namespace OCA\BoudicaHomework\Controller;

use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\DataResponse;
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
     * The page; the rest is in js/src. Same endpoint setting and key pre-seed
     * as boudicapod's PageController.
     * @NoAdminRequired
     * @NoCSRFRequired
     */
    public function index(): TemplateResponse {
        $endpoint = $this->config->getAppValue('boudicaai', 'api_endpoint', 'https://boudi.ca/api/boudica/chat');
        $uid = $this->userSession->getUser()?->getUID() ?? '';
        $mine = fn (string $app, string $key): string => $uid !== '' ? $this->config->getUserValue($uid, $app, $key, '') : '';

        return new TemplateResponse('boudicahomework', 'main', [
            'boudica_api_base' => preg_replace('#/chat/?$#', '', $endpoint),
            'boudica_provisioned_key' => $mine('boudicaai', 'boudica_api_key'),
            'boudica_provisioned_email' => $uid,
            'school' => $mine('boudicahomework', 'school'),
            'year' => $mine('boudicahomework', 'year'),
        ]);
    }

    /**
     * The school system and year, as the Boudica server lists them. Only kept
     * here: the server checks them against its list with every question.
     * @NoAdminRequired
     */
    public function saveYear(string $school = '', string $year = ''): DataResponse {
        $uid = $this->userSession->getUser()?->getUID() ?? '';
        if ($uid === '' || !preg_match('/^[a-z_]{2,30}$/', $school) || !preg_match('/^[A-Za-z0-9 ]{1,20}$/', $year)) {
            return new DataResponse(['success' => false], Http::STATUS_BAD_REQUEST);
        }
        $this->config->setUserValue($uid, 'boudicahomework', 'school', $school);
        $this->config->setUserValue($uid, 'boudicahomework', 'year', $year);
        return new DataResponse(['success' => true]);
    }
}
