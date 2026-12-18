const crypto = require('node:crypto');
const { fail, text } = require('./partner-project-policy');
const ACTION_OWNER = 'sustainability_action_owner';
const SERVICE_PROVIDER = 'sustainability_service_provider';
const INVITED_ROLES = ['org_admin', 'org_member', 'org_analyst'];
const ADMIN_TEAM_ROLES = ['org_owner', ...INVITED_ROLES];
const OWNER_INVITABLE_ROLES = [...INVITED_ROLES, ACTION_OWNER];
const OWNER_ROLES = [ACTION_OWNER, SERVICE_PROVIDER];
const PROVIDER_SERVICES = ['Implementation and support', 'Audit and assurance', 'NGO services', 'ESG services', 'Environmental services'];
const DEFAULT_BLOCKED_SIGNUP_DOMAINS = [
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.in', 'ymail.com',
  'rediffmail.com', 'rediff.com', 'hotmail.com', 'hotmail.co.in', 'outlook.com',
  'outlook.in', 'live.com', 'live.in', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'zohomail.com', 'zohomail.in',
  'gmx.com', 'mail.com', 'yandex.com', 'tuta.com', 'tutanota.com',
];
const hasAccountType = (org, type) => org?.accountType === type || org?.accountTypes?.includes(type) === true;
const membershipV2 = (value) => value?.membershipVersion === 2;
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
    fail(400, 'Invalid identifier.');
  return value;
}
function email(value) {
  const result = text(value, 'Email', 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result))
    fail(400, 'Enter a valid email.');
  return result;
}
function fields(body, allowed) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((k) => !allowed.includes(k))
  )
    fail(400, 'Unsupported request fields.');
}
function details(body, { optionalTitle = false } = {}) {
  const firstName = text(body.firstName, 'First name', 100);
  const lastName = text(body.lastName, 'Last name', 100);
  return {
    firstName,
    lastName,
    title: optionalTitle && (body.title == null || body.title === '') ? '' : text(body.title, 'Organisation title', 150),
    name: `${firstName} ${lastName}`,
  };
}
function member(uid, data) {
  return {
    uid,
    email: data.email,
    firstName: data.firstName,
    lastName: data.lastName,
    name: data.name,
    title: data.title,
    lineOfBusiness: data.lineOfBusiness || null,
    accountTypes: data.accountTypes || data.roles || [data.role],
    serviceTypes: data.serviceTypes || [],
    photoURL: data.photoURL || null,
    orgId: data.orgId,
    role: data.role,
    roles: data.roles,
    status: data.status,
    version: data.revision,
  };
}
function organisation(id, data, resolvedLogoUrl = null) {
  return {
    id,
    name: data.name,
    logoUrl: resolvedLogoUrl || data.logoUrl || null,
    accountType: data.accountType,
    accountTypes: data.accountTypes || [data.accountType],
    lineOfBusiness: data.lineOfBusiness || null,
    serviceType: data.serviceType || null,
    serviceTypes: data.serviceTypes || (data.serviceType ? [data.serviceType] : []),
    status: data.status,
  };
}
function invitation(doc) {
  const d = doc.data();
  return {
    id: doc.id,
    email: d.email,
    role: d.role,
    orgId: d.orgId,
    orgName: d.orgName,
    used: d.used,
    revoked: d.revoked,
    expiresAt: d.expiresAt,
    createdAt: d.createdAt,
  };
}
// ID tokens must represent an actual email/password sign-in, not a linked Google or custom-token session.
async function requirePasswordIdentity(auth, identity) {
  if (!identity || identity.signInProvider !== 'password')
    fail(403, 'Sign in with email and password for this account.');
  const record = await auth.getUser(identity.uid);
  const providers = record.providerData || [];
  if (
    record.disabled ||
    !providers.some((p) => p.providerId === 'password') ||
    email(record.email) !== email(identity.email)
  ) {
    fail(403, 'An active email/password identity is required. Google-only accounts are not supported in this app.');
  }
  return { uid: record.uid, email: email(record.email) };
}
function createSustainabilityAccounts({
  db,
  consumerDb = db,
  auth,
  getBucket,
  now = () => new Date(),
  signupUrl = process.env.PARTNER_APP_SIGNUP_URL,
  sendInvitation = (data) =>
    require('./email.service').sendSignupLinkEmail(data),
  sendEmailOtp = (data) =>
    require('./email.service').sendEmailVerificationCode(data),
  randomOtp = () => crypto.randomInt(0, 1000000).toString().padStart(6, '0'),
  randomId = () => crypto.randomUUID().replace(/-/g, ''),
} = {}) {
  const users = db.collection('partnerUsers'),
    v2Users = db.collection('partnerV2Users'),
    orgs = db.collection('organizations');
  const invites = db.collection('partnerV2Invitations'),
    keys = db.collection('partnerV2InvitationKeys'),
    collaborators = db.collection('partnerV2Collaborators'),
    emailOtps = db.collection('partnerV2EmailOtps'),
    orgMemberships = db.collection('partnerV2OrgMemberships');
  const legacy = (uid) => db.collection('partner_users').doc(uid);
  const time = () => now().toISOString();
  async function resolvedOrganisationLogo(data) {
    if (data?.logoStoragePath && typeof getBucket === 'function') {
      try {
        const [url] = await getBucket().file(data.logoStoragePath).getSignedUrl({
          action: 'read',
          expires: Date.now() + 7 * 24 * 60 * 60 * 1000,
        });
        return url;
      } catch (_) {
        // A runtime without signing permission may still have a public URL.
      }
    }
    return data?.logoUrl || data?.logo || data?.imageUrl || null;
  }
  function audit(tx, uid, action, orgId, target, data = {}) {
    tx.create(db.collection('partnerUserAudit').doc(), {
      actorUid: uid,
      action,
      orgId,
      target,
      ...data,
      createdAt: time(),
    });
  }
  const otpPurpose = (invitationId, purpose = 'registration') =>
    invitationId ? `invitation:${invitationId}` : purpose;
  const otpRef = (address, purpose) => emailOtps.doc(hash(`${address}:${purpose}`));
  async function requireAllowedSignupEmail(address) {
    const domain = address.split('@').pop();
    const policySnapshot = await db.collection('partnerAppConfig').doc('signupEmailPolicy').get();
    const policy = policySnapshot.exists ? policySnapshot.data() : {};
    const domainList = (value) => Array.isArray(value)
      ? value.map((item) => String(item).trim().toLowerCase()).filter(Boolean)
      : [];
    const matches = (list) => list.some((item) => domain === item || domain.endsWith(`.${item}`));
    const allowed = domainList(policy.allowedDomains);
    if (matches(allowed) || domain === 'gov.in' || domain.endsWith('.gov.in') ||
        domain === 'nic.in' || domain.endsWith('.nic.in')) return;

    const blocked = new Set([
      ...DEFAULT_BLOCKED_SIGNUP_DOMAINS,
      ...domainList(policy.blockedDomains),
      ...domainList(policy.disposableDomains),
    ]);
    if (!matches([...blocked])) return;

    const requests = await db.collection('signupRequests')
      .where('email', '==', address)
      .limit(20)
      .get();
    if (requests.docs.some((doc) => doc.data()?.status === 'approved')) return;
    fail(400, 'Use your work email. If your organization does not have one, submit a Get started request.');
  }
  const otpDigest = (ref, code) => hash(`${process.env.ORG_INVITE_CODE_SALT || process.env.JWT_SECRET || 'local-email-otp'}:${ref.id}:${code}`);
  async function consumeEmailVerification(tx, address, token, invitationId = null) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,}$/.test(token))
      fail(403, 'Verify your email with the one-time code before continuing.');
    const ref = otpRef(address, otpPurpose(invitationId)), doc = await tx.get(ref), data = doc.data();
    if (!doc.exists || !data.verified || data.consumedAt || data.email !== address || data.purpose !== otpPurpose(invitationId) || data.verificationTokenHash !== hash(token) || Date.parse(data.expiresAt) <= now().getTime())
      fail(403, 'Your email verification expired or was already used. Request a new code.');
    tx.update(ref, { consumedAt: time(), verificationTokenHash: null });
  }
  async function session(identity) {
    return requirePasswordIdentity(auth, identity);
  }
  async function membershipDoc(tx, uid) {
    const scoped = await tx.get(v2Users.doc(uid));
    if (scoped.exists) return scoped;
    return tx.get(users.doc(uid));
  }
  const orgMembershipRef = (uid, orgId) => orgMemberships.doc(hash(uid + ':' + orgId));
  async function membershipForOrg(tx, uid, orgId) {
    const active = await membershipDoc(tx, uid);
    if (active.exists && membershipV2(active.data()) && active.data().orgId === orgId) return active;
    return tx.get(orgMembershipRef(uid, orgId));
  }
  async function access(tx, identity, owner = false) {
    const doc = await membershipDoc(tx, identity.uid);
    const user = doc.data();
    if (!doc.exists || !membershipV2(user) || user.status !== 'active')
      fail(403, 'An active sustainability membership is required.');
    const org = await tx.get(orgs.doc(identifier(user.orgId)));
    if (
      !org.exists ||
      !membershipV2(org.data()) ||
      org.data().status !== 'active'
    )
      fail(403, 'The organisation is not active.');
    if (owner && (!OWNER_ROLES.includes(org.data().accountType) ||
      user.role !== org.data().accountType || !org.data().ownerUids?.includes(identity.uid))) {
      fail(
        403,
        'Only the organisation owner can invite and manage members.'
      );
    }
    return { doc, user, org, orgId: org.id };
  }
  async function teamAccess(tx, who) {
    const c = await access(tx, who);
    const owner = c.org.data().ownerUids?.includes(who.uid) && c.user.role === c.org.data().accountType;
    if (!owner && c.user.role !== 'org_admin') fail(403, 'Only an owner or admin can manage the team.');
    return { ...c, isOwner: !!owner };
  }
  function url(token) {
    let base;
    try {
      base = new URL(signupUrl);
    } catch (_) {
      fail(
        503,
        'Configure PARTNER_APP_SIGNUP_URL for the new signup screen before sending invitations.'
      );
    }
    if (
      base.protocol !== 'https:' ||
      base.username ||
      base.password ||
      base.hash
    )
      fail(503, 'Configure a valid HTTPS signup URL.');
    base.searchParams.set('flow', 'sustainability-v2');
    base.searchParams.set('token', token);
    return base.toString();
  }
  async function deliver(data, link) {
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
    try {
      const result = await sendInvitation({
        to: data.email,
        name: 'partner',
        orgName: escape(data.orgName),
        signupUrl: link,
      });
      return {
        emailSent: result?.success === true,
        ...(result?.success
          ? {}
          : {
              emailError:
                'Invitation saved; delivery failed. Renew it to retry email delivery.',
            }),
      };
    } catch (_) {
      return {
        emailSent: false,
        emailError:
          'Invitation saved; delivery failed. Renew it to retry email delivery.',
      };
    }
  }
  function checkLink(data) {
    if (
      !data ||
      data.used ||
      data.revoked ||
      !Number.isFinite(Date.parse(data.expiresAt)) ||
      Date.parse(data.expiresAt) <= now().getTime()
    )
      fail(409, 'The invitation is expired, revoked or already used.');
    if (!OWNER_INVITABLE_ROLES.includes(data.role) &&
        !(data.adminManaged === true && data.role === 'org_owner') &&
        !(data.initialOwner === true && data.role === SERVICE_PROVIDER))
      fail(403, 'This invitation cannot grant that role.');
  }
  async function linkIn(tx, ref, token) {
    const doc = await tx.get(ref),
      data = doc.data();
    if (!doc.exists || (token !== null && data.tokenHash !== hash(token)))
      fail(404, 'Invalid invitation.');
    checkLink(data);
    const org = await tx.get(orgs.doc(identifier(data.orgId)));
    if (data.adminManaged === true) {
      const issuer = await tx.get(users.doc(identifier(data.createdBy)));
      const actor = issuer.data();
      if (!org.exists || !membershipV2(org.data()) || org.data().status !== 'active' ||
          !issuer.exists || (actor.status && actor.status !== 'active') ||
          ![...(Array.isArray(actor.roles) ? actor.roles : []), actor.role].includes('puviyan_admin') ||
          (data.role === 'org_owner' && org.data().adminOwnerInvitationId !== ref.id))
        fail(403, 'This team invitation is no longer authorized.');
      return { data, org, doc };
    }
    if (data.initialOwner === true) {
      const issuer = await tx.get(users.doc(identifier(data.createdBy)));
      const actor = issuer.data();
      if (!org.exists || !membershipV2(org.data()) || org.data().status !== 'active' ||
          (org.data().ownerUids || []).length || org.data().initialOwnerInvitationId !== ref.id ||
          data.role !== org.data().accountType || !issuer.exists ||
          (actor.status && actor.status !== 'active') ||
          ![...(Array.isArray(actor.roles) ? actor.roles : []), actor.role].includes('puviyan_admin'))
        fail(403, 'This initial owner invitation is no longer authorized.');
      return { data, org, doc };
    }
    const issuer = await membershipDoc(tx, identifier(data.createdBy));
    if (
      !org.exists ||
      !membershipV2(org.data()) ||
      org.data().status !== 'active' ||
      !OWNER_ROLES.includes(org.data().accountType) ||
      !issuer.exists ||
      !membershipV2(issuer.data()) ||
      issuer.data().status !== 'active' ||
      issuer.data().orgId !== org.id ||
      !((issuer.data().role === org.data().accountType && org.data().ownerUids?.includes(issuer.id)) ||
        (issuer.data().role === 'org_admin' && ['org_member', 'org_analyst'].includes(data.role)))
    )
      fail(403, 'An active action owner must renew this invitation.');
    return { data, org, doc };
  }
  async function findLink(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token))
      fail(400, 'Invalid invitation token.');
    const found = await invites
      .where('tokenHash', '==', hash(token))
      .limit(1)
      .get();
    if (!found.docs.length) fail(404, 'Invalid invitation.');
    return found.docs[0].ref;
  }
  // An email lookup never returns the invitation secret. Joining still requires
  // an OTP bound to this invitation and an authenticated matching email.
  async function invitationForEmail(id, address) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
      fail(400, 'Invalid invitation.');
    const ref = invites.doc(id);
    const result = await db.runTransaction(tx => linkIn(tx, ref, null));
    if (result.data.email !== address) fail(403, 'Use the invited email address.');
    return ref;
  }
  async function requirePortalAdmin(who, tx = null) {
    const ref = users.doc(who.uid);
    const snapshot = tx ? await tx.get(ref) : await ref.get();
    const data = snapshot.data();
    if (!snapshot.exists || (data.status && data.status !== 'active') ||
        ![...(Array.isArray(data.roles) ? data.roles : []), data.role].includes('puviyan_admin'))
      fail(403, 'Puviyan administrator access is required.');
  }
  function adminLogo(value) {
    if (value == null || value === '') return null;
    let parsed;
    try { parsed = new URL(value); } catch (_) { fail(400, 'Use a valid HTTPS logo URL.'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || value.length > 2048)
      fail(400, 'Use a valid HTTPS logo URL.');
    return value;
  }
  function adminDate(value) {
    return value?.toDate?.()?.toISOString() || (value instanceof Date ? value.toISOString() : value || null);
  }
  async function adminView(doc, kind) {
    const d = doc.data();
    return {
      id: doc.id, kind, name: d.name || doc.id,
      logoUrl: kind === 'sustainability' ? await resolvedOrganisationLogo(d) : d.logoUrl || null,
      status: d.status || 'active', createdAt: adminDate(d.createdAt),
      updatedAt: adminDate(d.updatedAt),
      accountTypes: [...new Set([...(Array.isArray(d.accountTypes) ? d.accountTypes : []), d.accountType].filter(v => typeof v === 'string' && v))],
      lineOfBusiness: d.lineOfBusiness || null,
      serviceTypes: d.serviceTypes || (d.serviceType ? [d.serviceType] : []),
      ownerPending: kind === 'sustainability' && !(d.ownerUids || []).length,
    };
  }
  function adminTypes(body) {
    const types = Array.isArray(body.accountTypes) ? [...new Set(body.accountTypes)] : [];
    if (!types.length || types.some(t => !OWNER_ROLES.includes(t)))
      fail(400, 'Select action owner, service provider or both.');
    const services = Array.isArray(body.serviceTypes) ? [...new Set(body.serviceTypes)] : [];
    if (types.includes(SERVICE_PROVIDER) && (!services.length || services.some(t => !PROVIDER_SERVICES.includes(t))))
      fail(400, 'Choose at least one supported service category.');
    if (!types.includes(SERVICE_PROVIDER) && services.length) fail(400, 'Service categories require a service provider.');
    return { accountTypes: types, accountType: types.includes(ACTION_OWNER) ? ACTION_OWNER : SERVICE_PROVIDER,
      lineOfBusiness: types.includes(ACTION_OWNER) ? text(body.lineOfBusiness, 'Line of business', 150) : null,
      serviceTypes: services, serviceType: services[0] || null };
  }
  return {
    async adminOrganisations(identity) {
      const who = await session(identity);
      await requirePortalAdmin(who);
      const [partner, consumer, legacyMembers, scopedMembers] = await Promise.all([
        orgs.get(), consumerDb.collection('organizations').get(),
        users.get(), v2Users.get(),
      ]);
      const membersByUid = new Map([...legacyMembers.docs, ...scopedMembers.docs].map(d => [d.id, d.data()]));
      const summaries = new Map();
      for (const user of membersByUid.values()) {
        if (!user.orgId) continue;
        const summary = summaries.get(user.orgId) || { memberCount: 0, memberRoles: new Set() };
        if (!user.status || user.status === 'active') {
          summary.memberCount++;
          for (const role of [...(Array.isArray(user.roles) ? user.roles : []), user.role])
            if (typeof role === 'string' && role) summary.memberRoles.add(role);
        }
        summaries.set(user.orgId, summary);
      }
      const rewards = new Map(consumer.docs.filter(d => !membershipV2(d.data())).map(d => [d.id, d]));
      const sustainability = [];
      for (const doc of partner.docs) {
        if (membershipV2(doc.data())) sustainability.push(doc);
        else if (!rewards.has(doc.id)) rewards.set(doc.id, doc);
      }
      const organisations = await Promise.all([
        ...[...rewards.values()].map(d => adminView(d, 'rewards')),
        ...sustainability.map(d => adminView(d, 'sustainability')),
      ]);
      for (const org of organisations) {
        const summary = summaries.get(org.id);
        org.memberCount = summary?.memberCount || 0;
        org.memberRoles = [...(summary?.memberRoles || [])].sort();
      }
      organisations.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return { organisations };
    },
    async adminDashboard(identity) {
      const { organisations } = await this.adminOrganisations(identity);
      const active = organisations.filter(o => String(o.status).trim().toLowerCase() === 'active');
      const rewardOrgs = active.filter(o => o.kind === 'rewards');
      const [publicRewards, details] = await Promise.all([
        consumerDb.collection('rewards').where('orgId', '==', null).get(),
        Promise.all(rewardOrgs.map(async org => {
          const [rewards, redemptions] = await Promise.all([
            consumerDb.collection('rewards').where('orgId', '==', org.id).get(),
            consumerDb.collection('redemptions').where('orgId', '==', org.id).get(),
          ]);
          const count = (snapshot, status) => snapshot.docs.filter(d => d.data().status === status).length;
          return [org.id, {
            rewards: { total: rewards.docs.length, active: count(rewards, 'active') },
            redemptions: { total: redemptions.docs.length, redeemed: count(redemptions, 'redeemed'), reserved: count(redemptions, 'reserved') },
          }];
        })),
      ]);
      const byId = new Map(details);
      return {
        organisations: active.map(org => ({ ...org, ...(org.kind === 'rewards' ? byId.get(org.id) : {}) })),
        publicRewards: { total: publicRewards.docs.length, active: publicRewards.docs.filter(d => d.data().status === 'active').length },
      };
    },
    async adminTeam(identity, id) {
      const who = await session(identity);
      await requirePortalAdmin(who);
      const org = await orgs.doc(identifier(id)).get();
      if (!org.exists || !membershipV2(org.data())) fail(404, 'Sustainability organisation not found.');
      const [a, b, pending] = await Promise.all([
        users.where('orgId', '==', id).get(), v2Users.where('orgId', '==', id).get(),
        invites.where('orgId', '==', id).get(),
      ]);
      const records = new Map([...a.docs, ...b.docs].filter(d => membershipV2(d.data())).map(d => [d.id, d]));
      const owners = new Set(org.data().ownerUids || []);
      return { organisation: { id, name: org.data().name },
        invitations: pending.docs.filter(d => !d.data().used && !d.data().revoked && Date.parse(d.data().expiresAt) > now().getTime()).map(invitation),
        members: [...records.values()].map(d => ({
        ...member(d.id, d.data()), role: owners.has(d.id) ? 'org_owner' : d.data().role,
        version: d.data().revision || 1,
      })) };
    },
    async adminRevokeTeamInvitation(identity, id, invitationId) {
      const who = await session(identity);
      return db.runTransaction(async tx => {
        await requirePortalAdmin(who, tx);
        const ref = invites.doc(identifier(invitationId)), doc = await tx.get(ref);
        const data = doc.data();
        if (!doc.exists || data.orgId !== identifier(id) || data.adminManaged !== true)
          fail(404, 'Invitation not found.');
        if (data.used || data.revoked) fail(409, 'Invitation is no longer pending.');
        const key = keys.doc(identifier(data.keyId)), reservation = await tx.get(key);
        tx.update(ref, { revoked: true, updatedAt: time() });
        if (reservation.exists && reservation.data().invitationId === ref.id) tx.update(key, { revoked: true });
        audit(tx, who.uid, 'sustainability.team.invitation_revoked', id, ref.id);
        return { success: true };
      });
    },
    async adminUpdateTeamMember(identity, id, uid, body) {
      const who = await session(identity);
      fields(body, ['role', 'status', 'version']);
      if (body.role !== undefined && !INVITED_ROLES.includes(body.role)) fail(400, 'Choose Admin, Member or Analyst.');
      if (body.status !== undefined && !['active', 'inactive'].includes(body.status)) fail(400, 'Invalid status.');
      if (!Number.isInteger(body.version) || (!body.role && !body.status)) fail(400, 'A version and change are required.');
      return db.runTransaction(async tx => {
        await requirePortalAdmin(who, tx);
        const org = await tx.get(orgs.doc(identifier(id)));
        const target = await membershipDoc(tx, identifier(uid));
        const old = target.data();
        if (!org.exists || !membershipV2(org.data()) || !target.exists || !membershipV2(old) || old.orgId !== id)
          fail(404, 'Member not found in this organisation.');
        if ((old.revision || 1) !== body.version) fail(409, 'Member changed. Refresh and try again.');
        if ((org.data().ownerUids || []).includes(uid)) fail(409, 'Transfer ownership before changing the owner.');
        const role = body.role || old.role;
        const next = { role, roles: [role], status: body.status || old.status,
          revision: (old.revision || 1) + 1, updatedAt: time(), updatedBy: who.uid };
        tx.set(target.ref, next, { merge: true });
        if (!target.ref.path.startsWith('partnerV2Users/')) tx.set(legacy(uid), next, { merge: true });
        audit(tx, who.uid, 'sustainability.member.updated', id, uid, { before: { role: old.role, status: old.status }, after: next });
        return { user: member(uid, { ...old, ...next }) };
      });
    },
    async adminInviteTeam(identity, id, body) {
      const who = await session(identity);
      fields(body, ['email', 'role']);
      const address = email(body.email);
      if (!ADMIN_TEAM_ROLES.includes(body.role)) fail(400, 'Choose Owner, Admin, Member or Analyst.');
      const token = crypto.randomBytes(32).toString('base64url'), link = url(token), ref = invites.doc();
      const result = await db.runTransaction(async tx => {
        await requirePortalAdmin(who, tx);
        const org = await tx.get(orgs.doc(identifier(id)));
        if (!org.exists || !membershipV2(org.data()) || org.data().status !== 'active')
          fail(404, 'Active sustainability organisation not found.');
        const key = keys.doc(hash(`${id}:${address}`)), prior = await tx.get(key);
        if (prior.exists && !prior.data().used && !prior.data().revoked && Date.parse(prior.data().expiresAt) > now().getTime())
          fail(409, 'An invitation is already pending for this email.');
        const stamp = time(), expiresAt = new Date(now().getTime() + 7 * 86400000).toISOString();
        const data = { orgId: id, orgName: org.data().name, email: address, role: body.role,
          adminManaged: true, createdBy: who.uid, createdAt: stamp, updatedAt: stamp, expiresAt,
          tokenHash: hash(token), used: false, revoked: false, keyId: key.id };
        tx.create(ref, data);
        tx.set(key, { invitationId: ref.id, expiresAt, used: false, revoked: false });
        if (body.role === 'org_owner') tx.update(org.ref, { adminOwnerInvitationId: ref.id });
        audit(tx, who.uid, 'sustainability.team.invited', id, ref.id, { role: body.role });
        return data;
      });
      return { id: ref.id, signupUrl: link, ...(await deliver(result, link)) };
    },
    async adminSaveOrganisation(identity, target, body) {
      const who = await session(identity);
      await requirePortalAdmin(who);
      const kind = target?.kind || body?.kind;
      if (!['rewards', 'sustainability'].includes(kind)) fail(400, 'Choose an organisation type.');
      fields(body, target ? ['name', 'logoUrl', 'status'] :
        ['kind', 'name', 'logoUrl', 'accountTypes', 'lineOfBusiness', 'serviceTypes']);
      const name = text(body.name, 'Organisation name', 150);
      const logoChange = Object.hasOwn(body, 'logoUrl');
      const logoUrl = logoChange ? adminLogo(body.logoUrl) : null;
      if (target && body.status != null && !['active', 'inactive'].includes(body.status))
        fail(400, 'Choose active or inactive status.');
      const store = kind === 'rewards' ? consumerDb : db;
      let legacyPartner = null;
      if (target && kind === 'rewards' &&
          !(await consumerDb.collection('organizations').doc(identifier(target.id)).get()).exists && consumerDb !== db) {
        const mirror = await db.collection('organizations').doc(identifier(target.id)).get();
        if (mirror.exists && !membershipV2(mirror.data())) legacyPartner = mirror.data();
      }
      const collection = store.collection('organizations');
      const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24).replace(/-$/, '') || 'organisation';
      const rewardsPrefix = name.replace(/[^a-z0-9]/gi, '').slice(0, 5).toUpperCase() || 'ORG';
      const ref = target ? collection.doc(identifier(target.id)) : collection.doc(kind === 'rewards'
        ? rewardsPrefix + crypto.randomInt(1000, 10000) : `${slug}-${crypto.randomBytes(3).toString('hex')}`);
      const types = !target && kind === 'sustainability' ? adminTypes(body) : {};
      const result = await store.runTransaction(async tx => {
        if (store === db) await requirePortalAdmin(who, tx);
        const old = await tx.get(ref);
        if (!target && old.exists) fail(409, 'Organisation ID collision. Please retry.');
        if (target && !old.exists && !legacyPartner) {
          fail(404, 'Organisation not found in its source database.');
        }
        const previous = old.exists ? old.data() : legacyPartner;
        if (target && (membershipV2(previous) !== (kind === 'sustainability')))
          fail(409, 'Organisation type does not match this record.');
        if (target && ['deleted', 'deleting'].includes(previous?.status))
          fail(409, 'Deleted organisations cannot be edited.');
        const stamp = time();
        const changes = { name, ...(logoChange ? { logoUrl, ...(kind === 'sustainability' ? { logoStoragePath: null } : {}) } : {}),
          ...(target && kind === 'sustainability' ? { revision: (previous.revision || 0) + 1 } : {}),
          ...(target && body.status ? { status: body.status } : {}), updatedAt: stamp, updatedBy: who.uid };
        const data = target ? { ...previous, ...changes } : {
          ...changes, ...types, status: 'active', createdAt: stamp, createdBy: who.uid,
          ...(kind === 'sustainability' ? { membershipVersion: 2, ownerUids: [], revision: 1 } : {}),
        };
        if (target) tx.set(ref, data); else tx.create(ref, data);
        tx.create(store.collection('partnerOrganisationAdminAudit').doc(), {
          actorUid: who.uid, organisationId: ref.id, kind, action: target ? 'updated' : 'created', createdAt: stamp,
        });
        return data;
      });
      return { organisation: await adminView({ id: ref.id, data: () => result }, kind) };
    },
    async adminSyncRewardsOrganisation(identity, id, body) {
      const who = await session(identity);
      fields(body, ['name', 'logoUrl', 'status']);
      const name = text(body.name, 'Organisation name', 150), logoUrl = adminLogo(body.logoUrl);
      if (!['active', 'inactive'].includes(body.status)) fail(400, 'Invalid organisation status.');
      const ref = orgs.doc(identifier(id));
      await db.runTransaction(async tx => {
        await requirePortalAdmin(who, tx);
        const old = await tx.get(ref);
        if (old.exists && membershipV2(old.data())) fail(409, 'Organisation ID belongs to sustainability.');
        tx.set(ref, { name, logoUrl, status: body.status, updatedAt: time(),
          ...(old.exists ? {} : { createdAt: time(), createdBy: who.uid }) }, { merge: true });
      });
      return { success: true };
    },
    async adminInviteOwner(identity, id, body) {
      const who = await session(identity);
      fields(body, ['email']);
      const address = email(body.email), orgRef = orgs.doc(identifier(id));
      const token = crypto.randomBytes(32).toString('base64url'), link = url(token), ref = invites.doc();
      const result = await db.runTransaction(async tx => {
        await requirePortalAdmin(who, tx);
        const org = await tx.get(orgRef), d = org.data();
        if (!org.exists || !membershipV2(d) || d.status !== 'active' || (d.ownerUids || []).length ||
            !OWNER_ROLES.includes(d.accountType)) fail(409, 'Choose an active sustainability organisation without an owner.');
        const key = keys.doc(hash(`${id}:${address}`));
        await tx.get(key);
        const stamp = time(), expiresAt = new Date(now().getTime() + 7 * 86400000).toISOString();
        const invitationData = { orgId: id, orgName: d.name, email: address, role: d.accountType,
          initialOwner: true, createdBy: who.uid, createdAt: stamp, updatedAt: stamp, expiresAt,
          tokenHash: hash(token), used: false, revoked: false, keyId: key.id };
        tx.create(ref, invitationData);
        tx.set(key, { invitationId: ref.id, expiresAt, used: false, revoked: false });
        tx.update(orgRef, { initialOwnerInvitationId: ref.id, updatedAt: stamp, updatedBy: who.uid });
        audit(tx, who.uid, 'sustainability.initial_owner.invited', id, ref.id);
        return invitationData;
      });
      return { id: ref.id, signupUrl: link, ...(await deliver(result, link)) };
    },
    async pricingAdmin(identity, body = null) {
      const who = await session(identity);
      await requirePortalAdmin(who);
      const pricing = require('./tree-project-pricing.service').createTreePricing(db);
      return body === null ? pricing.config() : pricing.update(body, who.uid);
    },
    async lookupEmailInvitations(addressValue) {
      const address = email(addressValue);
      const found = await invites.where('email', '==', address).limit(100).get();
      const result = [];
      let expired = false;
      for (const doc of found.docs) {
        const data = doc.data();
        if (data.used || data.revoked) continue;
        if (Date.parse(data.expiresAt) <= now().getTime()) { expired = true; continue; }
        try {
          const checked = await db.runTransaction(tx => linkIn(tx, doc.ref, null));
          result.push({ id: doc.id, organisation: { id: checked.org.id, name: checked.org.data().name }, role: checked.data.role });
        } catch (error) {
          if (![403, 404, 409].includes(error.status || error.statusCode)) throw error;
        }
      }
      return { invitations: result, expired: !result.length && expired };
    },
    async sendEmailVerificationCode(body) {
      fields(body, ['email', 'invitationToken', 'invitationId', 'purpose']);
      const address = email(body.email);
      const requestedPurpose = body.purpose ?? 'registration';
      if (!['registration', 'password_reset'].includes(requestedPurpose) ||
          (body.invitationToken != null && requestedPurpose !== 'registration'))
        fail(400, 'Unsupported email verification purpose.');
      let invitationId = null, orgName = null;
      if (body.invitationId != null) {
        if (body.invitationToken != null || requestedPurpose !== 'registration') fail(400, 'Invalid invitation.');
        const ref = await invitationForEmail(body.invitationId, address);
        const result = await db.runTransaction(tx => linkIn(tx, ref, null));
        invitationId = ref.id;
        orgName = result.org.data().name || null;
      } else if (body.invitationToken != null) {
        const ref = await findLink(body.invitationToken);
        const result = await db.runTransaction((tx) => linkIn(tx, ref, body.invitationToken));
        if (result.data.email !== address) fail(403, 'Use the email address on this invitation.');
        invitationId = ref.id;
        orgName = result.org.data().name || null;
      } else if (requestedPurpose === 'registration') {
        await requireAllowedSignupEmail(address);
      }
      const purpose = otpPurpose(invitationId, requestedPurpose), ref = otpRef(address, purpose), code = randomOtp(), stamp = now();
      const codeHash = otpDigest(ref, code);
      await db.runTransaction(async (tx) => {
        const current = await tx.get(ref), old = current.data();
        const sentAt = Date.parse(old?.sentAt || '');
        if (Number.isFinite(sentAt) && stamp.getTime() - sentAt < 60_000) fail(429, 'Wait a minute before requesting another verification code.');
        const windowStart = Date.parse(old?.windowStart || '');
        const sends = Number.isFinite(windowStart) && stamp.getTime() - windowStart < 60 * 60_000 ? (old.sendCount || 0) : 0;
        if (sends >= 5) fail(429, 'Too many verification codes requested. Try again in an hour.');
        tx.set(ref, { email: address, purpose, invitationId, codeHash, sentAt: stamp.toISOString(), expiresAt: new Date(stamp.getTime() + 10 * 60_000).toISOString(), attempts: 0, verified: false, verificationTokenHash: null, consumedAt: null, windowStart: sends ? old.windowStart : stamp.toISOString(), sendCount: sends + 1 });
      });
      try {
        const sent = await sendEmailOtp({ to: address, code, expiresInMinutes: 10, organisationName: orgName });
        if (sent?.success !== true) throw new Error('SMTP delivery failed.');
      } catch (_) {
        await ref.set({ codeHash: null, deliveryFailed: true }, { merge: true }).catch(() => {});
        fail(503, 'We could not send the verification code. Please try again shortly.');
      }
      return { sent: true, expiresInSeconds: 600, resendAfterSeconds: 60 };
    },
    async verifyEmailVerificationCode(body) {
      fields(body, ['email', 'code', 'invitationToken', 'invitationId', 'purpose']);
      const address = email(body.email), code = body.code;
      const requestedPurpose = body.purpose ?? 'registration';
      if (!['registration', 'password_reset'].includes(requestedPurpose) ||
          (body.invitationToken != null && requestedPurpose !== 'registration'))
        fail(400, 'Unsupported email verification purpose.');
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) fail(400, 'Enter the six-digit code from your email.');
      let invitationId = null;
      if (body.invitationId != null) {
        if (body.invitationToken != null || requestedPurpose !== 'registration') fail(400, 'Invalid invitation.');
        invitationId = (await invitationForEmail(body.invitationId, address)).id;
      } else if (body.invitationToken != null) {
        const ref = await findLink(body.invitationToken);
        const result = await db.runTransaction((tx) => linkIn(tx, ref, body.invitationToken));
        if (result.data.email !== address) fail(403, 'Use the email address on this invitation.');
        invitationId = ref.id;
      }
      const purpose = otpPurpose(invitationId, requestedPurpose);
      const ref = otpRef(address, purpose), token = crypto.randomBytes(32).toString('base64url');
      const outcome = await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref), data = doc.data();
        if (!doc.exists || data.email !== address || data.purpose !== purpose || data.consumedAt || data.verified || Date.parse(data.expiresAt) <= now().getTime()) return { error: 'This verification code expired. Request a new code.' };
        if ((data.attempts || 0) >= 5) return { error: 'Too many incorrect codes. Request a new code.' };
        if (data.codeHash !== otpDigest(ref, code)) {
          tx.update(ref, { attempts: (data.attempts || 0) + 1 });
          return { error: 'That verification code is incorrect.' };
        }
        tx.update(ref, { verified: true, verifiedAt: time(), verificationTokenHash: hash(token) });
        return { success: true };
      });
      if (!outcome.success) fail(400, outcome.error);
      let emailAccountExists = false, passwordLoginAvailable = true, googleSignInOnly = false;
      try {
        const account = await auth.getUserByEmail(address);
        emailAccountExists = true;
        const providerIds = (account.providerData || []).map(p => p.providerId);
        passwordLoginAvailable = providerIds.includes('password');
        googleSignInOnly = providerIds.length === 1 && providerIds[0] === 'google.com';
      } catch (error) {
        if (error.code !== 'auth/user-not-found') {
          emailAccountExists = null;
          passwordLoginAvailable = null;
        }
      }
      return { verified: true, verificationToken: token, emailAccountExists, passwordLoginAvailable, googleSignInOnly };
    },
    async resetPassword(body) {
      fields(body, ['email', 'verificationToken', 'newPassword']);
      const address = email(body.email);
      const verificationToken = body.verificationToken;
      const newPassword = body.newPassword;
      if (typeof verificationToken !== 'string' || verificationToken.length < 32 || verificationToken.length > 128)
        fail(400, 'Verify your email before resetting the password.');
      if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 64 ||
          !/[0-9]/.test(newPassword) || !/[^\p{L}\p{N}\s]/u.test(newPassword))
        fail(400, 'Password must be 8–64 characters and include a number and symbol.');
      const localPart = address.split('@')[0].split('+')[0].toLowerCase();
      const localParts = localPart.split(/[._-]/).filter((part) => part.length >= 3);
      const lowerPassword = newPassword.toLowerCase();
      const commonPassword = /^(password|qwerty|welcome|admin)[@!#]?[0-9]{1,4}$/i.test(newPassword);
      if (commonPassword || (localPart.length >= 2 && lowerPassword.includes(localPart)) ||
          localParts.some((part) => lowerPassword.includes(part)))
        fail(400, 'Choose a stronger password that does not contain your email name.');

      let account;
      try {
        account = await auth.getUserByEmail(address);
      } catch (_) {
        fail(404, 'No account was found for this email.');
      }
      if (!(account.providerData || []).some((provider) => provider.providerId === 'password'))
        fail(400, 'This account does not use email and password sign-in.');
      const ref = otpRef(address, 'password_reset');
      const tokenHash = hash(verificationToken);
      const consumed = await db.runTransaction(async (tx) => {
        const snapshot = await tx.get(ref), data = snapshot.data();
        if (!snapshot.exists || data.email !== address || data.purpose !== 'password_reset' ||
            !data.verified || data.consumedAt || data.verificationTokenHash !== tokenHash ||
            Date.parse(data.expiresAt) <= now().getTime()) return false;
        tx.update(ref, { consumedAt: time(), verificationTokenHash: null });
        return true;
      });
      if (!consumed) fail(400, 'The password reset code expired. Request a new code.');
      await auth.updateUser(account.uid, { password: newPassword });
      await auth.revokeRefreshTokens(account.uid);
      return { passwordReset: true };
    },
    async register(identity, body) {
      const who = await session(identity);
      fields(body, [
        'firstName',
        'lastName',
        'title',
        'organisationName',
        'accountType', 'accountTypes',
        'lineOfBusiness', 'serviceType', 'serviceTypes', 'emailVerificationToken',
      ]);
      if (body.accountTypes != null && !Array.isArray(body.accountTypes)) fail(400, 'Select account types from the list.');
      if (body.serviceTypes != null && !Array.isArray(body.serviceTypes)) fail(400, 'Select service categories from the list.');
      const profile = details(body, { optionalTitle: true }),
        name = text(body.organisationName, 'Organisation name', 150),
        requestedTypes = Array.isArray(body.accountTypes) ? body.accountTypes : [body.accountType ?? ACTION_OWNER],
        accountTypes = [...new Set(requestedTypes)],
        accountType = accountTypes.includes(ACTION_OWNER) ? ACTION_OWNER : accountTypes[0],
        requestedServices = Array.isArray(body.serviceTypes) ? body.serviceTypes : body.serviceType == null ? [] : [body.serviceType],
        serviceTypes = [...new Set(requestedServices)],
        serviceType = serviceTypes[0] || null,
        lineOfBusiness = accountTypes.includes(ACTION_OWNER) && body.lineOfBusiness != null && body.lineOfBusiness !== '' ? text(body.lineOfBusiness, 'Line of business', 150) : null;
      if (!accountTypes.length || accountTypes.some((type) => !OWNER_ROLES.includes(type)))
        fail(400, 'Select sustainability action owner, service provider or both.');
      if (accountTypes.includes(SERVICE_PROVIDER) && (!serviceTypes.length || serviceTypes.some((type) => !PROVIDER_SERVICES.includes(type))))
        fail(400, 'Choose at least one supported service category.');
      if (!accountTypes.includes(SERVICE_PROVIDER) && serviceTypes.length)
        fail(400, 'Service categories are only available to service providers.');
      const nameSlug = name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const slug =
        nameSlug.split('-').reduce((result, word) => {
          if (!word) return result;
          if (!result) return word.slice(0, 24);
          return result.length + word.length + 1 <= 24
            ? `${result}-${word}`
            : result;
        }, '') || 'organisation';
      const suffix =
        randomId().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) ||
        crypto.randomBytes(3).toString('hex');
      const orgId = `${slug}-${suffix}`,
        orgRef = orgs.doc(identifier(orgId));
      return db.runTransaction(async (tx) => {
        const current = await tx.get(users.doc(who.uid));
        if (current.exists) {
          const old = current.data();
          if (
            !membershipV2(old) ||
            old.createdBy !== who.uid ||
            old.registration?.organisationName !== name ||
            old.registration?.lineOfBusiness !== lineOfBusiness ||
            JSON.stringify([...(old.registration?.accountTypes || [old.registration?.accountType]).filter(Boolean)].sort()) !== JSON.stringify([...accountTypes].sort()) ||
            JSON.stringify([...(old.registration?.serviceTypes || (old.registration?.serviceType ? [old.registration.serviceType] : []))].sort()) !== JSON.stringify([...serviceTypes].sort()) ||
            ['firstName', 'lastName', 'title'].some(
              (k) => old.registration[k] !== profile[k]
            )
          ) {
            fail(
              409,
              'This identity already has a membership. Sign in or use its invitation.'
            );
          }
          const existing = await access(tx, who);
          return {
            created: false,
            user: member(who.uid, old),
            organisation: organisation(existing.orgId, existing.org.data()),
          };
        }
        const taken = await tx.get(orgRef);
        if (taken.exists)
          fail(409, 'Organisation ID collision. Retry registration.');
        await consumeEmailVerification(tx, who.email, body.emailVerificationToken);
        const stamp = time(),
          role = accountType;
        const org = {
          name,
          accountType: role,
          accountTypes,
          lineOfBusiness,
          serviceType,
          serviceTypes,
          membershipVersion: 2,
          ownerUids: [who.uid],
          revision: 1,
          status: 'active',
          createdBy: who.uid,
          createdAt: stamp,
          updatedAt: stamp,
        };
        const user = {
          ...profile,
          ...who,
          orgId,
          accountType: role,
          accountTypes,
          lineOfBusiness,
          serviceType,
          serviceTypes,
          role,
          roles: accountTypes,
          scope: { type: 'org' },
          status: 'active',
          membershipVersion: 2,
          revision: 1,
          createdBy: who.uid,
          createdAt: stamp,
          updatedAt: stamp,
          registration: {
            ...profile,
            organisationName: name,
            accountType: role,
            accountTypes,
            lineOfBusiness,
            serviceType,
            serviceTypes,
          },
        };
        tx.create(orgRef, org);
        tx.create(users.doc(who.uid), user);
        tx.set(legacy(who.uid), user, { merge: true });
        audit(
          tx,
          who.uid,
          'sustainability.organisation.created',
          orgId,
          who.uid,
          { role }
        );
        return {
          created: true,
          user: member(who.uid, user),
          organisation: organisation(orgId, org),
        };
      });
    },
    async listOwnOrganisations(identity) {
      const who = await session(identity);
      const active = await db.runTransaction(tx => access(tx, who));
      const saved = await orgMemberships.where('uid', '==', who.uid).limit(500).get();
      const memberships = new Map(saved.docs.filter(d => d.data().status === 'active')
        .map(d => [d.data().orgId, d.data()]));
      memberships.set(active.orgId, active.user);
      const result = [];
      for (const [id, membership] of memberships) {
        const org = await orgs.doc(identifier(id)).get();
        if (org.exists && membershipV2(org.data()) && org.data().status === 'active')
          result.push({ id, name: org.data().name, role: membership.role, active: id === active.orgId });
      }
      return { organisations: result };
    },
    async createOwnOrganisation(identity, body) {
      const who = await session(identity);
      fields(body, ['name', 'serviceTypes', 'title']);
      const name = text(body.name, 'Organisation name', 150);
      const services = body.serviceTypes;
      if (!Array.isArray(services) || services.some(v => !PROVIDER_SERVICES.includes(v)))
        fail(400, 'Choose supported service categories.');
      const title = body.title == null || body.title === '' ? '' : text(body.title, 'Designation', 150);
      const id = 'org-' + randomId().toLowerCase().replace(/[^a-z0-9]/g, '');
      const orgRef = orgs.doc(identifier(id)), stamp = time();
      return db.runTransaction(async tx => {
        const current = await access(tx, who);
        const existing = await tx.get(orgRef);
        if (existing.exists) fail(409, 'Organisation ID collision. Retry.');
        const previous = await tx.get(orgMembershipRef(who.uid, current.orgId));
        const target = await tx.get(orgMembershipRef(who.uid, id));
        if (target.exists) fail(409, 'Membership already exists.');
        const types = [ACTION_OWNER, ...(services.length ? [SERVICE_PROVIDER] : [])];
        const org = { name, accountType: ACTION_OWNER, accountTypes: types, serviceTypes: [...new Set(services)],
          serviceType: services[0] || null, membershipVersion: 2, status: 'active',
          ownerUids: [who.uid], revision: 1, createdBy: who.uid, createdAt: stamp, updatedAt: stamp };
        const member = { ...current.user, orgId: id, role: ACTION_OWNER, roles: types, accountTypes: types,
          accountType: ACTION_OWNER, serviceTypes: org.serviceTypes, serviceType: org.serviceType,
          lineOfBusiness: null, title, status: 'active', revision: 1, createdAt: stamp, updatedAt: stamp };
        tx.create(orgRef, org);
        tx.set(orgMembershipRef(who.uid, current.orgId), current.user);
        tx.create(orgMembershipRef(who.uid, id), member);
        audit(tx, who.uid, 'sustainability.organisation.created', id, who.uid, {});
        return { organisation: organisation(id, org) };
      });
    },
    async switchOrganisation(identity, id) {
      const who = await session(identity);
      identifier(id);
      return db.runTransaction(async tx => {
        const current = await access(tx, who);
        if (current.orgId === id) return { switched: false };
        const target = await tx.get(orgMembershipRef(who.uid, id));
        const org = await tx.get(orgs.doc(id));
        const next = target.data();
        if (!target.exists || !membershipV2(next) || next.uid !== who.uid || next.orgId !== id ||
            next.status !== 'active' || !org.exists || !membershipV2(org.data()) || org.data().status !== 'active')
          fail(403, 'An active membership in this organisation is required.');
        const legacyDoc = await tx.get(legacy(who.uid));
        tx.set(orgMembershipRef(who.uid, current.orgId), current.user);
        tx.set(current.doc.ref, next);
        if (!legacyDoc.exists || membershipV2(legacyDoc.data())) tx.set(legacy(who.uid), next);
        audit(tx, who.uid, 'sustainability.organisation.switched', id, who.uid, { fromOrgId: current.orgId });
        return { switched: true, organisation: organisation(id, org.data()) };
      });
    },
    async account(identity) {
      const who = await session(identity);
      const result = await db.runTransaction(async (tx) => {
        const c = await access(tx, who);
        return {
          user: member(who.uid, c.user),
          orgId: c.orgId,
          orgData: c.org.data(),
          canManageMembers: c.user.role === 'org_admin' || (OWNER_ROLES.includes(c.org.data().accountType) &&
            c.user.role === c.org.data().accountType && c.org.data().ownerUids.includes(who.uid)),
        };
      });
      return {
        user: result.user,
        organisation: organisation(result.orgId, result.orgData, await resolvedOrganisationLogo(result.orgData)),
        canManageMembers: result.canManageMembers,
      };
    },
    async organisationProfile(identity, body) {
      const who = await session(identity);
      fields(body, ['name', 'logoUrl', 'serviceTypes']);
      if (body.serviceTypes !== undefined && (!Array.isArray(body.serviceTypes) ||
          body.serviceTypes.some(s => !PROVIDER_SERVICES.includes(s))))
        fail(400, 'Choose supported service categories.');
      const name = text(body.name, 'Organisation name', 150);
      const hasLogoUrl = Object.hasOwn(body, 'logoUrl');
      let logoUrl = body.logoUrl ?? null;
      if (hasLogoUrl && logoUrl !== null) {
        let parsed;
        try { parsed = new URL(logoUrl); } catch (_) { fail(400, 'Use a valid HTTPS organisation logo URL.'); }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || logoUrl.length > 2048) fail(400, 'Use a valid HTTPS organisation logo URL.');
      }
      const result = await db.runTransaction(async (tx) => {
        const c = await access(tx, who, true);
        const update = { name, updatedAt: time(), updatedBy: who.uid };
        if (body.serviceTypes !== undefined) {
          const org = c.org.data(), services = [...new Set(body.serviceTypes)];
          if (org.accountType === SERVICE_PROVIDER && !services.length)
            fail(400, 'Service provider organizations need at least one service.');
          const types = new Set(org.accountTypes || [org.accountType]);
          if (services.length) types.add(SERVICE_PROVIDER);
          else if (org.accountType !== SERVICE_PROVIDER) types.delete(SERVICE_PROVIDER);
          Object.assign(update, { serviceTypes: services, serviceType: services[0] || null, accountTypes: [...types] });
        }
        if (hasLogoUrl) Object.assign(update, { logoUrl, logoStoragePath: null });
        tx.set(c.org.ref, update, { merge: true });
        audit(tx, who.uid, 'sustainability.organisation.updated', c.orgId, null, { name, ...(hasLogoUrl ? { logoUrl } : {}) });
        return { id: c.orgId, data: { ...c.org.data(), ...update } };
      });
      return { organisation: organisation(result.id, result.data, await resolvedOrganisationLogo(result.data)) };
    },
    async uploadOrganisationLogo(identity, file, requestedOrgId = null) {
      const who = await session(identity);
      if (!file?.buffer) fail(400, 'Choose an organisation logo to upload.');
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype) || file.size > 5 * 1024 * 1024) {
        fail(400, 'Choose a PNG, JPEG or WebP logo smaller than 5 MB.');
      }
      if (typeof getBucket !== 'function') fail(503, 'Organisation logo storage is not configured.');
      async function logoAccess(tx) {
        if (!requestedOrgId) return access(tx, who, true);
        identifier(requestedOrgId);
        const membership = await membershipForOrg(tx, who.uid, requestedOrgId);
        const org = await tx.get(orgs.doc(requestedOrgId));
        const m = membership.data(), o = org.data();
        if (!membership.exists || !membershipV2(m) || m.status !== 'active' || m.orgId !== requestedOrgId ||
            !org.exists || o.status !== 'active' || !o.ownerUids?.includes(who.uid) || m.role !== o.accountType)
          fail(403, 'Only the organisation owner can change its logo.');
        return { orgId: requestedOrgId, org };
      }
      const c = await db.runTransaction(logoAccess);
      const bucket = getBucket();
      const storagePath = `partner-branding/${c.orgId}/${crypto.randomUUID()}`;
      const object = bucket.file(storagePath);
      await object.save(file.buffer, {
        resumable: false,
        metadata: {
          contentType: file.mimetype,
          cacheControl: 'public, max-age=31536000, immutable',
        },
      });
      const result = await db.runTransaction(async (tx) => {
        const current = await logoAccess(tx);
        if (current.orgId !== c.orgId) fail(409, 'Your organisation changed. Reload and try again.');
        const update = { logoUrl: null, logoStoragePath: storagePath, updatedAt: time(), updatedBy: who.uid };
        tx.set(current.org.ref, update, { merge: true });
        audit(tx, who.uid, 'sustainability.organisation.logo_updated', c.orgId, null, {});
        return { id: c.orgId, data: { ...current.org.data(), ...update } };
      });
      return { organisation: organisation(result.id, result.data, await resolvedOrganisationLogo(result.data)) };
    },
    async profile(identity, body) {
      const who = await session(identity);
      fields(body, ['firstName', 'lastName', 'title', 'photoURL']);
      const update = details(body, { optionalTitle: true });
      if ('photoURL' in body) {
        if (body.photoURL !== null) {
          let parsed;
          try {
            parsed = new URL(body.photoURL);
          } catch (_) {
            fail(400, 'Use a valid HTTPS photo URL.');
          }
          if (
            parsed.protocol !== 'https:' ||
            parsed.username ||
            parsed.password ||
            body.photoURL.length > 2048
          )
            fail(400, 'Use a valid HTTPS photo URL.');
        }
        update.photoURL = body.photoURL;
      }
      const saved = await db.runTransaction(async (tx) => {
        const c = await access(tx, who);
        const next = {
          ...update,
          revision: c.user.revision + 1,
          updatedAt: time(),
        };
        tx.set(c.doc.ref, next, { merge: true });
        if (c.doc.ref.parent.id !== 'partnerV2Users')
          tx.set(legacy(who.uid), next, { merge: true });
        return { user: member(who.uid, { ...c.user, ...next }) };
      });
      if (typeof update.photoURL === 'string') {
        await auth.updateUser(who.uid, { photoURL: update.photoURL }).catch(() => {});
      }
      return saved;
    },
    async listMembers(identity) {
      const who = await session(identity);
      const c = await db.runTransaction((tx) => teamAccess(tx, who));
      const [docs, scopedDocs, saved] = await Promise.all([
        users.where('orgId', '==', c.orgId).limit(500).get(),
        v2Users.where('orgId', '==', c.orgId).limit(500).get(),
        orgMemberships.where('orgId', '==', c.orgId).limit(500).get(),
      ]);
      const byUid = new Map(saved.docs.filter(d => membershipV2(d.data()))
        .map(d => [d.data().uid, d]));
      for (const d of [...docs.docs, ...scopedDocs.docs])
        if (membershipV2(d.data())) byUid.set(d.id, d);
      return {
        orgId: c.orgId,
        members: [...byUid.entries()].map(([uid, d]) => member(uid, d.data())),
        grantableRoles: c.isOwner ? [...INVITED_ROLES, ...(c.org.data().accountType === ACTION_OWNER ? [ACTION_OWNER] : [])] : ['org_member', 'org_analyst'],
      };
    },
    async updateMember(identity, uid, body) {
      const who = await session(identity);
      identifier(uid);
      fields(body, ['role', 'status', 'version']);
      if (!Number.isInteger(body.version) || body.version < 1)
        fail(400, 'A member version is required.');
      if (body.role !== undefined && !INVITED_ROLES.includes(body.role))
        fail(400, 'Choose Admin, Member or Analyst.');
      if (
        body.status !== undefined &&
        !['active', 'inactive'].includes(body.status)
      )
        fail(400, 'Choose active or inactive status.');
      if (body.role === undefined && body.status === undefined)
        fail(400, 'Choose a role or status to change.');
      return db.runTransaction(async (tx) => {
        const c = await teamAccess(tx, who),
          target = await membershipForOrg(tx, uid, c.orgId);
        if (!target.exists) fail(404, 'Member not found.');
        const old = target.data();
        if (!membershipV2(old) || old.orgId !== c.orgId)
          fail(403, 'This member belongs to another organisation.');
        if (!c.isOwner && (!['org_member', 'org_analyst'].includes(old.role) || (body.role && !['org_member', 'org_analyst'].includes(body.role))))
          fail(403, 'Admins can manage members and analysts only.');
        if (old.revision !== body.version)
          fail(409, 'This member changed. Refresh before updating.');
        const role = body.role || old.role,
          status = body.status || old.status;
        if (
          old.role === c.org.data().accountType &&
          old.status !== 'active' &&
          status === 'active'
        )
          fail(409, 'Owner access can only be restored through a new owner invitation.');
        let owners;
        if (
          old.role === c.org.data().accountType &&
          (role !== old.role || status !== old.status)
        ) {
          const remaining = (c.org.data().ownerUids || []).filter(
            (id) => id !== uid
          );
          const records = await Promise.all(
            remaining.map((id) => tx.get(users.doc(id)))
          );
          owners = records
            .filter(
              (d) =>
                d.exists &&
                membershipV2(d.data()) &&
                d.data().orgId === c.orgId &&
                d.data().role === c.org.data().accountType &&
                d.data().status === 'active'
            )
            .map((d) => d.id);
          if (role === c.org.data().accountType && status === 'active') owners.push(uid);
          if (!owners.length)
            fail(
              409,
              'The organisation must retain at least one active owner.'
            );
        }
        const next = {
          role,
          roles: [role],
          status,
          revision: old.revision + 1,
          updatedAt: time(),
          updatedBy: who.uid,
        };
        tx.set(target.ref, next, { merge: true });
        if (target.ref.path.startsWith('partnerUsers/'))
          tx.set(legacy(uid), next, { merge: true });
        if (owners)
          tx.update(c.org.ref, {
            ownerUids: owners,
            revision: c.org.data().revision + 1,
            updatedAt: time(),
          });
        audit(tx, who.uid, 'sustainability.member.updated', c.orgId, uid, {
          before: { role: old.role, status: old.status },
          after: { role, status },
        });
        return { user: member(uid, { ...old, ...next }) };
      });
    },
    async invite(identity, body) {
      const who = await session(identity);
      fields(body, ['email', 'role', 'retainFormerOwner']);
      if (body.retainFormerOwner !== undefined && body.retainFormerOwner !== true) fail(400, 'Invalid ownership transfer option.');
      if (body.retainFormerOwner && (body.role !== ACTION_OWNER || !Number.isFinite(identity.authTime) || now().getTime() / 1000 - identity.authTime > 300 || identity.authTime > now().getTime() / 1000 + 60))
        fail(403, 'Confirm your password before transferring ownership.');
      const to = email(body.email);
      if (![...INVITED_ROLES, ACTION_OWNER].includes(body.role))
        fail(400, 'Invitations can grant admin or analyst access, with owner transfer available to action-owner organisations.');
      if (to === who.email) fail(403, 'You cannot invite yourself.');
      const token = crypto.randomBytes(32).toString('base64url'),
        ref = invites.doc();
      let link;
      const data = await db.runTransaction(async (tx) => {
        const c = await teamAccess(tx, who);
        if (!c.isOwner && !['org_member', 'org_analyst'].includes(body.role)) fail(403, 'Admins can invite members and analysts only.');
        if (body.role === ACTION_OWNER && c.org.data().accountType !== ACTION_OWNER)
          fail(403, 'Service-provider organisations cannot transfer their owner role through invitations.');
        link = url(token);
        const key = keys.doc(hash(`${c.orgId}:${to}`)),
          prior = await tx.get(key);
        if (
          prior.exists &&
          !prior.data().used &&
          !prior.data().revoked &&
          Date.parse(prior.data().expiresAt) > now().getTime()
        )
          fail(
            409,
            'This email already has a pending invitation. Renew it instead.'
          );
        const stamp = time(),
          expiresAt = new Date(now().getTime() + 7 * 86400000).toISOString();
        const d = {
          orgId: c.orgId,
          orgName: c.org.data().name,
          email: to,
          role: body.role,
          createdBy: who.uid,
          ...(body.retainFormerOwner ? { retainFormerOwner: true } : {}),
          createdAt: stamp,
          updatedAt: stamp,
          expiresAt,
          tokenHash: hash(token),
          used: false,
          revoked: false,
          keyId: key.id,
        };
        tx.create(ref, d);
        tx.set(key, {
          invitationId: ref.id,
          expiresAt,
          used: false,
          revoked: false,
        });
        audit(
          tx,
          who.uid,
          'sustainability.invitation.created',
          c.orgId,
          ref.id,
          { role: body.role, email: to }
        );
        return d;
      });
      return { id: ref.id, signupUrl: link, ...(await deliver(data, link)) };
    },
    async listInvitations(identity) {
      const who = await session(identity),
        c = await db.runTransaction((tx) => access(tx, who, true));
      const docs = await invites.where('orgId', '==', c.orgId).limit(500).get();
      return { orgId: c.orgId, invitations: docs.docs.map(invitation) };
    },
    async searchProviders(identity, query) {
      const who = await session(identity), c = await db.runTransaction((tx) => access(tx, who, true));
      if (!hasAccountType(c.org.data(), ACTION_OWNER)) fail(403, 'Only action-owner organisations can add service-provider collaborators.');
      if (typeof query !== 'string') fail(400, 'Enter a search term.');
      const term = query.trim().toLocaleLowerCase();
      if (term.length < 2) fail(400, 'Enter at least two characters to search.');
      const snapshot = await orgs.limit(500).get();
      const results = [];
      for (const doc of snapshot.docs) {
        const org = doc.data();
        if (org.status !== 'active' || !hasAccountType(org, SERVICE_PROVIDER) || doc.id === c.orgId || ![org.name, ...(org.serviceTypes || [org.serviceType])].some(v => String(v || '').toLocaleLowerCase().includes(term))) continue;
        const owners = await Promise.all((org.ownerUids || []).map(uid => users.doc(uid).get()));
        const owner = owners.find(d => d.exists && d.data().status === 'active' && (d.data().roles || [d.data().role]).includes(SERVICE_PROVIDER));
        if (owner) results.push({ orgId: doc.id, orgName: org.name, serviceType: org.serviceType || null, serviceTypes: org.serviceTypes || (org.serviceType ? [org.serviceType] : []), ownerName: owner.data().name || `${owner.data().firstName || ''} ${owner.data().lastName || ''}`.trim() });
      }
      return { providers: results.slice(0, 50) };
    },
    async listCollaborators(identity) {
      const who = await session(identity), c = await db.runTransaction((tx) => access(tx, who));
      if (hasAccountType(c.org.data(), ACTION_OWNER)) {
        const docs = await collaborators.where('actionOwnerOrgId', '==', c.orgId).limit(500).get();
        return { collaborators: docs.docs.filter(d => d.data().status === 'active').map(d => ({ providerOrgId: d.data().providerOrgId, orgName: d.data().providerOrgName, serviceType: d.data().serviceType || null, access: d.data().access, status: d.data().status })) };
      }
      if (hasAccountType(c.org.data(), SERVICE_PROVIDER)) {
        const docs = await collaborators.where('providerOrgId', '==', c.orgId).limit(500).get();
        return { collaborators: docs.docs.filter(d => d.data().status === 'active').map(d => ({ orgId: d.data().actionOwnerOrgId, orgName: d.data().actionOwnerOrgName, access: d.data().access, status: d.data().status })) };
      }
      return { collaborators: [] };
    },
    async addCollaborator(identity, body) {
      const who = await session(identity); fields(body, ['providerOrgId', 'access']);
      const providerOrgId = identifier(body.providerOrgId);
      if (!['read', 'write'].includes(body.access)) fail(400, 'Choose read or write access.');
      return db.runTransaction(async tx => {
        const c = await access(tx, who, true);
        if (!hasAccountType(c.org.data(), ACTION_OWNER)) fail(403, 'Only action-owner organisations can add service-provider collaborators.');
        const provider = await tx.get(orgs.doc(providerOrgId));
        if (!provider.exists || provider.data().status !== 'active' || !hasAccountType(provider.data(), SERVICE_PROVIDER)) fail(404, 'Active service-provider organisation not found.');
        const ownerDocs = await Promise.all((provider.data().ownerUids || []).map(uid => tx.get(users.doc(uid))));
        const owner = ownerDocs.find(d => d.exists && d.data().status === 'active' && (d.data().roles || [d.data().role]).includes(SERVICE_PROVIDER) && d.data().orgId === providerOrgId);
        if (!owner) fail(409, 'The service-provider organisation has no active owner.');
        const ref = collaborators.doc(hash(`${c.orgId}:${providerOrgId}`));
        const previous = await tx.get(ref), stamp = time();
        const data = { actionOwnerOrgId: c.orgId, actionOwnerOrgName: c.org.data().name, providerOrgId, providerOrgName: provider.data().name, serviceType: provider.data().serviceType || null, serviceTypes: provider.data().serviceTypes || (provider.data().serviceType ? [provider.data().serviceType] : []), providerOwnerUid: owner.id, access: body.access, status: 'active', addedBy: who.uid, createdAt: previous.exists ? previous.data().createdAt : stamp, updatedAt: stamp };
        tx.set(ref, data);
        audit(tx, who.uid, 'sustainability.collaborator.added', c.orgId, providerOrgId, { access: body.access });
        return { collaborator: { providerOrgId, orgName: data.providerOrgName, serviceType: data.serviceType, serviceTypes: data.serviceTypes, access: data.access, status: data.status } };
      });
    },
    async updateCollaborator(identity, providerOrgId, body) {
      const who = await session(identity); identifier(providerOrgId); fields(body, ['access', 'status']);
      if ((body.access != null && !['read', 'write'].includes(body.access)) || (body.status != null && !['active', 'inactive'].includes(body.status))) fail(400, 'Choose read/write access or active/inactive status.');
      return db.runTransaction(async tx => {
        const c = await access(tx, who, true);
        if (!hasAccountType(c.org.data(), ACTION_OWNER)) fail(403, 'Only action-owner organisations can manage collaborators.');
        const ref = collaborators.doc(hash(`${c.orgId}:${providerOrgId}`)), doc = await tx.get(ref);
        if (!doc.exists) fail(404, 'Collaborator not found.');
        const next = { ...(body.access ? { access: body.access } : {}), ...(body.status ? { status: body.status } : {}), updatedAt: time() };
        tx.update(ref, next); audit(tx, who.uid, `sustainability.collaborator.${body.status === 'inactive' ? 'removed' : 'updated'}`, c.orgId, providerOrgId, next);
        return { success: true };
      });
    },
    async changeInvitation(identity, id, revoke) {
      const who = await session(identity),
        ref = invites.doc(identifier(id));
      const token = crypto.randomBytes(32).toString('base64url');
      let link = null;
      const data = await db.runTransaction(async (tx) => {
        const c = await access(tx, who, true);
        link = revoke ? null : url(token);
        const doc = await tx.get(ref);
        if (!doc.exists) fail(404, 'Invitation not found.');
        const d = doc.data();
        if (d.orgId !== c.orgId)
          fail(403, 'This invitation belongs to another organisation.');
        if (d.used || d.revoked)
          fail(409, 'This invitation has already been used or revoked.');
        const key = keys.doc(d.keyId),
          reservation = await tx.get(key);
        if (reservation.exists && reservation.data().invitationId !== id)
          fail(409, 'A newer invitation exists for this email.');
        const update = revoke
          ? { revoked: true, updatedAt: time() }
          : {
              tokenHash: hash(token),
              createdBy: who.uid,
              expiresAt: new Date(now().getTime() + 7 * 86400000).toISOString(),
              updatedAt: time(),
            };
        tx.update(ref, update);
        tx.set(key, {
          invitationId: id,
          expiresAt: update.expiresAt || d.expiresAt,
          used: false,
          revoked: !!revoke,
        });
        audit(
          tx,
          who.uid,
          `sustainability.invitation.${revoke ? 'revoked' : 'renewed'}`,
          c.orgId,
          id
        );
        return { ...d, ...update };
      });
      return {
        success: true,
        ...(!revoke ? { signupUrl: link, ...(await deliver(data, link)) } : {}),
      };
    },
    async validateInvitation(token) {
      const ref = await findLink(token);
      const result = await db.runTransaction(async (tx) => {
        const { data, org } = await linkIn(tx, ref, token);
        return {
          email: data.email,
          role: data.role,
          initialOwner: data.initialOwner === true,
          retainFormerOwner: data.retainFormerOwner === true,
          organisation: organisation(org.id, org.data()),
          expiresAt: data.expiresAt,
        };
      });
      let existingAccount = false, firstName = '', lastName = '';
      try {
        const identity = await auth.getUserByEmail(result.email);
        existingAccount = true;
        const membership = await users.doc(identity.uid).get();
        const profile = membership.exists ? membership.data() : {};
        firstName = profile.firstName || identity.displayName?.trim().split(/\s+/)[0] || '';
        lastName = profile.lastName || identity.displayName?.trim().split(/\s+/).slice(1).join(' ') || '';
      } catch (error) {
        if (error.code !== 'auth/user-not-found') throw error;
      }
      return { ...result, existingAccount, ...(existingAccount ? { firstName, lastName } : {}) };
    },
    async acceptInvitation(identity, body) {
      const who = await session(identity);
      fields(body, ['token', 'invitationId', 'firstName', 'lastName', 'title', 'emailVerificationToken']);
      const profile = {
        firstName: typeof body.firstName === 'string' ? body.firstName.trim() : '',
        lastName: typeof body.lastName === 'string' ? body.lastName.trim() : '',
        title: typeof body.title === 'string' ? body.title.trim() : '',
      };
      if ([profile.firstName, profile.lastName, profile.title].some((v) => v.length > 150))
        fail(400, 'Profile details are too long.');
      if (body.token != null && body.invitationId != null) fail(400, 'Choose one invitation.');
      const ref = body.invitationId != null
        ? await invitationForEmail(body.invitationId, who.email)
        : await findLink(body.token);
      const result = await db.runTransaction(async (tx) => {
        const { data, org } = await linkIn(tx, ref, body.invitationId != null ? null : body.token);
        if (data.email !== who.email)
          fail(403, 'Sign in with the email that received this invitation.');
        const [old, scopedOld] = await Promise.all([
          tx.get(users.doc(who.uid)),
          tx.get(v2Users.doc(who.uid)),
        ]);
        const activeMembership = scopedOld.exists ? scopedOld : old;
        const archived = await tx.get(orgMembershipRef(who.uid, org.id));
        const otherOrganisation = activeMembership.exists && membershipV2(activeMembership.data()) &&
          activeMembership.data().orgId !== org.id;
        const membership = otherOrganisation ? archived : activeMembership;
        const existingMembership = membership.data();
        const ownerTransferToExistingMember =
          (data.role === ACTION_OWNER || (data.adminManaged && data.role === 'org_owner')) &&
          membership.exists &&
          membershipV2(existingMembership) &&
          existingMembership.orgId === org.id &&
          existingMembership.status === 'active' &&
          INVITED_ROLES.includes(existingMembership.role) &&
          existingMembership.email === who.email;
        if (membership.exists && membershipV2(existingMembership) && !ownerTransferToExistingMember)
          fail(409, 'This identity already has a membership in this organisation.');
        const key = keys.doc(data.keyId),
          reservation = await tx.get(key);
        if (
          !reservation.exists ||
          reservation.data().invitationId !== ref.id ||
          reservation.data().revoked ||
          reservation.data().used
        )
          fail(409, 'This invitation is no longer current.');
        let previousOwner = null;
        if ((data.role === ACTION_OWNER && !data.initialOwner) || (data.adminManaged && data.role === 'org_owner' && (org.data().ownerUids || []).length)) {
          const owners = org.data().ownerUids || [];
          if (data.retainFormerOwner && owners[0] !== data.createdBy)
            fail(409, 'The owner changed. Request a new transfer invitation.');
          if (owners.length !== 1 || owners[0] === who.uid)
            fail(409, 'This organisation cannot complete an owner transfer.');
          previousOwner = await membershipForOrg(tx, identifier(owners[0]), org.id);
          const previous = previousOwner.data();
          if (
            !previousOwner.exists ||
            !membershipV2(previous) ||
            previous.orgId !== org.id ||
            previous.role !== org.data().accountType ||
            previous.status !== 'active'
          )
            fail(409, 'The current organisation owner is not active.');
        }
        const stamp = time(),
          existingProfile = existingMembership || (otherOrganisation ? activeMembership.data() : old.exists ? old.data() : {}),
          acceptedProfile = {
            firstName: profile.firstName || existingProfile.firstName || who.email.split('@')[0],
            lastName: profile.lastName || existingProfile.lastName || '',
            title: profile.title || existingProfile.title || '',
          },
          user = {
            ...existingProfile,
            ...acceptedProfile,
            name: `${acceptedProfile.firstName} ${acceptedProfile.lastName}`.trim(),
            ...who,
            orgId: org.id,
            accountType: org.data().accountType,
            lineOfBusiness: org.data().lineOfBusiness || null,
            role: data.role === 'org_owner' ? org.data().accountType : data.role,
            roles: data.role === 'org_owner' ? [org.data().accountType] : data.initialOwner ? (org.data().accountTypes || [data.role]) : [data.role],
            ...(data.initialOwner ? { accountTypes: org.data().accountTypes || [data.role],
              serviceTypes: org.data().serviceTypes || [], serviceType: org.data().serviceType || null } : {}),
            scope: { type: 'org' },
            status: 'active',
            membershipVersion: 2,
            revision: membershipV2(existingMembership) ? (existingMembership.revision || 0) + 1 : 1,
            invitedBy: data.createdBy,
            invitationId: ref.id,
            createdAt: membershipV2(existingMembership) ? existingMembership.createdAt : stamp,
            updatedAt: stamp,
          };
        await consumeEmailVerification(tx, who.email, body.emailVerificationToken, ref.id);
        if (otherOrganisation) tx.set(orgMembershipRef(who.uid, org.id), user, { merge: true });
        else {
          if (scopedOld.exists) tx.set(v2Users.doc(who.uid), user, { merge: true });
          else if (old.exists && membershipV2(old.data())) tx.set(users.doc(who.uid), user, { merge: true });
          else if (old.exists) tx.create(v2Users.doc(who.uid), user);
          else tx.create(users.doc(who.uid), user);
          if (!old.exists || membershipV2(old.data())) tx.set(legacy(who.uid), user, { merge: true });
        }
        if (data.initialOwner === true || (data.adminManaged && data.role === 'org_owner' && !previousOwner)) {
          tx.update(org.ref, {
            ownerUids: [who.uid],
            initialOwnerInvitationId: null, adminOwnerInvitationId: null,
            revision: (org.data().revision || 0) + 1,
            updatedAt: stamp,
          });
          audit(tx, who.uid, 'sustainability.initial_owner.accepted', org.id, who.uid, { invitationId: ref.id });
        }
        if (previousOwner) {
          const former = previousOwner.data(),
            inactive = {
              ...(data.adminManaged || data.retainFormerOwner ? { status: 'active', role: 'org_admin', roles: ['org_admin'] } : { status: 'inactive' }),
              revision: former.revision + 1,
              updatedAt: stamp,
              updatedBy: who.uid,
              ownerTransferredTo: who.uid,
              ownerTransferredAt: stamp,
            };
          tx.set(previousOwner.ref, inactive, { merge: true });
          if (previousOwner.ref.path.startsWith('partnerUsers/')) tx.set(legacy(previousOwner.data().uid || previousOwner.id), inactive, { merge: true });
          tx.update(org.ref, {
            ownerUids: [who.uid],
            revision: org.data().revision + 1,
            updatedAt: stamp, adminOwnerInvitationId: null,
          });
          audit(
            tx,
            who.uid,
            'sustainability.owner.transferred',
            org.id,
            previousOwner.data().uid || previousOwner.id,
            { newOwnerUid: who.uid, invitationId: ref.id }
          );
        }
        tx.update(ref, {
          used: true,
          usedBy: who.uid,
          usedAt: stamp,
          updatedAt: stamp,
        });
        tx.update(key, { used: true });
        audit(
          tx,
          who.uid,
          'sustainability.invitation.accepted',
          org.id,
          who.uid,
          { invitationId: ref.id, role: data.role }
        );
        return {
          user: member(who.uid, user),
          organisation: organisation(org.id, org.data()),
          ...(previousOwner && !data.adminManaged && !data.retainFormerOwner ? { ownerTransfer: { formerOwnerUid: previousOwner.data().uid || previousOwner.id } } : {}),
        };
      });
      if (result.ownerTransfer) {
        let formerOwnerAuthDisabled = false;
        if (typeof auth.updateUser === 'function') {
          try {
            await auth.updateUser(result.ownerTransfer.formerOwnerUid, {
              disabled: true,
            });
            formerOwnerAuthDisabled = true;
          } catch (_) {
            formerOwnerAuthDisabled = false;
          }
        }
        if (formerOwnerAuthDisabled) {
          const disabledAt = time();
          await Promise.all([
            users.doc(result.ownerTransfer.formerOwnerUid).set(
              { authDisabledAt: disabledAt },
              { merge: true }
            ),
            legacy(result.ownerTransfer.formerOwnerUid).set(
              { authDisabledAt: disabledAt },
              { merge: true }
            ),
          ]).catch(() => {});
        }
        return {
          ...result,
          ownerTransfer: {
            complete: true,
            formerOwnerAuthDisabled,
            ...(formerOwnerAuthDisabled
              ? {}
              : {
                  warning:
                    'Ownership transferred, but the previous Firebase sign-in could not be disabled automatically. Contact an administrator.',
                }),
          },
        };
      }
      return result;
    },
  };
}
module.exports = {
  createSustainabilityAccounts,
  requirePasswordIdentity,
  membershipV2,
  ACTION_OWNER,
  SERVICE_PROVIDER,
  PROVIDER_SERVICES,
  INVITED_ROLES,
};
