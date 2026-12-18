const { fail } = require('./partner-project-policy');

const DEFAULT = Object.freeze({ basePer100: 3000, marginPercent: 0, fieldVisit: null, consulting: null, revision: 0 });
function amount(value, label, nullable = false) {
  if (nullable && (value === null || value === '')) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e12)
    fail(400, 'Invalid ' + label + '.');
  return value;
}
function createTreePricing(db) {
  const ref = db.collection('partnerPricing').doc('treePlanting');
  async function config() {
    const doc = await ref.get();
    return { ...DEFAULT, ...(doc.exists ? doc.data() : {}) };
  }
  async function quote(treeGoal) {
    if (!Number.isSafeInteger(treeGoal) || treeGoal < 1 || treeGoal > 10000000)
      fail(400, 'Enter a tree goal between 1 and 10,000,000.');
    const c = await config(), bands = Math.ceil(treeGoal / 100);
    const base = Math.round(bands * c.basePer100 * 100) / 100;
    const margin = Math.round(base * c.marginPercent) / 100;
    return { treeGoal, bands, base, margin, amount: Math.round((base + margin) * 100) / 100,
      currency: 'INR', revision: c.revision, fieldVisit: c.fieldVisit, consulting: c.consulting,
      assurance: 'As quoted', gstExtra: true };
  }
  async function update(body, uid) {
    const basePer100 = amount(body.basePer100, 'base price');
    const marginPercent = amount(body.marginPercent, 'margin');
    if (marginPercent > 1000) fail(400, 'Margin must be at most 1000%.');
    const fieldVisit = amount(body.fieldVisit, 'field visit fee', true);
    const consulting = amount(body.consulting, 'consulting fee', true);
    return db.runTransaction(async tx => {
      const doc = await tx.get(ref), current = doc.exists ? doc.data() : DEFAULT;
      if (body.revision !== current.revision) fail(409, 'Pricing changed. Reload before saving.');
      const next = { basePer100, marginPercent, fieldVisit, consulting, revision: current.revision + 1,
        updatedAt: new Date().toISOString(), updatedBy: uid };
      tx.set(ref, next);
      return next;
    });
  }
  return { config, quote, update };
}
module.exports = { createTreePricing };
