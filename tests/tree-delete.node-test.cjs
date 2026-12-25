const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlantingMonitoring } = require('../src/services/planting-monitoring.service');

function fixture() {
  const data = new Map([
    ['partnerProjects/p', { orgId: 'org', scope: 'plant_trees' }],
    ['partnerProjects/p/trees/t', { species: 'Mango' }],
    ['partnerProjects/p/trees/t/observations/baseline', { reviewStatus: 'pending' }],
    ['partnerProjects/p/treeQrBindings/tag', { plantingId: 't', status: 'active' }],
    ['partnerPlantingLocations/p_t', { projectId: 'p', treeId: 't' }],
  ]);
  let next = 0;
  const doc = path => ({
    path, id: path.split('/').pop(),
    get: async () => snapshot(path),
    collection: name => collection(path + '/' + name),
  });
  const snapshot = path => ({
    exists: data.has(path), data: () => data.get(path), ref: doc(path),
  });
  const collection = path => ({
    doc: id => doc(path + '/' + (id || 'auto' + ++next)),
    where: (field, op, value) => ({ limit() { return this; }, get: async () => ({
      docs: [...data].filter(([key, valueData]) => key.startsWith(path + '/') &&
        !key.slice(path.length + 1).includes('/') && valueData[field] === value)
        .map(([key]) => snapshot(key)),
    }) }),
  });
  const ops = {
    get: async ref => ref.path ? snapshot(ref.path) : ref.get(),
    set: (ref, value, options) => data.set(ref.path, options?.merge ? { ...data.get(ref.path), ...value } : value),
    update: (ref, value) => data.set(ref.path, { ...data.get(ref.path), ...value }),
    create: (ref, value) => { assert.equal(data.has(ref.path), false); data.set(ref.path, value); },
    delete: ref => data.delete(ref.path),
  };
  const db = {
    collection,
    runTransaction: async fn => fn(ops),
    batch: () => ({ ...ops, commit: async () => {} }),
    recursiveDelete: async ref => {
      for (const key of [...data.keys()]) if (key === ref.path || key.startsWith(ref.path + '/')) data.delete(key);
    },
  };
  return { data, service: createPlantingMonitoring({ db }) };
}
const admin = { uid: 'admin', orgId: 'org', roles: ['org_admin'], canWrite: true };
test('only an authorized admin can confirm permanent deletion', async () => {
  const { service, data } = fixture();
  await assert.rejects(service.deleteTree({ ...admin, roles: ['org_member'] }, 'p', 't', 'PERMANENTLY_DELETE'), { status: 403 });
  await assert.rejects(service.deleteTree({ ...admin, orgId: 'other' }, 'p', 't', 'PERMANENTLY_DELETE'), { status: 403 });
  await assert.rejects(service.deleteTree(admin, 'p', 't', ''), { status: 400 });
  assert.ok(data.has('partnerProjects/p/trees/t'));
});
test('deletion removes the record and observations, retires the tag and records an audit', async () => {
  const { service, data } = fixture();
  await service.deleteTree(admin, 'p', 't', 'PERMANENTLY_DELETE');
  assert.equal(data.has('partnerProjects/p/trees/t'), false);
  assert.equal(data.has('partnerProjects/p/trees/t/observations/baseline'), false);
  assert.equal(data.has('partnerPlantingLocations/p_t'), false);
  assert.equal(data.get('partnerProjects/p/treeQrBindings/tag').status, 'retired');
  assert.equal(data.get('partnerPlantingDeletions/p_t').status, 'deleted');
  assert.equal(data.get('partnerProjects/p').piaTreeCarbonImpactDirty, true);
  assert.ok([...data.values()].some(value => value.action === 'planting.deleted'));
  await service.deleteTree(admin, 'p', 't', 'PERMANENTLY_DELETE');
  assert.equal([...data.values()].filter(value => value.action === 'planting.deleted').length, 1);
});
