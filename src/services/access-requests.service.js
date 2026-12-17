const crypto = require('node:crypto');
const { fail } = require('./partner-project-policy');
const { requirePasswordIdentity, ACTION_OWNER, SERVICE_PROVIDER } = require('./sustainability-accounts.service');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const str = (v, label, max, optional = false) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if ((!optional && !s) || s.length > max) fail(400, 'Enter a valid ' + label + '.');
  return s;
};
const date = v => v?.toDate?.()?.toISOString() || (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);
function view(doc, source = 'partner') {
  const d = doc.data();
  return { id: source + '-' + doc.id, source, sourceId: doc.id, name: d.name || '',
    email: d.email || '', mobileNumber: d.mobileNumber || '', organizationName: d.organizationName || '',
    organizationType: d.organizationType || '', reason: d.reason || d.notes || '',
    status: d.status || 'pending', createdAt: date(d.createdAt), updatedAt: date(d.updatedAt),
    assignedOrgId: d.assignedOrgId || null };
}
function createAccessRequests({ db, consumerDb = db, auth, notify = require('./email.service') }) {
  const requests = db.collection('signupRequests');
  async function admin(identity) {
    const who = await requirePasswordIdentity(auth, identity);
    const doc = await db.collection('partnerUsers').doc(who.uid).get(), d = doc.data();
    if (!doc.exists || (d.status && d.status !== 'active') ||
      ![...(Array.isArray(d.roles) ? d.roles : []), d.role].includes('puviyan_admin'))
      fail(403, 'Puviyan administrator access is required.');
    return who;
  }
  function normalized(body) {
    const email = str(body.email, 'email', 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email.');
    const name = str(body.name, 'full name', 100);
    const mobileNumber = str(body.mobileNumber, 'mobile number', 20);
    if (mobileNumber.replace(/\D/g, '').length < 10) fail(400, 'Enter a valid mobile number.');
    return { email, name, mobileNumber, organizationName: str(body.organizationName, 'organization name', 150),
      organizationType: str(body.organizationType, 'organization type', 100),
      reason: str(body.reason || body.notes, 'reason', 1000, true) };
  }
  async function notifyAdmins(data, id) {
    const users = await db.collection('partnerUsers').get();
    const recipients = [...new Set(users.docs.map(d => d.data()).filter(d =>
      (!d.status || d.status === 'active') &&
      [...(Array.isArray(d.roles) ? d.roles : []), d.role].includes('puviyan_admin')
    ).map(d => d.email).filter(Boolean))];
    const configured = (process.env.ACCESS_REQUEST_REVIEW_EMAILS || '').split(',').map(s => s.trim()).filter(Boolean);
    const to = [...new Set([...recipients, ...configured])];
    if (!to.length) return false;
    const result = await notify.sendAccessRequestNotice({ ...data, to, requestId: id });
    return result.success === true;
  }
  return {
    admin,
    async submit(body) {
      const data = normalized(body);
      const key = db.collection('partnerAccessRequestKeys').doc(hash(data.email));
      const ref = requests.doc();
      await db.runTransaction(async tx => {
        const prior = await tx.get(key);
        if (prior.exists && prior.data().status === 'pending') fail(409, 'A request is already pending for this email.');
        const stamp = new Date().toISOString();
        tx.create(ref, { ...data, requestType: 'organization_get_started', kind: 'organization_access',
          status: 'pending', createdAt: stamp, updatedAt: stamp });
        tx.set(key, { requestId: ref.id, status: 'pending', updatedAt: stamp });
      });
      let notificationSent = false;
      try { notificationSent = await notifyAdmins(data, ref.id); } catch (_) {}
      let acknowledgementSent = false;
      try { acknowledgementSent = (await notify.sendGetStartedAcknowledgement({ to: data.email, name: data.name, organizationName: data.organizationName })).success === true; } catch (_) {}
      await ref.set({ notificationSent, acknowledgementSent }, { merge: true });
      return { id: ref.id, status: 'pending' };
    },
    async list(identity) {
      await admin(identity);
      const [partner, consumer] = await Promise.all([
        requests.get(), consumerDb === db ? Promise.resolve(null) : consumerDb.collection('signupRequests').get()
      ]);
      const list = partner.docs.filter(d => !d.data().importedConsumerId && d.data().kind !== 'role_change').map(d => view(d));
      if (consumer) for (const d of consumer.docs) list.push(view(d, 'consumer'));
      return { requests: list.sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt))) };
    },
    async legacy(identity, id) {
      await admin(identity);
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) fail(400, 'Invalid request ID.');
      const doc = await consumerDb.collection('signupRequests').doc(id).get();
      if (!doc.exists) fail(404, 'Request not found.');
      return { ...view(doc, 'consumer'), raw: doc.data() };
    },
    async importLegacy(identity, id, data) {
      await admin(identity);
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) fail(400, 'Invalid request ID.');
      const ref = requests.doc('consumer-' + id);
      await db.runTransaction(async tx => {
        const old = await tx.get(ref);
        if (!old.exists) tx.create(ref, { ...data, importedConsumerId: id });
      });
      return { id: 'partner-' + ref.id };
    },
    async markLegacy(identity, id, decision) {
      const who = await admin(identity);
      if (!['approved', 'rejected'].includes(decision)) fail(400, 'Invalid decision.');
      await consumerDb.collection('signupRequests').doc(id).set({ status: decision, reviewedBy: who.uid, updatedAt: new Date().toISOString() }, { merge: true });
    },
    async review(identity, id, body) {
      const who = await admin(identity);
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) fail(400, 'Invalid request ID.');
      if (!['approve', 'deny'].includes(body.decision)) fail(400, 'Choose approve or deny.');
      const ref = requests.doc(id), token = crypto.randomBytes(32).toString('base64url');
      const inviteRef = db.collection('partnerV2Invitations').doc();
      const base = process.env.PARTNER_APP_SIGNUP_URL;
      let signup;
      if (body.decision === 'approve') {
        try { signup = new URL(base); } catch (_) { fail(503, 'Configure the Partner signup URL.'); }
        if (signup.protocol !== 'https:' || signup.username || signup.password) fail(503, 'Configure a valid signup URL.');
        signup.searchParams.set('flow', 'sustainability-v2'); signup.searchParams.set('token', token);
      }
      const result = await db.runTransaction(async tx => {
        const doc = await tx.get(ref), d = doc.data();
        if (!doc.exists) fail(404, 'Request not found.');
        if (d.status !== 'pending') fail(409, 'This request has already been reviewed.');
        const stamp = new Date().toISOString();
        if (body.decision === 'deny') {
          tx.update(ref, { status: 'rejected', rejectionReason: str(body.reason || 'Request not approved', 'reason', 1000),
            reviewedBy: who.uid, updatedAt: stamp });
          return { ...d, status: 'rejected' };
        }
        const orgId = body.orgId || d.assignedOrgId || ('org-' + hash(id).slice(0, 24));
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(orgId)) fail(400, 'Invalid organization ID.');
        const orgRef = db.collection('organizations').doc(orgId), org = await tx.get(orgRef);
        if (org.exists && (!org.data().membershipVersion || org.data().status !== 'active' || (org.data().ownerUids || []).length))
          fail(409, 'Choose an active sustainability organization without an owner. Use Manage team for existing organizations.');
        const type = body.accountType || ACTION_OWNER;
        if (![ACTION_OWNER, SERVICE_PROVIDER].includes(type)) fail(400, 'Invalid organization role.');
        const name = org.exists ? org.data().name : str(d.organizationName, 'organization name', 150);
        const accountType = org.exists ? org.data().accountType : type;
        const services = Array.isArray(body.serviceTypes) ? body.serviceTypes : [];
        if (!org.exists && type === SERVICE_PROVIDER && (!services.length || services.some(x => !['NGO services','ESG services','Environmental services'].includes(x))))
          fail(400, 'Choose a service category.');
        const key = db.collection('partnerV2InvitationKeys').doc(hash(orgId + ':' + d.email));
        const prior = await tx.get(key);
        if (prior.exists && !prior.data().used && !prior.data().revoked && Date.parse(prior.data().expiresAt) > Date.now())
          fail(409, 'An invitation is already pending.');
        const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
        if (!org.exists) tx.create(orgRef, { name, membershipVersion: 2, status: 'active', accountType,
          accountTypes: [accountType], ownerUids: [], lineOfBusiness: accountType === ACTION_OWNER ? (d.organizationType || 'Other') : null,
          serviceTypes: accountType === SERVICE_PROVIDER ? services : [], serviceType: accountType === SERVICE_PROVIDER ? services[0] : null,
          revision: 1, createdAt: stamp, createdBy: who.uid, initialOwnerInvitationId: inviteRef.id });
        else tx.update(orgRef, { initialOwnerInvitationId: inviteRef.id, updatedAt: stamp });
        tx.create(inviteRef, { orgId, orgName: name, email: d.email, role: accountType, initialOwner: true,
          createdBy: who.uid, createdAt: stamp, updatedAt: stamp, expiresAt, tokenHash: hash(token), used: false, revoked: false, keyId: key.id });
        tx.set(key, { invitationId: inviteRef.id, expiresAt, used: false, revoked: false });
        tx.update(ref, { status: 'approved', assignedOrgId: orgId, assignedOrgName: name, reviewedBy: who.uid, updatedAt: stamp });
        return { ...d, organizationName: name, status: 'approved', orgId };
      });
      let emailSent = false;
      if (result.status === 'approved') {
        try { emailSent = (await notify.sendAccessApproved({ ...result, signupUrl: signup.toString() })).success === true; } catch (_) {}
      }
      await ref.set({ decisionEmailSent: emailSent }, { merge: true });
      return { status: result.status, emailSent, ...(signup ? { signupUrl: signup.toString() } : {}) };
    }
  };
}
module.exports = { createAccessRequests };
