const test = require('node:test');
const assert = require('node:assert/strict');
const qr = require('../src/services/tree-qr-labels.service');

function fixture() {
  const project = { projectCode: 'PAY-PRJ00002', treeGoal: 4 };
  const trees = [{ id: 'a', treeCode: 'PAY-PRJ00002_TRE0000001' },
    { id: 'seed', kind: 'seed_spot', treeCode: 'PAY-PRJ00002_TRE0000003' }];
  const claims = new Set();
  const bindings = new Map();
  const requests = new Map();
  const query = code => ({
    code, limit() { return this; },
    async get() {
      const docs = trees.filter(t => t.treeCode === code).map(t => ({ id: t.id, data: () => t }));
      return { docs, size: docs.length, empty: !docs.length };
    },
  });
  const collection = name => ({
    name, where(field, op, code) { return query(code); },
    doc(id) { return { id, name, async get() {
      const value = name === 'trees' ? trees.find(t => t.id === id) : bindings.get(id);
      return { id, exists: !!value, data: () => value };
    } }; },
  });
  const ref = { collection };
  const tx = {
    async get(target) {
      if (target === ref) return { data: () => project };
      if (target.code) return target.get();
      if (target.name === 'treeQrPrintRequests') return { exists: requests.has(target.id), data: () => requests.get(target.id) };
      if (target.name === 'treeQrBindings' && !target.id) return { docs: [...bindings].map(([id, value]) => ({ id, data: () => value })) };
      if (target.name === 'trees') return { size: trees.length, docs: trees.map(t => ({ data: () => t })) };
      return { exists: claims.has(target.id) || bindings.has(target.id) };
    },
    update(_, changes) { Object.assign(project, changes); },
    create(target, data) { requests.set(target.id, data); },
  };
  const db = { async runTransaction(fn) { return fn(tx); } };
  return { project, trees, claims, bindings, ref, tx, db };
}

test('reserve stable IDs after existing sequence and resolve scoped tags', async () => {
  const f = fixture();
  const first = await qr.prepare(f.db, f.ref);
  assert.deepEqual(first.codes, [1,4,5,6].map(n => 'PAY-PRJ00002_TRE' + String(n).padStart(7,'0')));
  assert.deepEqual(await qr.prepare(f.db, f.ref), first);
  assert.equal(f.project.treeSequence, 6);
  assert.equal((await qr.resolve(f.ref, f.project, first.codes[0])).plantingId, 'a');
  assert.equal((await qr.resolve(f.ref, f.project, first.codes[1])).plantingId, null);
  await assert.rejects(qr.resolve(f.ref, f.project, 'PUV-PRJ00002_TRE0000004'));
  await qr.checkClaim(f.tx, f.ref, f.project, first.codes[1]);
  f.claims.add(first.codes[1]);
  await assert.rejects(qr.checkClaim(f.tx, f.ref, f.project, first.codes[1]));
  await assert.rejects(qr.checkClaim(f.tx, f.ref, f.project, first.codes[0]));
});

test('extra cards get new IDs and retries reuse the same allocation', async () => {
  const f = fixture();
  const original = await qr.prepare(f.db, f.ref);
  const extra = await qr.generateExtra(f.db, f.ref, 2, 'request1234567890');
  assert.equal(extra.codes.length, 2);
  assert.ok(extra.codes.every(c => !original.codes.includes(c)));
  assert.deepEqual(await qr.generateExtra(f.db, f.ref, 2, 'request1234567890'), extra);
  await assert.rejects(qr.generateExtra(f.db, f.ref, 3, 'request1234567890'));
  await assert.rejects(qr.generateExtra(f.db, f.ref, 501, 'request1234567890'));
  assert.equal((await qr.resolve(f.ref, f.project, extra.codes[0])).plantingId, null);
});

test('active replacement tags resolve, retired tags cannot be scanned or reprinted', async () => {
  const f = fixture();
  await qr.prepare(f.db, f.ref);
  const old = f.trees[0].treeCode, replacement = 'PAY-PRJ00002_TRE0000004';
  f.trees[0].qrAttachedCode = replacement;
  f.bindings.set(old, { plantingId: 'a', status: 'retired' });
  f.bindings.set(replacement, { plantingId: 'a', status: 'active' });
  await assert.rejects(qr.resolve(f.ref, f.project, old));
  assert.equal((await qr.resolve(f.ref, f.project, old, true)).plantingId, 'a');
  assert.equal((await qr.resolve(f.ref, f.project, replacement)).plantingId, 'a');
  await assert.rejects(qr.checkClaim(f.tx, f.ref, f.project, replacement));
  const cards = await qr.prepare(f.db, f.ref);
  assert.ok(cards.codes.includes(replacement));
  assert.ok(!cards.codes.includes(old));
});

