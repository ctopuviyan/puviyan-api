const admin = require('firebase-admin');
const crypto = require('node:crypto');
const { BUNDLED_FACTOR_LIBRARY: library, validateFactorLibrary, createPiaTreeCarbonImpact } = require('../src/services/pia-tree-carbon-impact.service');

async function main() {
  validateFactorLibrary(library);
  const key = require('../service-account-partner-stage.json');
  if (key.project_id !== 'puviyan-partner-stage') throw new Error('Unexpected Firebase project');
  if (!process.argv.includes('--apply')) {
    console.log(JSON.stringify({ project: key.project_id, version: library.version, species: library.factors.length, apply: false }));
    return;
  }
  admin.initializeApp({ credential: admin.credential.cert(key), projectId: key.project_id });
  const db = admin.firestore();
  const collection = db.collection('piaTreeCarbonFactorLibraries');
  const active = collection.doc('active');
  const release = collection.doc(library.version);
  const checksum = crypto.createHash('sha256').update(JSON.stringify(library)).digest('hex');
  await db.runTransaction(async tx => {
    const [old, existing] = await Promise.all([tx.get(active), tx.get(release)]);
    if (existing.exists && existing.data().checksum !== checksum) throw new Error('Version already published with different contents');
    const previous = old.exists ? old.data() : null;
    const previousRef = previous?.version && previous.version !== library.version ? collection.doc(previous.version) : null;
    const previousDoc = previousRef ? await tx.get(previousRef) : null;
    if (previousRef && !previousDoc.exists) tx.create(previousRef, previous);
    const entry = { ...library, checksum, publishedAt: admin.firestore.FieldValue.serverTimestamp() };
    if (!existing.exists) tx.create(release, entry);
    tx.set(active, entry);
  });
  console.log('Published', library.version, library.factors.length, 'species plus fallback');
  const service = createPiaTreeCarbonImpact({ db });
  const projects = await db.collection('partnerProjects').where('scope', '==', 'plant_trees').get();
  let failed = 0;
  for (const doc of projects.docs) {
    try {
      const p = doc.data();
      const result = await service.calculateProject(doc.id, p);
      console.log(JSON.stringify({ project: p.projectCode || doc.id, previousVersion: p.piaTreeCarbonImpact?.factorVersion || null, version: result.summary.factorVersion, lifetime: result.summary.projectedLifetimeTco2e }));
    } catch (error) { failed++; console.error('Refresh failed', doc.id, error.message); }
  }
  console.log('Projects:', projects.size, 'failed:', failed);
  if (failed) process.exitCode = 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
