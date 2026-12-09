<?php

declare(strict_types=1);

namespace OCA\BoudicaAi\Controller;

use OCA\BoudicaAi\Service\MeetingBriefService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\FrontpageRoute;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\OpenAPI;
use OCP\AppFramework\Http\RedirectResponse;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IConfig;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;

/**
 * Meeting briefs on/off: the person's own page (linked from every brief
 * email) and the admin switch + lead time (form on the Boudica AI admin
 * settings page). Showing the page changes nothing; only the POSTs do.
 */
class BriefController extends Controller {

    public function __construct(
        string $appName,
        IRequest $request,
        private MeetingBriefService $briefs,
        private IUserSession $session,
        private IConfig $config,
        private IURLGenerator $urls,
    ) {
        parent::__construct($appName, $request);
    }

    #[NoCSRFRequired]
    #[NoAdminRequired]
    #[OpenAPI(OpenAPI::SCOPE_IGNORE)]
    #[FrontpageRoute(verb: 'GET', url: '/brief')]
    public function index(): TemplateResponse {
        $uid = (string)$this->session->getUser()?->getUID();
        return new TemplateResponse('boudicaai', 'brief', [
            'off' => $this->briefs->userOff($uid),
            'site_on' => $this->briefs->enabled(),
            'lead' => $this->briefs->leadMinutes(),
        ]);
    }

    #[NoAdminRequired]
    #[OpenAPI(OpenAPI::SCOPE_IGNORE)]
    #[FrontpageRoute(verb: 'POST', url: '/brief')]
    public function save(string $off = 'no'): RedirectResponse {
        $uid = (string)$this->session->getUser()?->getUID();
        if ($uid !== '') {
            $this->briefs->setUserOff($uid, $off === 'yes');
        }
        return new RedirectResponse($this->urls->linkToRoute('boudicaai.brief.index'));
    }

    /** Admin only (no NoAdminRequired). */
    #[OpenAPI(OpenAPI::SCOPE_IGNORE)]
    #[FrontpageRoute(verb: 'POST', url: '/brief/admin')]
    public function saveAdmin(string $enabled = 'no', string $lead = '15'): RedirectResponse {
        $this->config->setAppValue('boudicaai', 'meeting_brief_enabled', $enabled === 'yes' ? 'yes' : 'no');
        $this->config->setAppValue('boudicaai', 'meeting_brief_lead_minutes', (string)max(5, min(120, (int)$lead ?: 15)));
        return new RedirectResponse($this->urls->linkToRoute('settings.AdminSettings.index', ['section' => 'boudicaai']));
    }
}