test('attachment is project-scoped, exclusive, audited and replaces the previous tag', async () => {
  const { store } = require('./helpers/partner-fixture.cjs');
  const { createPlantingMonitoring } = require('../src/services/planting-monitoring.service');
  const { db, c } = store();
  const projectPath = 'partnerProjects/project';
  const code = n => 'PAY-PRJ00002_TRE' + String(n).padStart(7, '0');
  db.data.set(projectPath, { orgId: 'orgA', scope: 'plant_trees', projectCode: 'PAY-PRJ00002', treeQrRanges: [{ first: 2, last: 4 }] });
  db.data.set(projectPath + '/trees/tree1', { treeCode: code(1), kind: 'sapling' });
  db.data.set(projectPath + '/trees/tree2', { treeCode: code(4), kind: 'sapling' });
  const service = createPlantingMonitoring({ db, getBucket: () => null });
  await assert.rejects(service.attachQr(c('reader'), 'project', 'tree1', { treeCode: code(2) }));
  await service.attachQr(c('admin'), 'project', 'tree1', { treeCode: code(2) });
  await assert.rejects(service.attachQr(c('admin'), 'project', 'tree2', { treeCode: code(2) }));
  await assert.rejects(service.attachQr(c('admin'), 'project', 'tree1', { treeCode: code(3) }));
  await service.attachQr(c('admin'), 'project', 'tree1', { treeCode: code(3), replace: true });
  assert.equal(db.data.get(projectPath + '/trees/tree1').treeCode, code(1));
  assert.equal(db.data.get(projectPath + '/trees/tree1').qrAttachedCode, code(3));
  assert.equal(db.data.get(projectPath + '/treeQrBindings/' + code(2)).status, 'retired');
  assert.equal([...db.data.keys()].filter(k => k.startsWith('partnerPlantingAudit/')).length, 2);
});

test('previously scanned baseline tags count as active and require replacement confirmation', async () => {
  const { store } = require('./helpers/partner-fixture.cjs');
  const { createPlantingMonitoring } = require('../src/services/planting-monitoring.service');
  const { db, c } = store();
  const code = n => 'PAY-PRJ00002_TRE' + String(n).padStart(7, '0');
  const path = 'partnerProjects/project';
  db.data.set(path, { orgId: 'orgA', scope: 'plant_trees', projectCode: 'PAY-PRJ00002', treeQrRanges: [{ first: 1, last: 3 }] });
  db.data.set(path + '/trees/tree1', { treeCode: code(1), qrTreeCode: code(1), kind: 'sapling' });
  const service = createPlantingMonitoring({ db, getBucket: () => null });
  await assert.rejects(service.attachQr(c('admin'), 'project', 'tree1', { treeCode: code(2) }));
  await service.attachQr(c('admin'), 'project', 'tree1', { treeCode: code(2), replace: true });
  assert.equal(db.data.get(path + '/trees/tree1').qrAttachedCode, code(2));
  assert.equal(db.data.get(path + '/treeQrBindings/' + code(1)).status, 'retired');
});

test('a pre-migration printed tag resolves to the new tree ID only in its project', async () => {
  const current = 'PYPL-PRJ00002_TRE0000001';
  const legacy = 'PAY-PRJ00002_TRE0000001';
  const tree = { treeCode: current, legacyQrCodes: [legacy] };
  const ref = { collection: () => ({
    where(field, op, value) {
      assert.equal(field, 'legacyQrCodes');
      assert.equal(op, 'array-contains');
      return { limit: () => ({ get: async () => ({
        size: tree.legacyQrCodes.includes(value) ? 1 : 0,
        docs: [{ id: 'tree-doc', data: () => tree }],
      }) }) };
    },
  }) };
  const project = { projectCode: 'PYPL-PRJ00002' };
  assert.deepEqual(await qr.resolve(ref, project, legacy), {treeCode: current, plantingId: 'tree-doc'});
  await assert.rejects(qr.resolve(ref, project, 'PAY-PRJ00003_TRE0000001'));
  tree.legacyQrCodes = [];
  await assert.rejects(qr.resolve(ref, project, legacy));
});

test('buffer reserves a stable target total without duplicating on retry', async () => {
  const f = fixture();
  const result = await qr.prepare(f.db, f.ref, 2);
  assert.equal(result.codes.length, 6);
  assert.deepEqual(await qr.prepare(f.db, f.ref, 2), result);
  await assert.rejects(qr.prepare(f.db, f.ref, -1));
  await assert.rejects(qr.prepare(f.db, f.ref, 501));
});

test('prepare limits output to goal plus buffer without deleting older reservations', async () => {
  const f = fixture();
  await qr.prepare(f.db, f.ref, 5);
  const previous = f.project.treeSequence;
  const result = await qr.prepare(f.db, f.ref, 2);
  assert.equal(result.codes.length, 6);
  assert.equal(f.project.treeSequence, previous);
  assert.ok(result.codes.includes('PAY-PRJ00002_TRE0000001'));
});
