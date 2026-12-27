const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { fail, contextFor, assertOrg, text, validDate, projectBoundary, assertProjectBoundary, treeMetadata, imageType } = require('../services/partner-project-policy');

const { getPartnerFirestore, getPartnerAuth } = require('../config/firebase.config');
const { apiLimiter, partnerAppLimiter } = require('../middleware/rateLimit.middleware');
const { getPartnerTreeBucket } = require('../services/partner-tree-storage.service');
const { createPartnerManagement } = require('../services/partner-management.service');
const { createSustainabilityRouter } = require('./sustainability-accounts.routes');
const { requirePasswordIdentity } = require('../services/sustainability-accounts.service');
const { createPlantingMonitoring } = require('../services/planting-monitoring.service');
const { createPlantingPhotoAssessor } = require('../services/planting-photo-assessment.service');
const { createAccountDeletion } = require('../services/account-deletion.service');
const { createPiaTreeCarbonImpact, FACTORS, FACTOR_LIBRARY_VERSION, MODEL_NAME } = require('../services/pia-tree-carbon-impact.service');
const { createInAppProjectNotifications } = require('../services/in-app-project-notifications.service');
const { createTreeProjectActions } = require('../services/tree-project-actions.service');
const treeQr = require('../services/tree-qr-labels.service');
const { serializeProjectTree } = require('../services/project-tree-serialization');
const { isImplementationOrganisation, isServiceProviderOrganisation, organisationPartnerPrefix, ASSURANCE_ROLES, PARTNER_TYPES, buildWaterBodyProject, queuePartnerNotifications, saveProjectRelations, selectedPartner } = require('../services/water-body-project');
const waterOutcomeMasters = require('../services/water-body-outcomes');
const { geohashForLocation } = require('geofire-common');

