const express = require('express');
const multer = require('multer');
const { fail } = require('../services/partner-project-policy');
const {
  createSustainabilityAccounts,
} = require('../services/sustainability-accounts.service');
const { createAccountDeletion } = require('../services/account-deletion.service');
function createSustainabilityRouter({ db, consumerDb, auth, options = {}, getBucket, logger = console }) {
  const router = express.Router(),
    service = createSustainabilityAccounts({ db, consumerDb, auth, getBucket, ...options });
  const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
  const { createAccessRequests } = require('../services/access-requests.service');
  const accessRequests = createAccessRequests({ db, consumerDb: process.env.API_SERVICE_SURFACE === 'partner' ? db : consumerDb, auth });
  const accountDeletion = createAccountDeletion({ db, auth, getBucket, logger });
  const wrap = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res)).catch(next);
  // The shared API owns consumer rewards. Partner writes run on the dedicated
  // Partner service, which already has write access to the Partner database.
  const partnerWriteBase = process.env.PARTNER_ADMIN_API_BASE_URL?.replace(/\/$/, '');
  const sharedSurface = process.env.API_SERVICE_SURFACE !== 'partner' && consumerDb !== db;
  async function partnerWrite(req, path, method, body) {
    let response;
    try {
      const destination = new URL(partnerWriteBase);
      if (destination.protocol !== 'https:' || destination.username || destination.password || destination.search || destination.hash) throw new Error('Invalid URL');
      response = await fetch(partnerWriteBase + path, {
        method, redirect: 'error', headers: { authorization: req.headers.authorization, 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000),
      });
    } catch (_) { fail(503, 'The Partner organisation service is unavailable. Try again.'); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) fail(response.status, data.message || 'The Partner organisation request failed.');
    return data;
  }
  async function saveAdminOrganisation(req, target) {
    const kind = target?.kind || req.body?.kind;
    if (kind === 'sustainability' && sharedSurface && !partnerWriteBase)
      fail(503, 'The Partner organisation write service is not configured.');
    if (kind === 'sustainability' && partnerWriteBase) {
      const path = target ? `/admin/organisations/sustainability/${encodeURIComponent(target.id)}` : '/admin/organisations';
      return partnerWrite(req, path, target ? 'PATCH' : 'POST', req.body);
    }
    if (kind === 'rewards' && process.env.API_SERVICE_SURFACE === 'partner')
      fail(403, 'Manage consumer rewards organisations through the shared API.');
    const result = await service.adminSaveOrganisation(req.identity, target, req.body);
    if (kind === 'rewards') {
      const org = result.organisation;
      try {
        const mirror = { name: org.name, logoUrl: org.logoUrl, status: org.status };
        if (partnerWriteBase) await partnerWrite(req, `/admin/rewards-mirror/${encodeURIComponent(org.id)}`, 'POST', mirror);
        else await service.adminSyncRewardsOrganisation(req.identity, org.id, mirror);
      } catch (_) {
        result.warning = 'Saved to consumer rewards. The Partner copy could not be updated.';
      }
    }
    return result;
  }
  router.post('/invitations/lookup', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.lookupEmailInvitations(req.body.email));
  }));
  router.post(
    '/invitations/validate',
    wrap(async (req, res) =>
      res.json(await service.validateInvitation(req.body.token))
    )
  );
  router.post('/email-verification/send', wrap(async (req, res) => res.json(await service.sendEmailVerificationCode(req.body))));
  router.post('/email-verification/verify', wrap(async (req, res) => res.json(await service.verifyEmailVerificationCode(req.body))));
  router.post('/password/reset', wrap(async (req, res) => res.json(await service.resetPassword(req.body))));
  // A working email landing page also supports mobile builds without universal links.
  // Tokens stay out of subresource referrers and the browser must not cache invite details.
  router.get(
    '/join',
    wrap(async (req, res) => {
      res.set({
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
      });
      const value = await service.validateInvitation(req.query.token);
      const roleDescription = value.initialOwner
        ? 'the first sustainability organisation owner.'
        : value.role === 'sustainability_service_provider'
        ? 'the sustainability service provider owner.'
        : value.role === 'sustainability_action_owner'
        ? value.retainFormerOwner ? 'the new sustainability action owner. Accepting transfers ownership and changes the current owner to Admin.' : 'the new sustainability action owner. Accepting this invitation transfers ownership, deactivates the current owner, and disables their Firebase sign-in.'
        : `an organisation ${({ org_owner: 'owner', org_admin: 'admin', org_member: 'member', org_analyst: 'analyst' })[value.role] || 'member'}`;
      const escape = (value) =>
        String(value).replace(
          /[&<>"']/g,
          (c) =>
            ({
              '&': '&amp;',
              '<': '&lt;',
              '>': '&gt;',
              '"': '&quot;',
              "'": '&#39;',
            })[c]
        );
      res
        .set({
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Robots-Tag': 'noindex, nofollow',
        })
        .type('html')
        .send(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Join iampuviyan Partner</title><style>body{background:#1a1a1a;color:#fff;font:16px system-ui;padding:32px;line-height:1.6}main{max-width:480px;margin:48px auto}small{color:#48c84f;letter-spacing:3px}textarea{box-sizing:border-box;width:100%;padding:14px;background:#232323;color:#fff;border:1px solid #48c84f;border-radius:8px;word-break:break-all}p{color:#ccc}</style></head><body><main><small>IAMPuVIYAN PARTNER</small><h1>You’re invited</h1><p>Join ${escape(value.organisation.name)} as ${escape(roleDescription)}.</p><p>Open <strong>iampuviyan Partner</strong>, choose <strong>I have an invitation</strong>, and paste this invitation token to create your email/password account.</p><textarea aria-label="Invitation token" readonly rows="3">${escape(req.query.token)}</textarea><p>Use ${escape(value.email)} when signing up. This invitation can be used once and expires on ${escape(value.expiresAt.slice(0, 10))}.</p></main></body></html>`
        );
    })
  );
  router.post('/access-requests', wrap(async (req, res) => {
    const result = sharedSurface
      ? await partnerWrite(req, '/access-requests', 'POST', req.body)
      : await accessRequests.submit(req.body);
    res.status(201).json(result);
  }));
  router.use((req, _res, next) =>
    Promise.resolve()
      .then(async () => {
        const token = /^Bearer (\S+)$/.exec(
          req.headers.authorization || ''
        )?.[1];
        if (!token) fail(401, 'Please sign in to continue.');
        let d;
        try {
          d = await auth.verifyIdToken(token, true);
        } catch (_) {
          fail(401, 'Your session has expired. Sign in again.');
        }
        req.identity = {
          uid: d.uid,
          email: d.email || '',
          signInProvider: d.firebase?.sign_in_provider,
          authTime: d.auth_time,
        };
      })
      .then(() => next(), next)
  );
  router.post(
    '/registrations',
    wrap(async (req, res) => {
      const result = await service.register(req.identity, req.body);
      res.status(result.created ? 201 : 200).json(result);
    })
  );
  async function adminTeamRequest(req, suffix, method, local) {
    if (partnerWriteBase) return partnerWrite(req, suffix, method, req.body);
    if (sharedSurface) fail(503, 'The Partner organisation write service is not configured.');
    return local();
  }
  router.get('/admin/tree-pricing', wrap(async (req, res) => {
    if (sharedSurface) {
      if (!partnerWriteBase) fail(503, 'Partner pricing service is not configured.');
      return res.json(await partnerWrite(req, '/admin/tree-pricing', 'GET'));
    }
    res.json(await service.pricingAdmin(req.identity));
  }));
  router.put('/admin/tree-pricing', wrap(async (req, res) => {
    if (sharedSurface) {
      if (!partnerWriteBase) fail(503, 'Partner pricing service is not configured.');
      return res.json(await partnerWrite(req, '/admin/tree-pricing', 'PUT', req.body));
    }
    res.json(await service.pricingAdmin(req.identity, req.body));
  }));
  router.get('/admin/organisations/:id/team', wrap(async (req, res) =>
    res.json(await service.adminTeam(req.identity, req.params.id))));
  router.post('/admin/organisations/:id/team/invitations/:invitationId/revoke', wrap(async (req, res) =>
    res.json(await adminTeamRequest(req, `/admin/organisations/${encodeURIComponent(req.params.id)}/team/invitations/${encodeURIComponent(req.params.invitationId)}/revoke`, 'POST',
      () => service.adminRevokeTeamInvitation(req.identity, req.params.id, req.params.invitationId)))));
  router.patch('/admin/organisations/:id/team/:uid', wrap(async (req, res) =>
    res.json(await adminTeamRequest(req, `/admin/organisations/${encodeURIComponent(req.params.id)}/team/${encodeURIComponent(req.params.uid)}`, 'PATCH',
      () => service.adminUpdateTeamMember(req.identity, req.params.id, req.params.uid, req.body)))));
  router.post('/admin/organisations/:id/team/invitations', wrap(async (req, res) =>
    res.status(201).json(await adminTeamRequest(req, `/admin/organisations/${encodeURIComponent(req.params.id)}/team/invitations`, 'POST',
      () => service.adminInviteTeam(req.identity, req.params.id, req.body)))));
  router.get('/admin/access-requests', wrap(async (req, res) =>
    res.json(await accessRequests.list(req.identity))));
  router.post('/admin/access-requests/import', wrap(async (req, res) =>
    res.json(await accessRequests.importLegacy(req.identity, req.body.id, req.body.data))));
  router.post('/admin/access-requests/:id/review', wrap(async (req, res) => {
    const id = req.params.id;
    if (sharedSurface && id.startsWith('consumer-')) {
      const legacy = await accessRequests.legacy(req.identity, id.slice(9));
      if (legacy.status !== 'pending') fail(409, 'This request has already been reviewed.');
      const { raw, ...safe } = legacy;
      const imported = await partnerWrite(req, '/admin/access-requests/import', 'POST', {
        id: legacy.sourceId, data: { ...raw, status: 'pending' }
      });
      const result = await partnerWrite(req, '/admin/access-requests/' + encodeURIComponent(imported.id.slice(8)) + '/review', 'POST', req.body);
      await accessRequests.markLegacy(req.identity, legacy.sourceId, result.status);
      return res.json(result);
    }
    const localId = id.startsWith('partner-') ? id.slice(8) : id;
    const result = sharedSurface
      ? await partnerWrite(req, '/admin/access-requests/' + encodeURIComponent(localId) + '/review', 'POST', req.body)
      : await accessRequests.review(req.identity, localId, req.body);
    res.json(result);
  }));
  router.get('/admin/dashboard', wrap(async (req, res) =>
    res.json(await service.adminDashboard(req.identity))));
  router.get('/admin/organisations', wrap(async (req, res) => {
    const result = await service.adminOrganisations(req.identity);
    if (sharedSurface && partnerWriteBase) {
      // The Partner runtime owns the branding bucket and can sign its objects.
      try {
        const partner = await partnerWrite(req, '/admin/organisations', 'GET');
        const logos = new Map(partner.organisations.map(o => [o.kind + ':' + o.id, o.logoUrl]));
        result.organisations = result.organisations.map(o => ({
          ...o, logoUrl: logos.get(o.kind + ':' + o.id) || o.logoUrl,
        }));
      } catch (_) {
        logger.warn('Partner logo resolution is temporarily unavailable.');
      }
    }
    res.json(result);
  }));
  router.post('/admin/organisations', wrap(async (req, res) =>
    res.status(201).json(await saveAdminOrganisation(req, null))));
  router.patch('/admin/organisations/:kind/:id', wrap(async (req, res) =>
    res.json(await saveAdminOrganisation(req, req.params))));
  router.post('/admin/organisations/:id/owner-invitation', wrap(async (req, res) =>
    res.status(201).json(partnerWriteBase
      ? await partnerWrite(req, `/admin/organisations/${encodeURIComponent(req.params.id)}/owner-invitation`, 'POST', req.body)
      : sharedSurface ? fail(503, 'The Partner organisation write service is not configured.')
      : await service.adminInviteOwner(req.identity, req.params.id, req.body))));
  router.post('/admin/rewards-mirror/:id', wrap(async (req, res) =>
    res.json(await service.adminSyncRewardsOrganisation(req.identity, req.params.id, req.body))));
  router.get('/organisations', wrap(async (req, res) => res.json(await service.listOwnOrganisations(req.identity))));
  router.post('/organisations', wrap(async (req, res) => res.status(201).json(await service.createOwnOrganisation(req.identity, req.body))));
  router.post('/organisations/:id/switch', wrap(async (req, res) => res.json(await service.switchOrganisation(req.identity, req.params.id))));
  router.get(
    '/account',
    wrap(async (req, res) => res.json(await service.account(req.identity)))
  );
  router.patch(
    '/account',
    wrap(async (req, res) =>
      res.json(await service.profile(req.identity, req.body))
    )
  );
  router.patch('/organisation', wrap(async (req, res) =>
    res.json(await service.organisationProfile(req.identity, req.body))
  ));
  router.post('/organisations/:id/logo', logoUpload.single('logo'), wrap(async (req, res) =>
    res.json(await service.uploadOrganisationLogo(req.identity, req.file, req.params.id))));
  router.post('/organisation/logo', logoUpload.single('logo'), wrap(async (req, res) =>
    res.json(await service.uploadOrganisationLogo(req.identity, req.file))
  ));
  router.delete('/account', wrap(async (req, res) =>
    res.json(await accountDeletion.deleteAccount(req.identity, req.body?.confirmation))
  ));
  router.get(
    '/members',
    wrap(async (req, res) => res.json(await service.listMembers(req.identity)))
  );
  router.patch(
    '/members/:uid',
    wrap(async (req, res) =>
      res.json(
        await service.updateMember(req.identity, req.params.uid, req.body)
      )
    )
  );
  router.get(
    '/invitations',
    wrap(async (req, res) =>
      res.json(await service.listInvitations(req.identity))
    )
  );
  router.get('/providers/search', wrap(async (req, res) => res.json(await service.searchProviders(req.identity, req.query.q))));
  router.get('/collaborators', wrap(async (req, res) => res.json(await service.listCollaborators(req.identity))));
  router.post('/collaborators', wrap(async (req, res) => res.status(201).json(await service.addCollaborator(req.identity, req.body))));
  router.patch('/collaborators/:providerOrgId', wrap(async (req, res) => res.json(await service.updateCollaborator(req.identity, req.params.providerOrgId, req.body))));
  router.post(
    '/invitations',
    wrap(async (req, res) =>
      res.status(201).json(await service.invite(req.identity, req.body))
    )
  );
  router.post(
    '/invitations/:id/renew',
    wrap(async (req, res) =>
      res.json(
        await service.changeInvitation(req.identity, req.params.id, false)
      )
    )
  );
  router.post(
    '/invitations/:id/revoke',
    wrap(async (req, res) =>
      res.json(
        await service.changeInvitation(req.identity, req.params.id, true)
      )
    )
  );
  router.post(
    '/invitations/accept',
    wrap(async (req, res) =>
      res
        .status(201)
        .json(await service.acceptInvitation(req.identity, req.body))
    )
  );
  return router;
}
module.exports = { createSustainabilityRouter };