// Reuse the shared API's initialized Firebase apps; dependencies remain injectable for tests.
function createPartnerAppRouter({ db = getPartnerFirestore(), consumerDb = db, auth = getPartnerAuth(),
  getBucket = getPartnerTreeBucket, logger = console, managementOptions = {}, sustainabilityOptions = {}, monitoringOptions = {}, vegetationOptions = {} } = {}) {
  const router = express.Router();
  router.use('/v2', apiLimiter, createSustainabilityRouter({db,consumerDb,auth,options:sustainabilityOptions, getBucket, logger}));
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const projects = db.collection('partnerProjects');
  const pricing = require('../services/tree-project-pricing.service').createTreePricing(db);
  const management = createPartnerManagement({ db, auth, ...managementOptions });
  const assess = monitoringOptions.assess || createPlantingPhotoAssessor({ db });
  const carbonImpact = createPiaTreeCarbonImpact({ db });
  const overviewCalculations = new Map();
  const monitoring = createPlantingMonitoring({ db, getBucket, logger, ...monitoringOptions, assess, carbonImpact });
  const accountDeletion = createAccountDeletion({ db, auth, getBucket, logger });
  const inAppNotifications = createInAppProjectNotifications({ db });
  const projectMapMarkerCache = new Map();
  const resolvedLogoUrl = async (data) => {
    if (data?.logoStoragePath) {
      try {
        const [url] = await getBucket().file(data.logoStoragePath).getSignedUrl({ action: 'read', expires: Date.now() + 7 * 24 * 60 * 60 * 1000 });
        return url;
      } catch (error) {
        logger.warn('Organization logo URL could not be signed', { error: error.message });
        return null;
      }
    }
    return data?.logoUrl || data?.logo || data?.imageUrl || null;
  };
  const actionOwnerMapMarker = async (org) => {
    const storagePath = org?.logoStoragePath;
    if (typeof storagePath !== 'string' || !storagePath.startsWith('partner-branding/')) return null;
    const cached = projectMapMarkerCache.get(storagePath);
    if (cached) return cached;
    try {
      const [logoBytes] = await getBucket().file(storagePath).download();
      const { data: pixels, info } = await sharp(logoBytes).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const { width, height, channels } = info;
      const visited = new Uint8Array(width * height);
      const queue = new Uint32Array(width * height);
      let head = 0;
      let tail = 0;
      const isBackground = (index) => {
        const offset = index * channels;
        const red = pixels[offset];
        const green = pixels[offset + 1];
        const blue = pixels[offset + 2];
        const alpha = pixels[offset + 3];
        if (alpha === 0) return true;
        const low = Math.min(red, green, blue);
        const high = Math.max(red, green, blue);
        return low > 180 && high - low < 18;
      };
      const addBackgroundPixel = (index) => {
        if (index < 0 || index >= width * height || visited[index] || !isBackground(index)) return;
        visited[index] = 1;
        queue[tail++] = index;
      };
      for (let x = 0; x < width; x++) {
        addBackgroundPixel(x);
        addBackgroundPixel((height - 1) * width + x);
      }
      for (let y = 0; y < height; y++) {
        addBackgroundPixel(y * width);
        addBackgroundPixel(y * width + width - 1);
      }
      while (head < tail) {
        const index = queue[head++];
        pixels[index * channels + 3] = 0;
        const x = index % width;
        if (x > 0) addBackgroundPixel(index - 1);
        if (x + 1 < width) addBackgroundPixel(index + 1);
        if (index >= width) addBackgroundPixel(index - width);
        if (index + width < width * height) addBackgroundPixel(index + width);
      }
      let left = width, top = height, right = -1, bottom = -1;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (pixels[(y * width + x) * channels + 3] === 0) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
        }
      }
      if (right < left || bottom < top) return null;
      const logo = await sharp(pixels, { raw: info })
        .extract({ left, top, width: right - left + 1, height: bottom - top + 1 })
        .resize(56, 56, {
        fit: 'contain',
        background: { r: 255, g: 255, b: 255, alpha: 0 },
      }).png().toBuffer();
      const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="100" viewBox="0 0 80 100"><path d="M40 97C32 86 6 58 6 36a34 34 0 1 1 68 0c0 22-26 50-34 61Z" fill="#fff" stroke="#48C84F" stroke-width="3"/><circle cx="40" cy="34" r="30" fill="#fff"/><image href="data:image/png;base64,${logo.toString('base64')}" x="19" y="9" width="42" height="50" preserveAspectRatio="xMidYMid meet"/></svg>`);
      const marker = await sharp(svg).png().toBuffer();
      if (projectMapMarkerCache.size >= 100) {
        projectMapMarkerCache.delete(projectMapMarkerCache.keys().next().value);
      }
      projectMapMarkerCache.set(storagePath, marker);
      return marker;
    } catch (error) {
      logger.warn('Action-owner map logo could not be rendered', { error: error.message });
      return null;
    }
  };
  const treeProjectActions = createTreeProjectActions({ db, getBucket });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 1, fieldSize: 16 * 1024 } });
  router.use(async (req, _res, next) => {
    try {
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
      if (!token) fail(401, 'Please sign in to continue.');
      let decoded;
      try { decoded = await auth.verifyIdToken(token, true); }
      catch (_) { fail(401, 'Your session has expired. Please sign in again.'); }
      req.identity = { uid: decoded.uid, email: decoded.email || '', signInProvider: decoded.firebase?.sign_in_provider, authTime: decoded.auth_time };
      const scopedMembership = await db.collection('partnerV2Users').doc(decoded.uid).get();
      const membership = scopedMembership.exists ? scopedMembership : await db.collection('partnerUsers').doc(decoded.uid).get();
      if (!scopedMembership.exists && membership.data()?.membershipVersion === 2) {
        await requirePasswordIdentity(auth,req.identity);
        const org = await db.collection('organizations').doc(membership.data().orgId).get();
        const isAccountDeletion = req.path === '/account' && req.method === 'DELETE';
        if ((!org.exists || !['active', 'deleting'].includes(org.data().status)) && !isAccountDeletion) fail(403,'The organisation is inactive.');
        const isProjectPartnerLookup = req.path === '/project-partners' && req.method === 'GET';
        const isProjectNotifications = req.path === '/project-notifications' && req.method === 'GET';
        const isTreeSpecies = req.path === '/tree-species' && req.method === 'GET';
        const isTreePrice = req.path === '/tree-project-price' && req.method === 'GET';
        const isWaterBodyMasterRead = req.path === '/water-body/masters' && req.method === 'GET';
        const isMapTilesToken = req.path === '/maps/tiles/token' && req.method === 'GET';
        const isMapPreview = /^\/projects\/[^/]+\/report\/map$/.test(req.path) && req.method === 'GET';
        if ((!/^\/(projects(?:\/|$)|me$|account$)/.test(req.path) && !isProjectPartnerLookup && !isProjectNotifications && !isTreeSpecies && !isTreePrice && !isWaterBodyMasterRead && !isMapTilesToken && !isMapPreview) || (req.path === '/account' && !['GET', 'DELETE'].includes(req.method))) fail(403,'Use the sustainability v2 account and member APIs.');
        if (req.method === 'POST' && /\/trees$/.test(req.path)) fail(410,'Update the app to submit planting evidence with a capture session.');
      }
      next();
    } catch (error) { next(error); }
  });
  router.use(partnerAppLimiter);
  // Authenticated account routes also serve invited users who are not onboarded yet.
  router.get('/account', wrap(async (req,res) => res.json(await management.account(req.identity))));
  router.patch('/account', wrap(async (req,res) => res.json(await management.profile(req.identity,req.body))));
  router.delete('/account', wrap(async (req,res) => res.json(await accountDeletion.deleteAccount(req.identity, req.body?.confirmation))));
  router.get('/account/requests', wrap(async (req,res) => res.json(await management.ownRequests(req.identity))));
  router.post('/account/complete-signup', wrap(async (req,res) => res.json(await management.complete(req.identity,req.body.token))));
  router.use(async (req,_res,next) => {
    try { const scoped = await db.collection('partnerV2Users').doc(req.identity.uid).get();
      const user = scoped.exists ? scoped : await db.collection('partnerUsers').doc(req.identity.uid).get();
      let data = user.exists ? user.data() : null;
      if (scoped.exists) {
        const portalUser = await db.collection('partnerUsers').doc(req.identity.uid).get();
        if (portalUser.exists && (portalUser.data().roles || []).includes('puviyan_admin')) {
          data = { ...data, roles: [...new Set([...(data.roles || []), 'puviyan_admin'])] };
        }
      }
      let collaborationMap = {};
      if (data?.membershipVersion === 2 && data.orgId && (data.accountType === 'sustainability_service_provider' || (data.roles || []).includes('sustainability_service_provider'))) {
        const links = await db.collection('partnerV2Collaborators').where('providerOrgId', '==', data.orgId).limit(500).get();
        collaborationMap = Object.fromEntries(links.docs.filter(d => d.data().status === 'active').map(d => [d.data().actionOwnerOrgId, d.data().access]));
      }
      req.context = contextFor(req.identity.uid,data,collaborationMap); next();
    } catch(error) { next(error); }
  });
  // Issue short-lived OAuth credentials for Google Map Tiles. The runtime
  // identity has only Service Usage Consumer permission; never ship a
  // long-lived Maps API key in the Flutter bundle.
  router.get('/maps/tiles/token', wrap(async (req, res) => {
    if (!req.context?.uid) fail(401, 'Please sign in to continue.');
    const metadataUrl = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
    const response = await fetch(metadataUrl, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      logger.error?.('Map Tiles OAuth token request failed', { status: response.status });
      fail(503, '3D map access is temporarily unavailable.');
    }
    const credential = await response.json();
    const projectId = process.env.MAP_TILES_BILLING_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || 'puviyan-partner-stage';
    res.set('Cache-Control', 'no-store');
    res.json({ accessToken: credential.access_token, expiresIn: credential.expires_in, projectId });
  }));
  router.post('/account/role-requests', wrap(async (req,res) => res.status(201).json(await management.requestRoles(req.context,req.identity,req.body))));
  router.get('/management/organisations', wrap(async (req,res) => res.json(await management.organisations(req.context))));
  router.post('/management/organisations', wrap(async (req,res) => res.status(201).json(await management.saveOrganisation(req.context,null,req.body))));
  router.patch('/management/organisations/:orgId', wrap(async (req,res) => res.json(await management.saveOrganisation(req.context,req.params.orgId,req.body))));
  router.get('/management/users', wrap(async (req,res) => res.json(await management.listUsers(req.context,req.query.orgId))));
  router.patch('/management/users/:uid', wrap(async (req,res) => res.json(await management.updateUser(req.context,req.params.uid,req.body))));
  router.get('/management/invitations', wrap(async (req,res) => res.json(await management.listInvites(req.context,req.query.orgId))));
  router.post('/management/invitations', wrap(async (req,res) => res.status(201).json(await management.invite(req.context,req.body))));
  router.post('/management/invitations/:id', wrap(async (req,res) => res.json(await management.changeInvite(req.context,req.params.id,req.body))));
  router.get('/management/requests', wrap(async (req,res) => res.json(await management.listRequests(req.context,req.query.status))));
  router.post('/management/requests/:id/review', wrap(async (req,res) => res.json(await management.review(req.context,req.params.id,req.body))));
  function projectRef(id) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id || '')) fail(400, 'Invalid project ID.');
    return projects.doc(id);
  }
  async function loadProject(req, write = false) {
    const ref = projectRef(req.params.id);
    const snapshot = await ref.get();
    const project = snapshot.exists ? snapshot.data() : null;
    if (!project) fail(404, 'Project not found.');
    const c = req.context;
    const isOwner = c.superAdmin || c.orgId === project.orgId;
    const collaborationAccess = c.collaborations?.[project.orgId];
    let assignedPartner = null;
    if (!isOwner && !collaborationAccess && c.orgId) {
      const assignment = await ref.collection('partners').where('partnerOrgId', '==', c.orgId).limit(1).get();
      assignedPartner = assignment.docs[0]?.data() || null;
    }
    if (!isOwner && !collaborationAccess && !assignedPartner) fail(403, 'This organisation is outside your access.');
    if (c.departmentScoped && isOwner && !c.departmentIds.includes(project.departmentId)) fail(403, 'This project is outside your department access.');
    if (write) {
      if (!c.canWrite) fail(403, 'Your approved roles allow viewing only.');
      if (collaborationAccess && (!c.providerCanWrite || collaborationAccess !== 'write')) fail(403, 'Your approved roles allow viewing only.');
      if (assignedPartner && assignedPartner.access !== 'write') fail(403, 'This partner has view-only access to the project.');
    }
    await ensureProjectCode(ref, project);
    return { ref, project, assignedPartner, isOwner };
  }
  router.get('/projects/:id/report/map', wrap(async (req, res) => {
    const { project } = await loadProject(req);
    const apiKey = process.env.GOOGLE_MAPS_STATIC_API_KEY;
    if (!apiKey) fail(503, 'Google map previews are not configured yet.');
    const boundary = project.boundary || {};
    const center = boundary.center || boundary;
    const lat = Number(center.latitude ?? center.lat);
    const lng = Number(center.longitude ?? center.lng ?? center.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      fail(422, 'This project does not have a valid map location.');
    }
    const ownerOrg = project.orgId
      ? await db.collection('organizations').doc(project.orgId).get()
      : null;
    const ownerMarker = ownerOrg?.exists
      ? await actionOwnerMapMarker(ownerOrg.data())
      : null;
    const params = new URLSearchParams({
      size: '640x360',
      scale: '2',
      maptype: 'satellite',
      ...(!ownerMarker ? { markers: `color:green|${lat},${lng}` } : {}),
      key: apiKey,
    });
    const vertices = boundary.vertices;
    if (Array.isArray(vertices) && vertices.length >= 3) {
      const encodeValue = value => {
        let encoded = value < 0 ? ~(value << 1) : value << 1;
        let result = '';
        while (encoded >= 0x20) {
          result += String.fromCharCode((0x20 | (encoded & 0x1f)) + 63);
          encoded >>= 5;
        }
        return result + String.fromCharCode(encoded + 63);
      };
      let previousLat = 0, previousLng = 0;
      let path = '';
      for (const point of vertices) {
        const pointLat = Math.round(point.latitude * 1e5);
        const pointLng = Math.round(point.longitude * 1e5);
        path += encodeValue(pointLat - previousLat) + encodeValue(pointLng - previousLng);
        previousLat = pointLat;
        previousLng = pointLng;
      }
      const first = vertices[0];
      path += encodeValue(Math.round(first.latitude * 1e5) - previousLat) +
        encodeValue(Math.round(first.longitude * 1e5) - previousLng);
      params.set('path', `fillcolor:0x39BE5740|color:0x39BE57FF|weight:3|enc:${path}`);
      // Frame the drawn polygon itself. The stored project pin may be several
      // kilometres away and must not pull the preview out to a broader area.
      const latitudes = vertices.map(point => Number(point.latitude)).filter(Number.isFinite);
      const longitudes = vertices.map(point => Number(point.longitude)).filter(Number.isFinite);
      if (latitudes.length >= 3 && longitudes.length >= 3) {
        const south = Math.min(...latitudes);
        const north = Math.max(...latitudes);
        const west = Math.min(...longitudes);
        const east = Math.max(...longitudes);
        const mapLat = (south + north) / 2;
        const mapLng = (west + east) / 2;
        const latitudeSpanMeters = Math.max(1, (north - south) * 111320);
        const longitudeSpanMeters = Math.max(
          1,
          (east - west) * 111320 * Math.cos(mapLat * Math.PI / 180),
        );
        const metersPerPixel = Math.max(
          latitudeSpanMeters / (360 * 0.78),
          longitudeSpanMeters / (640 * 0.78),
        );
        const zoom = Math.max(
          2,
          Math.min(20, Math.floor(Math.log2(156543.03392 * Math.cos(mapLat * Math.PI / 180) / metersPerPixel))),
        );
        params.set('center', `${mapLat},${mapLng}`);
        params.set('zoom', String(zoom));
      }
    } else {
      params.set('center', `${lat},${lng}`);
      params.set('zoom', '16');
    }
    const upstream = await fetch(`https://maps.googleapis.com/maps/api/staticmap?${params}`, {
      signal: AbortSignal.timeout(12000),
    });
    const contentType = upstream.headers.get('content-type') || '';
    if (!upstream.ok || !contentType.startsWith('image/')) {
      logger.error?.('Google Static Maps image request failed', { status: upstream.status, contentType });
      fail(502, 'Google map preview is temporarily unavailable.');
    }
    let image = Buffer.from(await upstream.arrayBuffer());
    if (!image.length || image.length > 5 * 1024 * 1024) fail(502, 'Google map preview could not be generated.');
    if (ownerMarker) {
      const [centerLat, centerLng] = (params.get('center') || `${lat},${lng}`).split(',').map(Number);
      const zoom = Number(params.get('zoom') || 16);
      const worldSize = 256 * (2 ** zoom);
      const projectToWorld = (latitude, longitude) => {
        const boundedLatitude = Math.max(-85.05112878, Math.min(85.05112878, latitude));
        const sin = Math.sin(boundedLatitude * Math.PI / 180);
        return {
          x: (longitude + 180) / 360 * worldSize,
          y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * worldSize,
        };
      };
      const mapCenter = projectToWorld(centerLat, centerLng);
      const pinPosition = projectToWorld(lat, lng);
      let deltaX = pinPosition.x - mapCenter.x;
      if (deltaX > worldSize / 2) deltaX -= worldSize;
      if (deltaX < -worldSize / 2) deltaX += worldSize;
      const scale = 2;
      const markerWidth = 80;
      const markerHeight = 100;
      const left = Math.round(640 * scale / 2 + deltaX * scale - markerWidth / 2);
      const top = Math.round(360 * scale / 2 + (pinPosition.y - mapCenter.y) * scale - markerHeight);
      if (left >= 0 && top >= 0 && left + markerWidth <= 1280 && top + markerHeight <= 720) {
        image = await sharp(image).composite([{ input: ownerMarker, left, top }]).png().toBuffer();
      }
    }
    res.set('Cache-Control', 'private, max-age=3600');
    res.json({ imageBase64: image.toString('base64'), contentType });
  }));
  async function waterOutcomeAccess(req, permission = 'read') {
    const { ref, project } = await loadProject(req, false);
    if (project.scope !== 'water_body_rejuvenation') fail(400, 'Outcome tracking is available for water body projects.');
    const outcomeId = req.params.outcomeId;
    if (!Array.isArray(project.outcomes) || !project.outcomes.includes(outcomeId)) fail(404, 'This outcome is not selected for the project.');
    const c = req.context;
    const isOwner = c.superAdmin || c.orgId === project.orgId;
    const collaborationAccess = c.collaborations?.[project.orgId];
    const relations = !isOwner && c.orgId
      ? (await ref.collection('partners').where('partnerOrgId', '==', c.orgId).limit(20).get()).docs.map(d => d.data())
      : [];
    const canEdit = c.canWrite && (isOwner || (collaborationAccess === 'write' && c.providerCanWrite) || relations.some(r => ['implementation', 'supporting'].includes(r.partnerType) && r.access === 'write'));
    const canVerify = c.canWrite && (c.superAdmin || relations.some(r => r.partnerType === 'assurance' || r.role === 'assurance'));
    if (permission === 'edit' && !canEdit) fail(403, 'Only the action owner or a write-enabled project partner can update outcome data.');
    if (permission === 'verify' && !canVerify) fail(403, 'Only an Assurance Partner can verify or flag readings.');
    return { ref, project, canEdit, canVerify };
  }
  const serialise = snapshot => ({ ...snapshot.data(), id: snapshot.id });
  const sortLatest = list => list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const identifierSequences = db.collection('partnerIdentifierSequences');
  const organisationCode = (org, orgId) => String(org?.identifierCode || org?.orgCode || org?.shortCode || org?.code || org?.name || orgId)
    .toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'ORG';
  async function projectCountForOrg(orgId) {
    const query = projects.where('orgId', '==', orgId);
    if (typeof query.count === 'function') return (await query.count().get()).data().count;
    return (await query.limit(500).get()).size;
  }
  async function projectSequenceFloor(orgCode) {
    const snapshot = await identifierSequences.where('orgCode', '==', orgCode).get();
    return Math.max(0, ...snapshot.docs.map(doc => Number.isInteger(doc.data().nextProjectNumber) ? doc.data().nextProjectNumber : 0));
  }
  async function allocateProjectCode(orgId, existingProject = false) {
    const orgSnapshot = await db.collection('organizations').doc(orgId).get();
    const code = organisationCode(orgSnapshot.data(), orgId);
    const prefixRef = identifierSequences.doc(`prefix_${code}`);
    const orgRef = identifierSequences.doc(orgId);
    const existingCount = await projectCountForOrg(orgId);
    const sharedFloor = await projectSequenceFloor(code);
    return db.runTransaction(async tx => {
      const [prefixSnapshot, orgSequenceSnapshot] = await tx.getAll(prefixRef, orgRef);
      const prefixSequence = prefixSnapshot.data() || {};
      const orgSequence = orgSequenceSnapshot.data() || {};
      const projectFloor = existingProject ? Math.max(0, existingCount - 1) : existingCount;
      const number = Math.max(
        projectFloor,
        sharedFloor,
        Number.isInteger(prefixSequence.nextProjectNumber) ? prefixSequence.nextProjectNumber : 0,
        Number.isInteger(orgSequence.nextProjectNumber) ? orgSequence.nextProjectNumber : 0,
      ) + 1;
      const updatedAt = new Date().toISOString();
      tx.set(prefixRef, { orgCode: code, nextProjectNumber: number, updatedAt }, { merge: true });
      tx.set(orgRef, { orgCode: code, nextProjectNumber: number, updatedAt }, { merge: true });
      return `${code}-PRJ${String(number).padStart(5, '0')}`;
    });
  }
  async function ensureProjectCode(ref, project) {
    if (project.projectCode) return project.projectCode;
    const orgSnapshot = await db.collection('organizations').doc(project.orgId).get();
    const code = organisationCode(orgSnapshot.data(), project.orgId);
    const prefixRef = identifierSequences.doc(`prefix_${code}`);
    const orgRef = identifierSequences.doc(project.orgId);
    const existingCount = await projectCountForOrg(project.orgId);
    const sharedFloor = await projectSequenceFloor(code);
    const projectCode = await db.runTransaction(async tx => {
      const currentProject = await tx.get(ref);
      if (currentProject.data()?.projectCode) return currentProject.data().projectCode;
      const [prefixSnapshot, orgSequenceSnapshot] = await tx.getAll(prefixRef, orgRef);
      const prefixSequence = prefixSnapshot.data() || {};
      const orgSequence = orgSequenceSnapshot.data() || {};
      const number = Math.max(
        Math.max(0, existingCount - 1),
        sharedFloor,
        Number.isInteger(prefixSequence.nextProjectNumber) ? prefixSequence.nextProjectNumber : 0,
        Number.isInteger(orgSequence.nextProjectNumber) ? orgSequence.nextProjectNumber : 0,
      ) + 1;
      const updatedAt = new Date().toISOString();
      const allocated = `${code}-PRJ${String(number).padStart(5, '0')}`;
      tx.set(prefixRef, { orgCode: code, nextProjectNumber: number, updatedAt }, { merge: true });
      tx.set(orgRef, { orgCode: code, nextProjectNumber: number, updatedAt }, { merge: true });
      tx.set(ref, { projectCode: allocated }, { merge: true });
      return allocated;
    });
    project.projectCode = projectCode;
    return projectCode;
  }
  async function ensureTreeCodes(projectRef, project, treeDocs) {
    const missing = treeDocs.filter(doc => !doc.data().treeCode);
    if (!missing.length) return {};
    const existingSequence = Math.max(0, ...treeDocs.map(doc => {
      const match = /_TRE(\d{7})$/.exec(doc.data().treeCode || '');
      return match ? Number(match[1]) : 0;
    }));
    const projectPrefix = /^(.+[-_]PRJ\d{5})/.exec(project.projectCode || '')?.[1] || projectRef.id;
    const codes = {};
    for (let offset = 0; offset < missing.length; offset += 400) {
      const chunk = missing.slice(offset, offset + 400);
      const assigned = await db.runTransaction(async tx => {
        const projectSnapshot = await tx.get(projectRef);
        const treeSnapshots = await tx.getAll(...chunk.map(doc => doc.ref));
        let sequence = Math.max(Number.isInteger(projectSnapshot.data()?.treeSequence) ? projectSnapshot.data().treeSequence : 0, existingSequence);
        const result = {};
        for (const treeSnapshot of treeSnapshots) {
          if (!treeSnapshot.exists || treeSnapshot.data().treeCode) continue;
          sequence += 1;
          const treeCode = `${projectPrefix}_TRE${String(sequence).padStart(7, '0')}`;
          tx.set(treeSnapshot.ref, { treeCode }, { merge: true });
          result[treeSnapshot.id] = treeCode;
        }
        tx.set(projectRef, { treeSequence: sequence }, { merge: true });
        return result;
      });
      Object.assign(codes, assigned);
    }
    return codes;
  }
  router.get('/me', wrap(async (req, res) => {
    const c = req.context;
    const collaboratorLinks = c.orgId ? await db.collection('partnerV2Collaborators').where('providerOrgId', '==', c.orgId).limit(500).get() : { docs: [] };
    const collaborations = collaboratorLinks.docs.filter(d => d.data().status === 'active').map(d => ({ orgId: d.data().actionOwnerOrgId, orgName: d.data().actionOwnerOrgName, access: d.data().access }));
    let orgName = 'All organisations';
    const departments = [];
    if (c.orgId) {
      const org = await db.collection('organizations').doc(c.orgId).get();
      orgName = org.data()?.name || c.orgId;
      if (c.departmentScoped) {
        for (const id of c.departmentIds) {
          const department = await db.collection('organizations').doc(c.orgId).collection('departments').doc(id).get();
          departments.push({ id, name: department.data()?.name || id });
        }
      }
    }
    res.json({ uid: c.uid, membershipVersion: c.membershipVersion, orgId: c.orgId, orgName, roles: c.roles,
      departmentScoped: c.departmentScoped, departments, canWrite: c.canWrite, collaborations });
  }));
  router.get('/organisations', wrap(async (req, res) => {
    if (!req.context.superAdmin) fail(403, 'Super admin access is required.');
    const snapshot = await db.collection('organizations').limit(500).get();
    res.json({ organisations: snapshot.docs.map(d => ({ id: d.id, name: d.data().name || d.id })) });
  }));
  router.get('/projects/carbon-impact/organisation', wrap(async (req, res) => {
    const c = req.context;
    const orgId = req.query.orgId || c.orgId;
    if (!orgId) fail(400, 'Choose an organisation to view its carbon impact.');
    if (orgId !== c.orgId && !c.collaborations?.[orgId]) assertOrg(c, orgId);
    const org = await db.collection('organizations').doc(orgId).get();
    if (!org.exists) fail(404, 'Organisation not found.');
    const projectSnapshot = await projects.where('orgId', '==', orgId).limit(500).get();
    const visible = projectSnapshot.docs
      .filter(doc => !c.departmentScoped || c.departmentIds.includes(doc.data().departmentId))
      .filter(doc => !c.collaborations?.[doc.data().orgId] || Object.hasOwn(c.collaborations, doc.data().orgId));
    const actionCounts = await Promise.all(visible.map(async doc => {
      const project = doc.data();
      if (project.scope === 'water_body_rejuvenation') {
        const actionCollection = doc.ref.collection('actions');
        if (typeof actionCollection.count === 'function') {
          return (await actionCollection.count().get()).data().count;
        }
        return (await actionCollection.limit(500).get()).size;
      }
      const selected = Array.isArray(project.plantingSitePreparation) ? project.plantingSitePreparation : [];
      const snapshot = await doc.ref.collection('treeSiteActions').get();
      const configured = new Set(selected.map(item => String(item).trim().toLowerCase()).filter(Boolean));
      for (const action of snapshot.docs) {
        if (action.data().custom === true && action.data().name) configured.add(String(action.data().name).trim().toLowerCase());
      }
      if (project.droneSurveyEnabled === true) configured.add('drone-survey');
      return configured.size;
    }));
    const impact = await carbonImpact.calculateOrganisation(orgId, visible);
    impact.summary.totalActions = actionCounts.reduce((total, count) => total + count, 0);
    res.json(impact);
  }));
  router.get('/tree-project-price', wrap(async (req, res) => {
    const quote = await pricing.quote(Number(req.query.treeGoal));
    res.set('Cache-Control', 'private, no-store').json(quote);
  }));
  router.get('/projects', wrap(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const c = req.context;
    const requestedOrgId = req.query.orgId || null;
    if (requestedOrgId && requestedOrgId !== c.orgId && !c.collaborations?.[requestedOrgId]) assertOrg(c, requestedOrgId);
    if (!requestedOrgId && !c.orgId && !c.superAdmin) fail(403, 'An organisation is required.');
    const orgIds = requestedOrgId ? [requestedOrgId] : c.superAdmin ? [] : [c.orgId, ...Object.keys(c.collaborations || {})].filter(Boolean);
    const snapshots = await Promise.all(orgIds.length ? orgIds.map(id => projects.where('orgId', '==', id).limit(500).get()) : [projects.limit(500).get()]);
    let assignedProjects = [];
    if (!c.superAdmin && c.orgId && (!requestedOrgId || requestedOrgId === c.orgId)) {
      const partnerRelations = await db.collectionGroup('partners').where('partnerOrgId', '==', c.orgId).limit(500).get();
      const refs = [...new Map(partnerRelations.docs
        .filter(doc => ['implementation', 'supporting', 'assurance', 'managed_service'].includes(doc.data().partnerType))
        .map(doc => doc.ref.parent.parent)
        .filter(ref => ref && ref.parent.path === 'partnerProjects')
        .map(ref => [ref.path, ref])).values()];
      // Firestore getAll batches reads and avoids one network round trip per relation.
      for (let i = 0; i < refs.length; i += 100) {
        assignedProjects.push(...await db.getAll(...refs.slice(i, i + 100)));
      }
    }
    const projectDocs = [...snapshots.flatMap(s => s.docs), ...assignedProjects].filter(doc => doc.exists);
    const deduped = new Map(projectDocs.map(doc => [doc.id, doc]));
    const visible = [...deduped.values()].map(serialise).filter(p => !p.deletedAt && p.status !== 'deleted' && (!c.departmentScoped || p.orgId !== c.orgId || c.departmentIds.includes(p.departmentId)) && (!c.collaborations?.[p.orgId] || Object.hasOwn(c.collaborations, p.orgId)));
    const summaries = visible.map(project => {
      if (project.scope !== 'plant_trees') return project;
      const { piaTreeCarbonImpact: impact, ...rest } = project;
      // The directory needs totals only. Species and per-tree data are fetched
      // on demand for the overview/report instead of repeated for every card.
      const { species, ...totals } = impact || {};
      return { ...rest, carbonImpact: impact ? totals : null,
        plantedTreeCount: Array.isArray(species)
          ? species.reduce((sum, row) => sum + (Number(row.plantedCount) || 0), 0) : null };
    });
    res.json({ projects: sortLatest(summaries) });
  }));
  router.get('/project-partners', wrap(async (req, res) => {
    const type = req.query.type;
    if (!PARTNER_TYPES.has(type)) fail(400, 'Choose implementation, supporting, assurance or managed service partner type.');
    if (['implementation', 'supporting', 'managed_service'].includes(type)) {
      const organisations = await db.collection('organizations').get();
      const partners = await Promise.all(organisations.docs
        .filter(doc => (type === 'managed_service' ? isServiceProviderOrganisation(doc.data()) : isImplementationOrganisation(doc.data())) && /^[a-zA-Z0-9_-]{1,123}$/.test(doc.id))
        .map(async doc => ({ id: organisationPartnerPrefix + doc.id, name: doc.data().name || doc.id,
          description: (doc.data().serviceTypes || [doc.data().serviceType]).filter(Boolean).join(', '), partnerType: type, orgId: doc.id,
          logoUrl: await resolvedLogoUrl(doc.data()) })));
      partners.sort((a, b) => a.name.localeCompare(b.name));
      return res.set('Cache-Control', 'private, max-age=300, stale-while-revalidate=3600').json({ partners });
    }
    const directory = db.collection('partnerDirectory');
    const [singleType, multipleTypes] = await Promise.all([
      directory.where('partnerType', '==', type).limit(500).get(),
      directory.where('partnerTypes', 'array-contains', type).limit(500).get(),
    ]);
    const docs = new Map([...singleType.docs, ...multipleTypes.docs].map(doc => [doc.id, doc]));
    res.set('Cache-Control', 'private, max-age=300, stale-while-revalidate=3600');
    const partners = await Promise.all([...docs.values()]
      .filter(doc => !doc.data().status || doc.data().status === 'active')
      .map(async doc => ({ id: doc.id, name: doc.data().name || doc.id, description: doc.data().description || '', partnerType: type, orgId: doc.data().orgId || doc.data().organizationId || null, logoUrl: await resolvedLogoUrl(doc.data()) })));
    res.json({ partners });
  }));
  router.get('/tree-species', wrap(async (_req, res) => {
    res.set('Cache-Control', 'private, max-age=3600, stale-while-revalidate=86400');
    const library = await carbonImpact.getFactorLibrary();
    res.json({
      model: library.model,
      factorVersion: library.version,
      species: library.factors.map((factor) => ({
        id: factor.id,
        name: factor.species,
        scientificName: factor.scientificName,
        originNativeSpecies: factor.originNativeSpecies,
        originStatusIndia: factor.originNativeSpecies,
        lifetimeTco2ePerTree: factor.lifetimeTonnes,
        annualizedKgCo2ePerTreePerYear: factor.annualKg,
        otherNames: (factor.aliases || []).filter(name =>
          name && name.toLowerCase() !== factor.species.toLowerCase() &&
          name.toLowerCase() !== (factor.scientificName || '').toLowerCase()),
      })),
    });
  }));
  async function buildTreeProject(req, { orgId, departmentId, org, c, existing = null }) {
    const projectDate = (value, label) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, `${label} must be a valid calendar date.`);
      const parsed = new Date(`${value}T00:00:00.000Z`);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) fail(400, `${label} must be a valid calendar date.`);
      return value;
    };
    const startDate = projectDate(req.body.startDate, 'Project start date');
    const endDate = projectDate(req.body.endDate, 'Project end date');
    if (endDate < startDate) fail(400, 'Project end date must be on or after its start date.');
    const phaseDate = (key, label) => {
      const value = Object.hasOwn(req.body, key) ? req.body[key] : existing?.[key];
      return value == null || value === '' ? null : projectDate(value, label);
    };
    const plantingStartDate = phaseDate('plantingStartDate', 'Planting start date');
    const plantingEndDate = phaseDate('plantingEndDate', 'Planting end date');
    const pitStartDate = phaseDate('pitStartDate', 'Pit digging start date');
    const pitEndDate = phaseDate('pitEndDate', 'Pit digging end date');
    if (plantingEndDate && (!plantingStartDate || plantingEndDate < plantingStartDate))
      fail(400, 'Planting end date must be on or after the planting start date.');
    if (pitEndDate && (!pitStartDate || pitEndDate < pitStartDate))
      fail(400, 'Pit digging end date must be on or after the pit digging start date.');

    let treeGoal;
    if (req.body.treeGoal !== undefined) {
      if (req.body.scope !== 'plant_trees') fail(400, 'Tree goals are only available for Plant Trees projects.');
      treeGoal = Number(req.body.treeGoal);
      if (!Number.isInteger(treeGoal) || treeGoal < 1 || treeGoal > 10000000) fail(400, 'Enter a tree goal between 1 and 10,000,000.');
    }
    const goalChanged = existing && treeGoal !== Number(existing.treeGoal);
    const priceSummary = existing && !goalChanged ? existing.priceSummary : treeGoal ? await pricing.quote(treeGoal) : null;
    if (goalChanged && req.body.priceAgreement !== true) fail(409, 'Review the updated project price.');
    if ((!existing && req.body.priceAgreement != null) || goalChanged) {
      if (req.body.priceAgreement !== true || !priceSummary ||
          req.body.priceRevision !== priceSummary.revision)
        fail(409, 'Project pricing changed. Review the price summary again.');
      priceSummary.agreedAt = new Date().toISOString();
      priceSummary.agreedByUid = c.uid;
    }
    const boundary = projectBoundary(req.body.boundary);
    let totalArea = null;
    if (req.body.totalArea != null) {
      const value = Number(req.body.totalArea.value);
      const requestedUnit = req.body.totalArea.unit;
      const units = {
        ha: { unit: 'ha', squareMetresPerUnit: 10000 },
        hectare: { unit: 'ha', squareMetresPerUnit: 10000 },
        hectares: { unit: 'ha', squareMetresPerUnit: 10000 },
        acre: { unit: 'acres', squareMetresPerUnit: 4046.8564224 },
        acres: { unit: 'acres', squareMetresPerUnit: 4046.8564224 },
        'sq m': { unit: 'sq m', squareMetresPerUnit: 1 },
      };
      const areaUnit = units[requestedUnit];
      if (!Number.isFinite(value) || value <= 0 || value > 1_000_000_000 || !areaUnit) {
        fail(400, 'Enter a valid positive project area in acres, hectares or sq m.');
      }
      totalArea = { value, unit: areaUnit.unit, squareMetres: value * areaUnit.squareMetresPerUnit };
    }
    const plantingSitePreparationInput = req.body.plantingSitePreparation ?? [];
    if (!Array.isArray(plantingSitePreparationInput) || plantingSitePreparationInput.length > 50) {
      fail(400, 'Planting-site preparation must be a list of up to 50 actions.');
    }
    const plantingSitePreparation = [...new Set(plantingSitePreparationInput.map((item) => {
      if (typeof item !== 'string' || !item.trim() || item.trim().length > 120) {
        fail(400, 'Each planting-site preparation action must be between 1 and 120 characters.');
      }
      return item.trim();
    }))];
    let monitoringPeriodYears;
    if (req.body.monitoringPeriodYears != null) {
      monitoringPeriodYears = Number(req.body.monitoringPeriodYears);
      if (!Number.isInteger(monitoringPeriodYears) || ![1, 3, 5, 10, 15, 20].includes(monitoringPeriodYears)) {
        fail(400, 'Choose a supported monitoring period: 1, 3, 5, 10, 15 or 20 years.');
      }
    }
    const monitoringFrequency = req.body.monitoringFrequency ?? 'Annually';
    if (!['Annually', 'Semi-annually', 'Quarterly'].includes(monitoringFrequency)) {
      fail(400, 'Choose Annually, Semi-annually or Quarterly monitoring frequency.');
    }
    const droneSurveyEnabled = req.body.droneSurveyEnabled ?? false;
    if (typeof droneSurveyEnabled !== 'boolean') {
      fail(400, 'Drone survey selection must be Yes or No.');
    }
    let plannedSpecies;
    if (req.body.plannedSpecies !== undefined) {
      if (!Array.isArray(req.body.plannedSpecies) || req.body.plannedSpecies.length > 100) {
        fail(400, 'Planned species must be a list of up to 100 entries.');
      }
      plannedSpecies = req.body.plannedSpecies.map(item => {
        const species = typeof item?.species === 'string' ? item.species.trim() : '';
        const count = Number(item?.count);
        if (!species || species.length > 100 || !Number.isInteger(count) || count < 1 || count > 10_000_000) {
          fail(400, 'Each planned species needs a name and a count between 1 and 10,000,000.');
        }
        return { species, count };
      });
    }
    const treeOutcomeIds = new Set([
      'native_tree_cover',
      'biodiversity_habitat',
      'carbon_sequestration',
      'soil_health',
      'watershed_health',
      'community_benefits',
    ]);
    const outcomes = existing ? (existing.outcomes || []) : req.body.outcomes === undefined ? [] : req.body.outcomes;
    if (!Array.isArray(outcomes) || outcomes.some(id => typeof id !== 'string' || !treeOutcomeIds.has(id))) {
      fail(400, 'Choose valid outcomes for this tree planting project.');
    }
    if (new Set(outcomes).size === 0) fail(400, 'Select at least one tree planting project outcome.');
    const verificationAssistance = req.body.verificationAssistance ?? false;
    if (typeof verificationAssistance !== 'boolean') fail(400, 'Verification assistance selection must be Yes or No.');
    const managedService = await selectedPartner(db, req.body.managedServicePartnerId, 'managed_service', verificationAssistance);
    const implementationPartner = await selectedPartner(db, req.body.implementationPartnerId, 'implementation', false);
    const supportingPartnerIds = req.body.supportingPartnerIds ?? [];
    if (!Array.isArray(supportingPartnerIds) || supportingPartnerIds.length > 50) {
      fail(400, 'Supporting organisations must be a list of up to 50 partners.');
    }
    const supportingPartners = [];
    for (const partnerId of [...new Set(supportingPartnerIds)]) {
      const partner = await selectedPartner(db, partnerId, 'supporting', true);
      supportingPartners.push(partner);
    }
    const assuranceInput = req.body.assurancePartners ?? [];
    if (!Array.isArray(assuranceInput)) fail(400, 'Assurance partners must be a list.');
    const assurancePartners = [];
    for (const item of assuranceInput) {
      if (!item || typeof item !== 'object' || !item.partnerId || !ASSURANCE_ROLES.has(item.role)) {
        fail(400, 'Choose a valid assurance partner and role.');
      }
      const partner = await selectedPartner(db, item.partnerId, 'assurance', true);
      assurancePartners.push({ ...partner, partnerType: 'assurance', role: item.role });
    }
    const isCsr = req.body.isCsr ?? false;
    if (typeof isCsr !== 'boolean') fail(400, 'CSR selection must be Yes or No.');
    const csrFinancialYear = isCsr ? (req.body.csrFinancialYear ?? null) : null;
    if (isCsr && csrFinancialYear != null && (typeof csrFinancialYear !== 'string' || !/^\d{4}-\d{2}$/.test(csrFinancialYear))) {
      fail(400, 'Choose a valid CSR financial year.');
    }
    let csrBudget = null;
    if (isCsr && req.body.csrBudget != null) {
      const amount = Number(typeof req.body.csrBudget === 'object' ? req.body.csrBudget.amount : req.body.csrBudget);
      if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000_000_000) fail(400, 'Enter a valid CSR budget amount.');
      csrBudget = { amount, currencyCode: 'INR' };
    }
    const timestamp = new Date().toISOString();
    const notificationPartners = [
      ...(managedService ? [{ ...managedService, partnerType: 'managed_service', role: 'Managed service partner' }] : []),
      ...(implementationPartner ? [{ ...implementationPartner, partnerType: 'implementation', role: 'Implementation partner' }] : []),
      ...supportingPartners.map((partner) => ({ ...partner, partnerType: 'supporting', role: 'Supporting partner' })),
      ...assurancePartners,
    ];
    const projectDescription = typeof req.body.description === 'string'
      ? req.body.description.trim()
      : '';
    if (projectDescription.length > 2000) {
      fail(400, 'Description must be at most 2000 characters.');
    }
    const landInput = req.body.landDetails;
    const landDetails = {};
    if (landInput != null) {
      if (typeof landInput !== 'object' || Array.isArray(landInput)) fail(400, 'Invalid land details.');
      for (const key of ['landOwner', 'permissionLetterReference']) {
        if (landInput[key] != null && landInput[key] !== '') landDetails[key] = text(landInput[key], key, 150);
      }
      for (const [key, allowed] of [
        ['landType', ['Government', 'Public park', 'Institutional', 'Private', 'Community', 'Forest land', 'Wetland']],
        ['permissionStatus', ['Obtained', 'Applied, awaiting approval', 'Not required']],
      ]) {
        if (landInput[key] != null) {
          if (!allowed.includes(landInput[key])) fail(400, 'Invalid ' + key + '.');
          landDetails[key] = landInput[key];
        }
      }
      if (landInput.permissionDate) landDetails.permissionDate = validDate(landInput.permissionDate, 'Permission date');
      if (landInput.existingTreesRemoved != null) {
        if (typeof landInput.existingTreesRemoved !== 'boolean') fail(400, 'Invalid existing trees response.');
        landDetails.existingTreesRemoved = landInput.existingTreesRemoved;
      }
      if (landInput.existingTreesRemovedCount != null) {
        if (!landDetails.existingTreesRemoved || !Number.isSafeInteger(landInput.existingTreesRemovedCount) ||
            landInput.existingTreesRemovedCount < 0) fail(400, 'Invalid removed tree count.');
        landDetails.existingTreesRemovedCount = landInput.existingTreesRemovedCount;
      }
    }
    landDetails.existingTreesRemoved ??= false;
    const project = {
      name: text(req.body.name, 'Project name', 100), description: projectDescription,
      ...(Object.keys(landDetails).length ? { landDetails } : {}),
      locationName: text(req.body.locationName, 'Location', 200), scope: req.body.scope,
      startDate, endDate, plantingStartDate, plantingEndDate, pitStartDate, pitEndDate,
      ...(treeGoal !== undefined ? { treeGoal } : {}),
      ...(totalArea ? { totalArea } : {}),
      ...(plannedSpecies ? { plannedSpecies } : {}),
      ...(monitoringPeriodYears !== undefined ? { monitoringPeriodYears } : {}),
      monitoringFrequency,
      droneSurveyEnabled,
      plantingSitePreparation,
      outcomes: [...new Set(outcomes)],
      implementationPartnerId: implementationPartner?.partnerId ?? null,
      implementationPartnerName: implementationPartner?.name ?? null,
      implementationPartners: implementationPartner
        ? [{ ...implementationPartner, partnerType: 'implementation' }]
        : [],
      actionOwnerOrgName: org.data().name || orgId,
      supportingPartnerIds: supportingPartners.map((partner) => partner.partnerId),
      supportingPartners: supportingPartners.map(({ partnerOrgId, ...partner }) => partner),
      managedServicePartnerId: managedService?.partnerId ?? null,
      managedServicePartnerName: managedService?.name ?? null,
      verificationAssistance,
      assurancePartners: assurancePartners.map(({ partnerOrgId, ...partner }) => partner),
      isCsr,
      ...(priceSummary ? { priceSummary } : {}),
      ...(isCsr && req.body.scheduleVIIItem ? { scheduleVIIItem: text(req.body.scheduleVIIItem, 'Schedule VII item', 150) } : {}),
      ...(isCsr && req.body.implementerCsr1Number ? { implementerCsr1Number: text(req.body.implementerCsr1Number, 'CSR-1 number', 100) } : {}),
      csrFinancialYear,
      csrBudget,
      orgId, departmentId, createdByUid: c.uid, createdAt: timestamp, status: 'active',
      updatedAt: timestamp,
      ...(boundary ? { boundary } : {}),
    };
    return { project, notificationPartners };
  }
  router.post('/projects', wrap(async (req, res) => {
    const c = req.context;
    if (!c.canWrite) fail(403, 'Your approved roles allow viewing only.');
    const orgId = req.body.orgId || c.orgId;
    if (orgId !== c.orgId && (!c.collaborations?.[orgId] || !c.providerCanWrite || c.collaborations[orgId] !== 'write')) assertOrg(c, orgId);
    const requestKey = req.body.clientRequestId;
    if (requestKey != null && (typeof requestKey !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestKey))) fail(400, 'Invalid create request ID.');
    const requestedRef = requestKey ? projects.doc(crypto.createHash('sha256').update(JSON.stringify([c.uid, orgId, requestKey])).digest('hex')) : null;
    if (requestedRef) {
      const existing = await requestedRef.get();
      if (existing.exists) return res.json({ project: { ...existing.data(), id: existing.id } });
    }
    const createProjectRecord = async data => {
      if (!requestedRef) return { ref: await projects.add(data), created: true };
      try {
        await requestedRef.create(data);
        return { ref: requestedRef, created: true };
      } catch (error) {
        if (error.code !== 6 && error.code !== 'already-exists') throw error;
        return { ref: requestedRef, created: false };
      }
    };
    const org = await db.collection('organizations').doc(orgId).get();
    if (!org.exists || (org.data().status && org.data().status !== 'active')) fail(400, 'Choose an active organisation.');
    const departmentId = req.body.departmentId || null;
    if (c.departmentScoped && !c.departmentIds.includes(departmentId)) fail(403, 'Select one of your assigned departments.');
    if (departmentId) {
      if (typeof departmentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(departmentId)) fail(400, 'Invalid department.');
      const department = await db.collection('organizations').doc(orgId).collection('departments').doc(departmentId).get();
      if (!department.exists) fail(400, 'Department not found.');
    }
    if (req.body.scope === 'water_body_rejuvenation') {
      const built = await buildWaterBodyProject(req.body, { db, orgId, uid: c.uid });
      built.project.actionOwnerOrgName = org.data().name || orgId;
      built.project.departmentId = departmentId;
      built.project.projectCode = await allocateProjectCode(orgId);
      const { ref, created } = await createProjectRecord(built.project);
      if (!created) {
        const existing = await ref.get();
        return res.json({ project: { ...existing.data(), id: ref.id } });
      }
      await saveProjectRelations(ref, built.project, built.notificationPartners);
      if (built.project.status === 'baseline_pending') {
        await queuePartnerNotifications(db, ref.id, built.project, built.notificationPartners);
        await inAppNotifications.projectCreated({ projectId: ref.id, project: built.project, orgId }).catch((error) => {
          logger.warn('Project-created notification could not be queued', { projectId: ref.id, error: error.message });
        });
      }
      return res.status(201).json({ project: { id: ref.id, ...built.project } });
    }
    if (req.body.scope !== 'plant_trees') fail(400, 'Choose Plant trees or Water Body Rejuvenation.');
    const { project, notificationPartners } = await buildTreeProject(req, { orgId, departmentId, org, c });
    project.projectCode = await allocateProjectCode(orgId);
    const { ref, created } = await createProjectRecord(project);
    if (!created) {
      const existing = await ref.get();
      return res.json({ project: { ...existing.data(), id: ref.id } });
    }
    await saveProjectRelations(ref, project, notificationPartners);
    await queuePartnerNotifications(db, ref.id, project, notificationPartners);
    await inAppNotifications.projectCreated({ projectId: ref.id, project, orgId }).catch((error) => {
      logger.warn('Project-created notification could not be queued', { projectId: ref.id, error: error.message });
    });
    res.status(201).json({ project: { id: ref.id, ...project } });
  }));
  router.patch('/projects/:id', wrap(async (req, res) => {
    const { ref, project: current } = await loadProject(req, true);
    if (current.scope === 'plant_trees') {
      const org = await db.collection('organizations').doc(current.orgId).get();
      if (!org.exists) fail(404, 'Action owner organisation not found.');
      const { project: fields, notificationPartners } = await buildTreeProject(req, {
        orgId: current.orgId, departmentId: current.departmentId || null, org, c: req.context, existing: current,
      });
      // Keep the original identity, lifecycle, pricing agreement and evidence.
      const editable = ['name', 'description', 'landDetails', 'locationName', 'startDate', 'endDate',
        'plantingStartDate', 'plantingEndDate', 'pitStartDate', 'pitEndDate',
        'treeGoal', 'totalArea', 'monitoringPeriodYears', 'monitoringFrequency', 'droneSurveyEnabled',
        'plantingSitePreparation', 'outcomes', 'implementationPartnerId', 'implementationPartnerName',
        'implementationPartners', 'supportingPartnerIds', 'supportingPartners', 'managedServicePartnerId',
        'managedServicePartnerName', 'verificationAssistance', 'assurancePartners', 'isCsr',
        'scheduleVIIItem', 'implementerCsr1Number', 'csrFinancialYear', 'csrBudget', 'boundary'];
      const changes = Object.fromEntries(editable.map(key => [key, fields[key] ?? null]));
      if (Number(fields.treeGoal) !== Number(current.treeGoal)) changes.priceSummary = fields.priceSummary;
      if (current.landDetails?.permissionLetter) {
        changes.landDetails = { ...(changes.landDetails || {}), permissionLetter: current.landDetails.permissionLetter };
      }
      const changedFields = editable.filter(key => JSON.stringify(current[key] ?? null) !== JSON.stringify(changes[key]));
      const updatedAt = new Date().toISOString();
      await ref.update({ ...changes, ...(current.plantingStartDate !== changes.plantingStartDate ? { piaTreeCarbonImpactDirty: true } : {}), updatedAt });
      if (changedFields.length) await ref.collection('auditLog').add({
        eventType: 'project.updated', actorUid: req.context.uid, changedFields, createdAt: updatedAt,
      });
      // Retain access granted explicitly to existing partner assignments.
      const previousPartners = await ref.collection('partners').get();
      const previousAccess = new Map(previousPartners.docs.map(doc => [doc.id, doc.data().access]));
      const retainedPartners = notificationPartners.map(partner => {
        const access = previousAccess.get(`${partner.partnerType || partner.role || 'supporting'}_${partner.partnerId}`);
        return access ? { ...partner, access } : partner;
      });
      await saveProjectRelations(ref, { ...current, ...changes, updatedAt }, retainedPartners);
      return res.json({ project: { id: ref.id, ...current, ...changes, updatedAt } });
    }
    if (current.scope !== 'water_body_rejuvenation') fail(400, 'Unsupported project type.');
    const org = await db.collection('organizations').doc(current.orgId).get();
    if (!org.exists) fail(404, 'Action owner organisation not found.');
    const built = await buildWaterBodyProject(req.body, { db, orgId: current.orgId, uid: req.context.uid, existing: current });
    built.project.actionOwnerOrgName = org.data().name || current.orgId;
    built.project.departmentId = current.departmentId || null;
    built.project.projectCode = current.projectCode || await allocateProjectCode(current.orgId, true);
    const changedFields = ['name', 'description', 'locationName', 'waterBodyType', 'totalArea', 'boundary', 'implementationPartnerId', 'supportingPartnerIds', 'assurancePartners', 'startDate', 'endDate', 'isCsr', 'csrFinancialYear', 'csrBudget', 'outcomes']
      .filter(key => JSON.stringify(current[key] ?? null) !== JSON.stringify(built.project[key] ?? null));
    await ref.set(built.project);
    if (changedFields.length) await ref.collection('auditLog').add({
      eventType: 'project.updated', actorUid: req.context.uid, changedFields,
      before: Object.fromEntries(changedFields.map(key => [key, current[key] ?? null])),
      after: Object.fromEntries(changedFields.map(key => [key, built.project[key] ?? null])),
      createdAt: built.project.updatedAt,
    });
    await saveProjectRelations(ref, built.project, built.notificationPartners);
    if (current.status === 'draft' && built.project.status === 'baseline_pending') {
      await queuePartnerNotifications(db, ref.id, built.project, built.notificationPartners);
      await inAppNotifications.projectCreated({ projectId: ref.id, project: built.project, orgId: built.project.orgId }).catch((error) => {
        logger.warn('Project-created notification could not be queued', { projectId: ref.id, error: error.message });
      });
    }
    return res.json({ project: { id: ref.id, ...built.project } });
  }));
  router.patch('/projects/:id/status', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'water_body_rejuvenation') fail(400, 'Only water body projects use this status flow.');
    const transitions = {
      baseline_pending: 'active',
      active: 'under_assurance',
      under_assurance: 'completed',
    };
    if (project.status === 'draft') fail(400, 'Complete the required project details before creating the project.');
    if (req.body.status !== transitions[project.status]) {
      fail(400, 'Project status must move to the next step in the project lifecycle.');
    }
    const updatedAt = new Date().toISOString();
    await ref.update({ status: req.body.status, updatedAt });
    return res.json({ project: { id: ref.id, ...project, status: req.body.status, updatedAt } });
  }));
  router.patch('/projects/:id/outcomes', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'water_body_rejuvenation') fail(400, 'Outcomes are available for water body projects.');
    if (!Array.isArray(req.body.outcomes)) fail(400, 'Supply the project outcome targets.');
    const selected = new Set(project.outcomes || []);
    const batch = db.batch();
    for (const item of req.body.outcomes) {
      if (!item || typeof item.outcomeId !== 'string' || !selected.has(item.outcomeId)) {
        fail(400, 'Update only outcomes selected for this project.');
      }
      const target = item.target == null || item.target === '' ? null : Number(item.target);
      if (target != null && (!Number.isFinite(target) || target < 0)) fail(400, 'Outcome targets must be zero or a positive number.');
      const targetUnit = item.targetUnit == null || item.targetUnit === '' ? null : text(item.targetUnit, 'Target unit', 30);
      batch.set(ref.collection('outcomes').doc(item.outcomeId), {
        projectId: ref.id,
        outcomeId: item.outcomeId,
        target,
        targetUnit,
        updatedAt: new Date().toISOString(),
      }, { merge: true });
    }
    await batch.commit();
    const results = await ref.collection('outcomes').get();
    return res.json({ outcomes: results.docs.map(serialise) });
  }));
  router.get('/water-body/masters', wrap(async (req, res) => res.json(await waterOutcomeMasters.masters(db))));
  router.put('/water-body/masters', wrap(async (req, res) => {
    if (!req.context.superAdmin) fail(403, 'Super admin access is required to edit water-body masters.');
    const { metrics, actions, outcomeNames } = req.body || {};
    if (!Array.isArray(metrics) || !Array.isArray(actions) || !outcomeNames || typeof outcomeNames !== 'object') fail(400, 'Supply metrics, actions and outcome names.');
    await db.collection('waterBodyMasters').doc('default').set({ metrics, actions, outcomeNames, updatedAt: new Date().toISOString(), updatedBy: req.context.uid });
    return res.json({ status: 'saved' });
  }));
  router.get('/projects/:id/outcomes/:outcomeId', wrap(async (req, res) => {
    const { ref, project, canEdit, canVerify } = await waterOutcomeAccess(req, 'read');
    const master = await waterOutcomeMasters.masters(db);
    const outcomeRef = ref.collection('outcomes').doc(req.params.outcomeId);
    const outcomeSnapshot = await outcomeRef.get();
    const outcome = outcomeSnapshot.exists ? outcomeSnapshot.data() : {};
    const metricDefinitions = master.metrics.filter(m => m.outcomeId === req.params.outcomeId);
    const defaults = metricDefinitions.filter(m => m.isDefault && !m.autoCalculated).map(m => m.id);
    const selectedMetrics = [...new Set([...(outcome.selectedMetrics || defaults), ...defaults])];
    const [before, targets, readings, actionSnapshot] = await Promise.all([
      outcomeRef.collection('before').get(), outcomeRef.collection('targets').get(),
      outcomeRef.collection('readings').orderBy('date', 'desc').limit(500).get(), ref.collection('actions').limit(500).get(),
    ]);
    const signed = async doc => {
      const value = { id: doc.id, ...doc.data() };
      if (value.evidenceStoragePath) {
        const [url] = await getBucket().file(value.evidenceStoragePath).getSignedUrl({ action: 'read', expires: Date.now() + 15 * 60 * 1000 });
        value.evidenceUrl = url;
      }
      return value;
    };
    return res.json({
      projectId: ref.id, outcomeId: req.params.outcomeId,
      outcomeName: master.outcomeNames[req.params.outcomeId] || req.params.outcomeId,
      selectedOutcomes: project.outcomes || [], selectedMetrics, metrics: metricDefinitions,
      actionsCatalog: master.actions.filter(a => (a.outcomeIds || []).includes(req.params.outcomeId)),
      before: await Promise.all(before.docs.map(signed)),
      baselineCorrections: await Promise.all(before.docs.map(async doc => ({ metricId: doc.id, records: await Promise.all((await doc.ref.collection('corrections').orderBy('createdAt', 'desc').limit(100).get()).docs.map(signed)) }))),
      targets: targets.docs.map(serialise),
      readings: await Promise.all(readings.docs.map(signed)),
      actions: actionSnapshot.docs.map(serialise).filter(a => (a.outcomeIds || []).includes(req.params.outcomeId)),
      canEdit, canVerify,
    });
  }));
  router.put('/projects/:id/outcomes/:outcomeId/metrics', wrap(async (req, res) => {
    const { ref } = await waterOutcomeAccess(req, 'edit');
    const master = await waterOutcomeMasters.masters(db);
    if (!Array.isArray(req.body.metricIds)) fail(400, 'Choose one or more project metrics.');
    const definitions = master.metrics.filter(m => m.outcomeId === req.params.outcomeId);
    const defaults = definitions.filter(m => m.isDefault && !m.autoCalculated).map(m => m.id);
    const selectedMetrics = [...new Set([...defaults, ...req.body.metricIds])];
    if (selectedMetrics.some(id => !definitions.some(m => m.id === id && !m.autoCalculated))) fail(400, 'Choose metrics available for this outcome.');
    const outcomeRef = ref.collection('outcomes').doc(req.params.outcomeId);
    const previous = await outcomeRef.get();
    const stamp = new Date().toISOString();
    await outcomeRef.set({ outcomeId: req.params.outcomeId, projectId: ref.id, selectedMetrics, updatedAt: stamp }, { merge: true });
    await ref.collection('auditLog').add({ eventType: 'outcome.metrics.updated', actorUid: req.context.uid, outcomeId: req.params.outcomeId, before: previous.data()?.selectedMetrics || defaults, after: selectedMetrics, createdAt: stamp });
    return res.json({ selectedMetrics });
  }));
  router.put('/projects/:id/outcomes/:outcomeId/before/:metricId', wrap(async (req, res) => {
    const { ref } = await waterOutcomeAccess(req, 'edit');
    const master = await waterOutcomeMasters.masters(db);
    const metric = waterOutcomeMasters.findMetric(master, req.params.outcomeId, req.params.metricId);
    if (!metric || metric.autoCalculated) fail(400, 'Choose an editable metric for this outcome.');
    const value = waterOutcomeMasters.numberValue(req.body.value, 'Baseline value');
    if (req.body.unit !== metric.unit) fail(400, `Use the fixed unit ${metric.unit} for ${metric.name}.`);
    const date = validDate(req.body.date, 'Baseline date').slice(0, 10);
    const evidence = text(req.body.evidence, 'Evidence', 2000);
    const quality = req.params.outcomeId === 'improved_water_quality';
    const testedBy = quality ? text(req.body.testedBy, 'Lab or agency', 160) : null;
    const nablAccredited = quality ? req.body.nablAccredited : null;
    if (quality && typeof nablAccredited !== 'boolean') fail(400, 'Choose whether the lab or agency is NABL accredited.');
    const recordRef = ref.collection('outcomes').doc(req.params.outcomeId).collection('before').doc(req.params.metricId);
    const previous = await recordRef.get();
    const stamp = new Date().toISOString();
    const previousData = previous.exists ? previous.data() : null;
    const isCorrection = previousData?.verificationStatus === 'verified';
    if (isCorrection) {
      await recordRef.collection('corrections').add({ ...previousData, replacedAt: stamp, replacedByUid: req.context.uid, correctionReason: text(req.body.correctionReason, 'Correction reason', 300) });
    }
    const data = { projectId: ref.id, outcomeId: req.params.outcomeId, metricId: metric.id, metricName: metric.name, value, unit: metric.unit, date, evidence, testedBy, nablAccredited, verificationStatus: 'pending', createdBy: req.context.uid, createdAt: stamp, updatedAt: stamp, ...(isCorrection ? { correctionOfVerifiedBaseline: true, correctionReason: text(req.body.correctionReason, 'Correction reason', 300) } : {}) };
    await recordRef.set(data);
    await ref.collection('auditLog').add({ eventType: isCorrection ? 'outcome.baseline.corrected' : 'outcome.baseline.saved', actorUid: req.context.uid, outcomeId: req.params.outcomeId, metricId: metric.id, before: previousData, after: data, createdAt: stamp });
    return res.json({ baseline: { id: recordRef.id, ...data }, correction: isCorrection });
  }));
  router.put('/projects/:id/outcomes/:outcomeId/targets/:metricId', wrap(async (req, res) => {
    const { ref } = await waterOutcomeAccess(req, 'edit');
    const master = await waterOutcomeMasters.masters(db);
    const metric = waterOutcomeMasters.findMetric(master, req.params.outcomeId, req.params.metricId);
    if (!metric || metric.autoCalculated) fail(400, 'Choose an editable metric for this outcome.');
    const outcomeRef = ref.collection('outcomes').doc(req.params.outcomeId);
    if (!(await outcomeRef.collection('before').doc(req.params.metricId).get()).exists) fail(409, 'Add the baseline reading before setting a target.');
    const value = waterOutcomeMasters.numberValue(req.body.value, 'Target value');
    const targetDate = validDate(req.body.targetDate, 'Target date').slice(0, 10);
    const stamp = new Date().toISOString();
    const targetRef = outcomeRef.collection('targets').doc(metric.id);
    const previous = await targetRef.get();
    const data = { projectId: ref.id, outcomeId: req.params.outcomeId, metricId: metric.id, metricName: metric.name, value, unit: metric.unit, targetDate, updatedBy: req.context.uid, updatedAt: stamp };
    await targetRef.set(data);
    await ref.collection('auditLog').add({ eventType: 'outcome.target.saved', actorUid: req.context.uid, outcomeId: req.params.outcomeId, metricId: metric.id, before: previous.exists ? previous.data() : null, after: data, createdAt: stamp });
    return res.json({ target: data });
  }));
  router.post('/projects/:id/outcomes/:outcomeId/readings', wrap(async (req, res) => {
    const { ref } = await waterOutcomeAccess(req, 'edit');
    const master = await waterOutcomeMasters.masters(db);
    const metric = waterOutcomeMasters.findMetric(master, req.params.outcomeId, req.body.metricId);
    if (!metric || metric.autoCalculated) fail(400, 'Choose an editable metric for this outcome.');
    const outcomeRef = ref.collection('outcomes').doc(req.params.outcomeId);
    if (!(await outcomeRef.collection('before').doc(metric.id).get()).exists) fail(409, 'Add a baseline before recording an after reading.');
    const value = waterOutcomeMasters.numberValue(req.body.value, 'Reading value');
    if (req.body.unit !== metric.unit) fail(400, `Use the fixed unit ${metric.unit} for ${metric.name}.`);
    const date = validDate(req.body.date, 'Reading date').slice(0, 10);
    const evidence = text(req.body.evidence, 'Evidence', 2000);
    const quality = req.params.outcomeId === 'improved_water_quality';
    const testedBy = quality ? text(req.body.testedBy, 'Lab or agency', 160) : null;
    const nablAccredited = quality ? req.body.nablAccredited : null;
    if (quality && typeof nablAccredited !== 'boolean') fail(400, 'Choose whether the lab or agency is NABL accredited.');
    const takenAfterActionId = req.body.takenAfterActionId || null;
    if (takenAfterActionId) {
      const action = await ref.collection('actions').doc(takenAfterActionId).get();
      if (!action.exists || !(action.data().outcomeIds || []).includes(req.params.outcomeId)) fail(400, 'Choose an action linked to this outcome.');
    }
    const stamp = new Date().toISOString();
    const recordRef = outcomeRef.collection('readings').doc();
    const data = { projectId: ref.id, outcomeId: req.params.outcomeId, metricId: metric.id, metricName: metric.name, value, unit: metric.unit, date, evidence, testedBy, nablAccredited, takenAfterActionId, verificationStatus: 'pending', createdBy: req.context.uid, createdAt: stamp };
    await recordRef.set(data);
    await ref.collection('auditLog').add({ eventType: 'outcome.after.saved', actorUid: req.context.uid, outcomeId: req.params.outcomeId, metricId: metric.id, recordId: recordRef.id, after: data, createdAt: stamp });
    return res.status(201).json({ reading: { id: recordRef.id, ...data } });
  }));
  router.post('/projects/:id/actions', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'water_body_rejuvenation') fail(400, 'Actions are available for water body projects.');
    const master = await waterOutcomeMasters.masters(db);
    const definition = master.actions.find(a => a.id === req.body.catalogId);
    if (!definition) fail(400, 'Choose an action from the project action list.');
    const outcomeIds = [...new Set(req.body.outcomeIds || [])];
    if (!outcomeIds.length || outcomeIds.some(id => !(definition.outcomeIds || []).includes(id) || !(project.outcomes || []).includes(id))) fail(400, 'Link the action to eligible selected outcomes.');
    const quantity = waterOutcomeMasters.numberValue(req.body.quantity, 'Output quantity');
    const quantityUnit = text(req.body.quantityUnit, 'Output unit', 40);
    const evidence = text(req.body.evidence, 'Action evidence', 2000);
    const stamp = new Date().toISOString();
    const recordRef = ref.collection('actions').doc();
    const data = { projectId: ref.id, catalogId: definition.id, name: definition.name, outcomeIds, quantity, quantityUnit, evidence, createdBy: req.context.uid, createdAt: stamp, updatedAt: stamp };
    await recordRef.set(data);
    await ref.collection('auditLog').add({ eventType: 'outcome.action.added', actorUid: req.context.uid, actionId: recordRef.id, after: data, outcomeIds, createdAt: stamp });
    return res.status(201).json({ action: { id: recordRef.id, ...data } });
  }));
  async function verifyWaterReading(req, res, kind) {
    const { ref } = await waterOutcomeAccess(req, 'verify');
    const outcomeRef = ref.collection('outcomes').doc(req.params.outcomeId);
    const recordRef = kind === 'baseline' ? outcomeRef.collection('before').doc(req.params.metricId) : outcomeRef.collection('readings').doc(req.params.readingId);
    const snapshot = await recordRef.get();
    if (!snapshot.exists) fail(404, 'Reading not found.');
    const status = req.body.verificationStatus;
    if (!['verified', 'flagged'].includes(status)) fail(400, 'Choose Verified or Flagged.');
    if (snapshot.data().verificationStatus === 'verified' && status !== 'verified') fail(409, 'A verified reading cannot be changed.');
    const verifierOrg = req.context.orgId ? await db.collection('organizations').doc(req.context.orgId).get() : null;
    const verifierName = req.context.superAdmin ? 'Puviyan Super Admin' : verifierOrg?.data()?.name || req.identity.email || 'Assurance Partner';
    const stamp = new Date().toISOString();
    const verification = { verificationStatus: status, verifiedByOrgId: req.context.orgId || null, verifiedByName: verifierName, verifiedByUid: req.context.uid, verifiedAt: stamp, verificationNote: (req.body.note || '').toString().trim().slice(0, 500) };
    await recordRef.update(verification);
    await ref.collection('auditLog').add({ eventType: `outcome.${kind}.${status}`, actorUid: req.context.uid, outcomeId: req.params.outcomeId, metricId: req.params.metricId || snapshot.data().metricId, recordId: recordRef.id, before: snapshot.data(), after: { ...snapshot.data(), ...verification }, createdAt: stamp });
    return res.json({ verificationStatus: status, verifiedByName: verifierName, verifiedAt: stamp });
  }
  router.patch('/projects/:id/outcomes/:outcomeId/before/:metricId/verification', wrap(async (req, res) => verifyWaterReading(req, res, 'baseline')));
  router.patch('/projects/:id/outcomes/:outcomeId/readings/:readingId/verification', wrap(async (req, res) => verifyWaterReading(req, res, 'reading')));
  router.get('/project-notifications', wrap(async (req, res) => {
    const orgId = req.context.orgId;
    if (!orgId) return res.json({ notifications: [] });
    await inAppNotifications.materializeDueGrowthReminders(orgId).catch((error) => {
      // A missing or still-building Firestore index must not make the entire
      // notifications feed unavailable. Existing notifications remain useful;
      // due reminders can be materialized on the next refresh.
      logger.warn('Due growth reminders could not be materialized', {
        orgId,
        error: error.message,
      });
    });
    const [directoryByOrg, directoryByOrganization] = await Promise.all([
      db.collection('partnerDirectory').where('orgId', '==', orgId).limit(100).get(),
      db.collection('partnerDirectory').where('organizationId', '==', orgId).limit(100).get(),
    ]);
    const partners = [...new Set([...directoryByOrg.docs, ...directoryByOrganization.docs].map(doc => doc.id))];
    const queries = [db.collection('partnerProjectNotifications').where('recipientOrgId', '==', orgId).limit(200).get()];
    for (let index = 0; index < partners.length; index += 30) {
      queries.push(db.collection('partnerProjectNotifications').where('partnerId', 'in', partners.slice(index, index + 30)).limit(200).get());
    }
    const snapshots = await Promise.all(queries);
    const notifications = new Map();
    for (const snapshot of snapshots) for (const doc of snapshot.docs) notifications.set(doc.id, serialise(doc));
    res.json({ notifications: sortLatest([...notifications.values()]) });
  }));
  router.get('/projects/:id', wrap(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const { ref, project } = await loadProject(req);
    if (req.query.view === 'overview' && project.scope === 'plant_trees') {
      const key = JSON.stringify([ref.id, project.updatedAt || null, project.treeSequence || 0, project.piaTreeCarbonImpactDirty === true]);
      if (!overviewCalculations.has(key)) {
        const calculation = carbonImpact.calculateProject(ref.id, project)
          .finally(() => overviewCalculations.delete(key));
        overviewCalculations.set(key, calculation);
      }
      const impact = await overviewCalculations.get(key);
      const summary = impact?.summary || null;
      const { piaTreeCarbonImpact: _storedImpact, ...metadata } = project;
      return res.json({ project: { ...metadata, id: ref.id, carbonImpact: summary,
        plantedTreeCount: summary?.species?.reduce((sum, row) => sum + (Number(row.plantedCount) || 0), 0) ?? null } });
    }
    if (req.query.view === 'activity' && project.scope === 'plant_trees') {
      const [activity, projectAudit, plantingAudit] = await Promise.all([
        ref.collection('activity').orderBy('createdAt', 'desc').limit(100).get(),
        ref.collection('auditLog').limit(100).get(),
        db.collection('partnerPlantingAudit').where('projectId', '==', ref.id).limit(100).get(),
      ]);
      const records = [
        ...activity.docs.map(serialise),
        ...projectAudit.docs.map(doc => {
          const item = serialise(doc);
          return { ...item, type: item.eventType || item.type || 'project_updated', actorName: item.actorName || null };
        }),
        ...plantingAudit.docs.map(doc => {
          const item = serialise(doc);
          return { ...item, type: item.action || item.type || 'planting_review', detail: item.detail || item.target || '', actorName: item.actorName || null };
        }),
      ];
      return res.json({ activity: sortLatest(records).slice(0, 200) });
    }
    const isWaterBody = project.scope === 'water_body_rejuvenation';
    const treesPromise = isWaterBody
      ? Promise.resolve({ docs: [] })
      : ref.collection('trees').limit(500).get();
    // The detail response only returns the first 500 tree records. Carbon
    // calculation can use its current PIA snapshot, or do one full scan when
    // the snapshot is stale; it should not force a full tree scan on every view.
    const impactPromise = isWaterBody
      ? Promise.resolve(null)
      : treesPromise.then(snapshot => carbonImpact.calculateProject(
          ref.id,
          project,
          snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })),
        ));
    const [events, trees, outcomes, partners, impact, activity, projectAudit, plantingAudit] = await Promise.all([
      isWaterBody ? Promise.resolve({ docs: [] }) : ref.collection('events').limit(500).get(),
      treesPromise,
      ref.collection('outcomes').limit(100).get(),
      ref.collection('partners').limit(100).get(),
      impactPromise,
      ref.collection('activity').orderBy('createdAt', 'desc').limit(100).get(),
      ref.collection('auditLog').limit(100).get(),
      isWaterBody
        ? Promise.resolve({ docs: [] })
        : db.collection('partnerPlantingAudit').where('projectId', '==', ref.id).limit(100).get(),
    ]);
    const backfilledTreeCodes = isWaterBody ? {} : await ensureTreeCodes(ref, project, trees.docs);
    const records = await Promise.all(trees.docs.map(doc => serializeProjectTree(doc, {
      getBucket, treeCode: backfilledTreeCodes[doc.id],
      carbonImpact: impact?.plantings[doc.id],
    })));
    // Resolve the first recorded planting's actor for the report without
    // attributing the planting to the current project owner.
    const timestampMillis = value => {
      if (!value) return Infinity;
      const millis = typeof value.toMillis === 'function' ? value.toMillis() : Date.parse(value);
      return Number.isFinite(millis) ? millis : Infinity;
    };
    const firstPlanting = [...trees.docs].sort((a, b) =>
      timestampMillis(a.data().capturedAt || a.data().createdAt) -
      timestampMillis(b.data().capturedAt || b.data().createdAt) ||
      timestampMillis(a.data().createdAt) - timestampMillis(b.data().createdAt)
    )[0]?.data();
    const resolveReportActor = async uid => {
      if (!uid) return null;
      const [v2, legacy] = await Promise.all([
        db.collection('partnerV2Users').doc(uid).get(),
        db.collection('partnerUsers').doc(uid).get(),
      ]);
      const user = v2.exists ? v2.data() : legacy.exists ? legacy.data() : null;
      if (!user) return null;
      const orgId = user.orgId || user.organizationId;
      const org = orgId ? (await db.collection('organizations').doc(orgId).get()).data() : null;
      return {
        actorName: user.displayName || user.name || null,
        actorRole: (Array.isArray(user.roles) ? user.roles : [user.role]).filter(Boolean).join(', ') || null,
        actorOrganisationName: org?.name || org?.organizationName || null,
      };
    };
    const firstPlantingActor = await resolveReportActor(firstPlanting?.createdByUid);
    const creatorUid = project.createdByUid || project.createdBy || null;
    let creatorName = project.createdByName || '';
    let creatorRole = project.createdByRole || null;
    let creatorOrganisationName = project.createdByOrganisationName || project.createdByOrgName || '';
    const projectOrgSnapshot = project.orgId
      ? await db.collection('organizations').doc(project.orgId).get()
      : null;
    const projectOrg = projectOrgSnapshot?.exists ? projectOrgSnapshot.data() : {};
    if (creatorUid) {
      const [v2Creator, partnerCreator] = await Promise.all([
        db.collection('partnerV2Users').doc(creatorUid).get(),
        db.collection('partnerUsers').doc(creatorUid).get(),
      ]);
      const creator = v2Creator.exists ? v2Creator.data() : partnerCreator.exists ? partnerCreator.data() : {};
      creatorName = creatorName || creator.displayName || creator.name || '';
      creatorRole ||= creator.role || (Array.isArray(creator.roles) ? creator.roles.join(', ') : null);
      const creatorOrgId = creator.orgId || creator.organizationId || project.orgId;
      if (creatorOrgId) {
        const creatorOrg = creatorOrgId === project.orgId
          ? projectOrg
          : (await db.collection('organizations').doc(creatorOrgId).get()).data();
        creatorOrganisationName = creatorOrg?.name || creatorOrg?.organizationName || creatorOrganisationName;
      }
      if (!creatorName) {
        try {
          const authUser = await auth.getUser(creatorUid);
          creatorName = authUser.displayName || '';
        } catch (_) { /* A deleted or legacy account may have no Auth profile. */ }
      }
    }
    const hydratePartner = async (item) => {
      const partner = { ...item };
      let orgId = partner.partnerOrgId || partner.orgId || partner.organizationId ||
        (partner.partnerId?.startsWith(organisationPartnerPrefix) ? partner.partnerId.slice(organisationPartnerPrefix.length) : null);
      let directoryData = {};
      if (partner.partnerId && !partner.partnerId.startsWith(organisationPartnerPrefix)) {
        const directoryEntry = await db.collection('partnerDirectory').doc(partner.partnerId).get();
        directoryData = directoryEntry.exists ? directoryEntry.data() : {};
        orgId = orgId || directoryData.orgId || directoryData.organizationId || null;
      }
      if (orgId) {
        const orgEntry = orgId === project.orgId
          ? projectOrgSnapshot
          : await db.collection('organizations').doc(orgId).get();
        const org = orgEntry?.data();
        if (org) {
          partner.partnerOrgId = orgId;
          partner.name = org.name || org.organizationName || partner.name;
          partner.logoUrl = await resolvedLogoUrl(org) || partner.logoUrl || null;
        }
      }
      partner.logoUrl ||= await resolvedLogoUrl(directoryData) || null;
      return partner;
    };
    const implementationPartners = await Promise.all(
      (Array.isArray(project.implementationPartners) && project.implementationPartners.length
        ? project.implementationPartners
        : project.implementationPartnerId
          ? [{ partnerId: project.implementationPartnerId, name: project.implementationPartnerName, partnerType: 'implementation' }]
          : []).map(hydratePartner),
    );
    const supportingPartners = await Promise.all(
      (Array.isArray(project.supportingPartners) ? project.supportingPartners : []).map(hydratePartner),
    );
    const managedServicePartner = project.managedServicePartnerId
      ? await hydratePartner({ partnerId: project.managedServicePartnerId, name: project.managedServicePartnerName, partnerType: 'managed_service' })
      : null;
    const projectResponse = {
      id: ref.id,
      ...project,
      ...(firstPlantingActor ? { firstPlantingActor } : {}),
      actionOwnerOrgName: projectOrg.name || projectOrg.organizationName || project.actionOwnerOrgName || project.orgId || '',
      actionOwnerOrgLogoUrl: await resolvedLogoUrl(projectOrg),
      managedServicePartnerName: managedServicePartner?.name || project.managedServicePartnerName || null,
      managedServicePartner: managedServicePartner || null,
      managedServicePartnerLogoUrl: managedServicePartner?.logoUrl || null,
      ...(creatorName ? { createdByName: creatorName } : {}),
      ...(creatorRole ? { createdByRole: creatorRole } : {}),
      ...(creatorOrganisationName ? { createdByOrganisationName: creatorOrganisationName } : {}),
      implementationPartners,
      supportingPartners,
      outcomeDetails: outcomes.docs.map(serialise),
      projectPartners: partners.docs.map(serialise),
      carbonImpact: impact?.summary || null,
    };
    const reportActivity = [
      ...activity.docs.map(serialise),
      ...projectAudit.docs.map(doc => {
        const item = serialise(doc);
        return { ...item, type: item.eventType || item.type || 'project_updated', actorName: item.actorName || null };
      }),
      ...plantingAudit.docs.map(doc => {
        const item = serialise(doc);
        return { ...item, type: item.action || item.type || 'planting_review', detail: item.detail || item.target || '', actorName: item.actorName || null };
      }),
    ];
    res.json({ project: projectResponse, events: sortLatest(events.docs.map(serialise)), trees: sortLatest(records), activity: sortLatest(reportActivity).slice(0, 200) });
  }));
  router.post('/projects/:id/report/download', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req);
    if (project.scope !== 'plant_trees') fail(400, 'This endpoint is for tree reports.');
    const now = new Date().toISOString();
    const reportId = `${project.projectCode || ref.id}-RPT0001`;
    const account = await db.collection('partnerV2Users').doc(req.context.uid).get();
    const fallback = account.exists ? account : await db.collection('partnerUsers').doc(req.context.uid).get();
    const user = fallback.exists ? fallback.data() : {};
    const org = req.context.orgId ? await db.collection('organizations').doc(req.context.orgId).get() : null;
    const orgData = org?.exists ? org.data() : {};
    await ref.collection('activity').add({
      type: 'report.downloaded', reportId, createdByUid: req.context.uid, createdAt: now,
      actorName: user.displayName || user.name || req.identity.name || null,
      actorRole: req.context.roles.join(', '),
      actorOrganisationName: orgData.name || orgData.organizationName || null,
    });
    res.json({ reportId, logged: true });
  }));
  // Tree planting-site actions and evidence use a separate namespace from
  // water-body outcomes and planting records. All files remain in the private
  // partner tree bucket and are exposed only through short-lived signed URLs.
  // Permission letters are private project documents. Authorize before buffering.
  const permissionLetterUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 0 } });
  const permissionAccess = async (req, res, next) => {
    try {
      const loaded = await loadProject(req, req.method !== 'GET');
      if (loaded.project.scope !== 'plant_trees') fail(400, 'Permission letters belong to Plant Trees projects.');
      req.permissionProject = loaded;
      next();
    } catch (error) { next(error); }
  };
  router.post('/projects/:id/permission-letter', permissionAccess, permissionLetterUpload.single('file'), wrap(async (req, res) => {
    const { ref, project } = req.permissionProject;
    const bytes = req.file?.buffer;
    const pdf = bytes?.subarray(0, 5).toString() === '%PDF-';
    const jpeg = bytes?.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const png = bytes?.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    if (!pdf && !jpeg && !png) fail(400, 'Choose a PDF, JPEG or PNG permission letter.');
    if (bytes.length > 10 * 1024 * 1024) fail(400, 'Permission letter must be at most 10 MB.');
    const ext = pdf ? 'pdf' : jpeg ? 'jpg' : 'png';
    const contentType = pdf ? 'application/pdf' : jpeg ? 'image/jpeg' : 'image/png';
    const storagePath = `partner-projects/${project.orgId}/${ref.id}/permission-letters/${crypto.randomUUID()}.${ext}`;
    const file = getBucket().file(storagePath);
    await file.save(bytes, { resumable: false, contentType, metadata: { cacheControl: 'private, no-store' } });
    const letter = { storagePath, contentType, uploadedAt: new Date().toISOString(), uploadedByUid: req.context.uid };
    try {
      await ref.update({ 'landDetails.permissionLetter': letter, updatedAt: letter.uploadedAt });
    } catch (error) {
      // Do not delete on an ambiguous commit until the stored reference is checked.
      const snapshot = await ref.get();
      if (snapshot.data()?.landDetails?.permissionLetter?.storagePath !== storagePath) {
        await file.delete({ ignoreNotFound: true }).catch(() => logger.error('Permission letter orphan cleanup failed'));
        throw error;
      }
    }
    res.status(201).json({ uploaded: true, uploadedAt: letter.uploadedAt });
  }));
  router.get('/projects/:id/permission-letter', permissionAccess, wrap(async (req, res) => {
    const { ref, project } = req.permissionProject;
    const letter = project.landDetails?.permissionLetter;
    const prefix = `partner-projects/${project.orgId}/${ref.id}/permission-letters/`;
    if (!letter?.storagePath?.startsWith(prefix)) fail(404, 'Permission letter not found.');
    const [url] = await getBucket().file(letter.storagePath).getSignedUrl({ action: 'read', expires: Date.now() + 5 * 60 * 1000 });
    res.set('Cache-Control', 'private, no-store').json({ url, uploadedAt: letter.uploadedAt });
  }));
  // Gallery photos are private sharing images and are excluded from report evidence.
  router.get('/projects/:id/gallery', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req);
    if (project.scope !== 'plant_trees') fail(400, 'Gallery belongs to Plant Trees projects.');
    const collection = ref.collection('siteGallery');
    const pageSize = req.query.limit === '3' ? 3 : 50;
    let query = collection.orderBy('createdAt', 'desc').limit(pageSize + 1);
    if (req.query.cursor) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(req.query.cursor)) fail(400, 'Invalid gallery cursor.');
      const cursor = await collection.doc(req.query.cursor).get();
      if (!cursor.exists) fail(400, 'Gallery cursor not found.');
      query = query.startAfter(cursor);
    }
    const snapshot = await query.get();
    const docs = snapshot.docs.slice(0, pageSize);
    const prefix = `partner-projects/${project.orgId}/${ref.id}/gallery/`;
    const photos = await Promise.all(docs.map(async doc => {
      const data = doc.data();
      if (!data.storagePath?.startsWith(prefix)) return null;
      const [url] = await getBucket().file(data.storagePath).getSignedUrl({ action: 'read', expires: Date.now() + 15 * 60 * 1000 });
      return { id: doc.id, url, createdAt: data.createdAt };
    }));
    res.set('Cache-Control', 'private, no-store').json({ photos: photos.filter(Boolean), nextCursor: snapshot.size > pageSize ? docs[docs.length - 1].id : null });
  }));
  router.post('/projects/:id/gallery', permissionAccess, permissionLetterUpload.single('file'), wrap(async (req, res) => {
    const { ref, project } = req.permissionProject;
    if (!req.file) fail(400, 'Choose a photo.');
    const contentType = imageType(req.file.buffer);
    const bytes = await sharp(req.file.buffer, { limitInputPixels: 40000000 }).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
    const id = crypto.randomUUID();
    const storagePath = `partner-projects/${project.orgId}/${ref.id}/gallery/${id}.jpg`;
    const file = getBucket().file(storagePath);
    await file.save(bytes, { resumable: false, contentType: 'image/jpeg', metadata: { cacheControl: 'private, max-age=604800, immutable' } });
    const photoRef = ref.collection('siteGallery').doc(id);
    try {
      await photoRef.create({ storagePath, createdAt: new Date().toISOString(), createdByUid: req.context.uid });
    } catch (error) {
      const existing = await photoRef.get();
      if (!existing.exists) { await file.delete({ ignoreNotFound: true }).catch(() => logger.error('Gallery orphan cleanup failed')); throw error; }
    }
    res.status(201).json({ id, uploaded: true });
  }));
  const treeActionUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1, fields: 3, fieldSize: 2048 } });
  router.post('/projects/:id/tree-qr/prepare', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'plant_trees') fail(400, 'Tree tags require a tree project.');
    await ensureProjectCode(ref, project);
    res.json(await treeQr.prepare(db, ref, req.body?.buffer ?? 0));
  }));
  router.post('/projects/:id/tree-qr/extra', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'plant_trees') fail(400, 'Tree tags require a tree project.');
    res.json(await treeQr.generateExtra(db, ref, req.body?.count, req.body?.requestId));
  }));
  router.post('/projects/:id/tree-qr/find', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'plant_trees') fail(400, 'Tree tags require a tree project.');
    const result = await treeQr.resolve(ref, project, req.body?.treeCode, true);
    if (!result.plantingId) fail(404, 'No recorded tree has this ID.');
    res.json(result);
  }));
  router.post('/projects/:id/tree-qr/resolve', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'plant_trees') fail(400, 'Tree tags require a tree project.');
    res.json(await treeQr.resolve(ref, project, req.body?.treeCode));
  }));
  router.get('/projects/:id/tree-actions', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req);
    if (project.scope !== 'plant_trees') fail(400, 'Site actions belong to Plant Trees projects.');
    res.json(await treeProjectActions.list(ref));
  }));
  router.post('/projects/:id/tree-actions', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'plant_trees') fail(400, 'Site actions belong to Plant Trees projects.');
    res.status(201).json({ action: await treeProjectActions.create(ref, req.body?.name, req.context.uid) });
  }));
  router.patch('/projects/:id/tree-actions/:actionId', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    if (project.scope !== 'plant_trees') fail(400, 'Site actions belong to Plant Trees projects.');
    res.json({
      action: await treeProjectActions.update(
        ref,
        req.params.actionId,
        req.body || {},
        req.context.uid,
        Array.isArray(project.outcomes) ? project.outcomes : [],
      ),
    });
  }));
  router.post('/projects/:id/tree-actions/:actionId/evidence', async (req, res, next) => {
    try {
      const loaded = await loadProject(req, true);
      if (loaded.project.scope !== 'plant_trees') fail(400, 'Site evidence belongs to Plant Trees projects.');
      req.loadedTreeActionProject = loaded;
      next();
    } catch (error) { next(error); }
  }, treeActionUpload.single('file'), wrap(async (req, res) => {
    const { ref, project } = req.loadedTreeActionProject;
    res.status(201).json(await treeProjectActions.addEvidence(ref, project.orgId, req.params.actionId, req.context.uid, req.file, req.body || {}, project));
  }));
  router.post('/projects/:id/events', wrap(async (req, res) => {
    const { ref, project } = await loadProject(req, true);
    const startsAt = validDate(req.body.startsAt, 'Start time');
    const endsAt = validDate(req.body.endsAt, 'End time');
    if (Date.parse(endsAt) <= Date.parse(startsAt)) fail(400, 'End time must be after start time.');
    const event = { name: text(req.body.name, 'Event name', 100), locationName: text(req.body.locationName, 'Venue', 200),
      startsAt, endsAt, orgId: project.orgId, projectId: ref.id, createdByUid: req.context.uid, createdAt: new Date().toISOString() };
    const eventRef = await ref.collection('events').add(event);
    res.status(201).json({ event: { id: eventRef.id, ...event } });
  }));
  // Check access before accepting a potentially large upload into memory.
  router.post('/projects/:id/trees', async (req, res, next) => {
    try { req.loadedProject = await loadProject(req, true); next(); } catch (error) { next(error); }
  }, upload.single('photo'), wrap(async (req, res) => {
    const { ref, project } = req.loadedProject;
    if (project.scope !== 'plant_trees') fail(400, 'Tree records belong to Plant Trees projects.');
    if (!req.file) fail(400, 'A tree photo is required.');
    const contentType = imageType(req.file.buffer);
    let raw;
    try { raw = JSON.parse(req.body.metadata); } catch (_) { fail(400, 'Invalid tree details.'); }
    const data = treeMetadata(raw);
    assertProjectBoundary(project, data);
    if (data.eventId) {
      const event = await ref.collection('events').doc(data.eventId).get();
      if (!event.exists) fail(400, 'The selected event does not belong to this project.');
    }
    const treeRef = ref.collection('trees').doc(data.recordId);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(data)).update(req.file.buffer).digest('hex');
    const existing = await treeRef.get();
    if (existing.exists) {
      if (existing.data().createdByUid !== req.context.uid || existing.data().fingerprint !== fingerprint) fail(409, 'This record ID already has different details.');
      return res.json({ id: treeRef.id, saved: true });
    }
    // Each attempt gets a unique object; only the transaction winner remains after a concurrent retry.
    const storagePath = `partner-projects/${project.orgId}/${ref.id}/${data.recordId}/${crypto.randomUUID()}`;
    const treeCollection = ref.collection('trees');
    const priorTreeCount = Number.isInteger(project.treeSequence)
      ? project.treeSequence
      : typeof treeCollection.count === 'function'
        ? (await treeCollection.count().get()).data().count
        : (await treeCollection.limit(500).get()).size;
    const projectPrefix = /^(.+[-_]PRJ\d{5})/.exec(project.projectCode || '')?.[1] || ref.id;
    const file = getBucket().file(storagePath);
    // Object paths are immutable (random UUID), so allow the app's private
    // image cache to reuse bytes for one day while still requiring signed URLs.
    await file.save(req.file.buffer, { resumable: false, contentType, metadata: { cacheControl: 'private, max-age=604800, immutable' } });
    let committed = false;
    try {
      committed = await db.runTransaction(async tx => {
        const current = await tx.get(treeRef);
        if (current.exists) {
          if (current.data().createdByUid !== req.context.uid || current.data().fingerprint !== fingerprint) fail(409, 'This record ID already has different details.');
          return false;
        }
        const createdAt = new Date().toISOString();
        const projectSnapshot = await tx.get(ref);
        const treeSequence = (Number.isInteger(projectSnapshot.data()?.treeSequence) ? projectSnapshot.data().treeSequence : priorTreeCount) + 1;
        const treeCode = `${projectPrefix}_TRE${String(treeSequence).padStart(7, '0')}`;
        const point = { projectId: ref.id, treeId: treeRef.id, orgId: project.orgId, latitude: data.latitude, longitude: data.longitude, accuracyMeters: data.accuracyMeters };
        tx.create(treeRef, { ...data, treeCode, projectId: ref.id, orgId: project.orgId, departmentId: project.departmentId || null,
          storagePath, fingerprint, createdByUid: req.context.uid, createdAt, verificationStatus: 'submitted',
          gpsValidated: data.photoSource === 'camera' && data.locationSource !== 'map_corrected' && assertProjectBoundary(project, data) === 'inside' });
        tx.set(ref, { treeSequence, piaTreeCarbonImpactDirty: true }, { merge: true });
        tx.create(db.collection('partnerPlantingLocations').doc(`${ref.id}_${treeRef.id}`), { ...point, geohash: geohashForLocation([data.latitude, data.longitude]), createdAt });
        return true;
      });
    } catch (error) {
      // If the commit acknowledgement was lost, confirm before deleting its image.
      try { const check = await treeRef.get(); committed = check.exists && check.data().storagePath === storagePath; }
      catch (_) { logger.error('Tree upload needs orphan reconciliation', { storagePath }); throw error; }
      if (!committed) await file.delete({ ignoreNotFound: true }).catch(() => logger.error('Orphan photo', { storagePath }));
      throw error;
    }
    if (!committed) await file.delete({ ignoreNotFound: true }).catch(() => logger.error('Orphan photo', { storagePath }));
    res.status(committed ? 201 : 200).json({ id: treeRef.id, saved: true });
  }));
  // Planting records and repeat growth observations. New v2 requests require
  // an app-issued capture session; the original tree endpoint remains compatible.
  const plantingUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 2, fields: 1, fieldSize: 24 * 1024 } });
  const parsePlanting = req => { try { return JSON.parse(req.body.metadata); } catch (_) { fail(400, 'Invalid planting details.'); } };
  router.post('/projects/:id/plantings/captures', wrap(async (req,res) => res.status(201).json(await monitoring.beginCapture(req.context,req.params.id,req.body))));
  router.post('/projects/:id/plantings', plantingUpload.fields([{name:'photo',maxCount:1},{name:'contextPhoto',maxCount:1}]), wrap(async (req,res) => {
    const photos=req.files||{}; if(!photos.photo?.[0]) fail(400,'A close-up planting photo is required.');
    const { ref, project } = await loadProject(req, true);
    await ensureProjectCode(ref, project);
    const result=await monitoring.baseline(req.context,req.params.id,parsePlanting(req),photos.photo[0].buffer,photos.contextPhoto?.[0]?.buffer);
    res.status(result.created?201:200).json(result);
  }));
  router.get('/projects/:id/plantings/nearby', wrap(async (req,res) => res.json(await monitoring.nearby(req.context,req.params.id,req.query))));
  router.get('/projects/:id/plantings/remote-imagery', wrap(async (req,res) => res.json(await monitoring.remoteList(req.context,req.params.id))));
  router.post('/projects/:id/plantings/remote-imagery', plantingUpload.single('photo'), wrap(async (req,res) => {
    if(!req.file) fail(400,'An imagery preview is required.');
    const result=await monitoring.remote(req.context,req.params.id,parsePlanting(req),req.file.buffer);res.status(result.created?201:200).json(result);
  }));
  router.delete('/projects/:id/plantings/:plantingId', wrap(async (req, res) =>
    res.json(await monitoring.deleteTree(req.context, req.params.id, req.params.plantingId, req.body?.confirmation))));
  router.get('/projects/:id/plantings/:plantingId', wrap(async (req,res) => res.json(await monitoring.detail(req.context,req.params.id,req.params.plantingId))));
  router.post('/projects/:id/plantings/:plantingId/qr', wrap(async (req, res) =>
    res.json(await monitoring.attachQr(req.context, req.params.id, req.params.plantingId, req.body))));
  router.patch('/projects/:id/plantings/:plantingId/species', wrap(async (req,res) => res.json(await monitoring.confirmSpecies(req.context,req.params.id,req.params.plantingId,req.body))));
  router.post('/projects/:id/plantings/:plantingId/observations', plantingUpload.fields([{name:'photo',maxCount:1},{name:'contextPhoto',maxCount:1}]), wrap(async (req,res) => {
    const photos=req.files||{}; if(!photos.photo?.[0]) fail(400,'A growth photo is required.');
    const result=await monitoring.observe(req.context,req.params.id,req.params.plantingId,parsePlanting(req),photos.photo[0].buffer,photos.contextPhoto?.[0]?.buffer);
    res.status(result.created?201:200).json(result);
  }));
  router.post('/projects/:id/plantings/:plantingId/observations/:observationId/review', wrap(async (req,res) => res.json(await monitoring.review(req.context,req.params.id,req.params.plantingId,req.params.observationId,req.body))));
  router.patch('/projects/:id/plantings/:plantingId/schedule', wrap(async (req,res) => res.json(await monitoring.schedule(req.context,req.params.id,req.params.plantingId,req.body))));
  // Limit this error mapping to the new namespace; keep legacy route behaviour intact.
  router.use((error, _req, res, _next) => {
    const status = error instanceof multer.MulterError ? 400 : error.status || 500;
    if (status >= 500) logger.error(error);
    const isTreeEvidence = /\/tree-actions\/[^/]+\/evidence$/.test(_req.path);
    if (isTreeEvidence && status < 500) {
      logger.warn('Tree-site evidence upload rejected', {
        status,
        reason: error.message,
        actionId: _req.params.actionId,
        contentType: _req.file?.mimetype,
        fileSize: _req.file?.size,
      });
    }
    const message = error instanceof multer.MulterError
      ? error.code === 'LIMIT_FILE_SIZE'
        ? 'Choose an image or document smaller than 15 MB.'
        : 'Upload one image or PDF and select a verification stage.'
      : status >= 500 ? 'The service is unavailable. Please retry.' : error.message;
    res.status(status).json({ message });
  });
  return router;
}
module.exports = { createPartnerAppRouter };
