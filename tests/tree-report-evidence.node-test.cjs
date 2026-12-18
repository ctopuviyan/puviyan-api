const test = require('node:test');
const assert = require('node:assert/strict');
const { createTreeProjectActions } = require('../src/services/tree-project-actions.service');

function fixture() {
  const writes = [];
  const collection = name => ({ doc: id => ({ name, id, collection }) });
  const ref = { id: 'project', collection };
  const db = { runTransaction: async fn => fn({
    create: (ref, data) => writes.push(data),
    set: (ref, data) => writes.push(data),
  }) };
  const bucket = { file: () => ({
    save: async () => {}, getSignedUrl: async () => ['https://example.test/photo'],
    delete: async () => {},
  }) };
  return { service: createTreeProjectActions({ db, getBucket: () => bucket }), ref, writes };
}
const project = { boundary: { center: { latitude: 13, longitude: 80 }, radiusMeters: 100 } };
const photo = { buffer: Buffer.from([0xff, 0xd8, 0xff, 0]), size: 4, originalname: 'photo.jpg' };

test('records each photo GPS accuracy and validates against the project boundary', async () => {
  const f = fixture();
  const result = await f.service.addEvidence(f.ref, 'org', 'pit-digging', 'uid', photo, {
    stage: 'baseline', caption: 'North row',
    metadata: JSON.stringify({ photoSource: 'camera', capturedAt: '2026-12-19T10:00:00Z',
      latitude: 13, longitude: 80, accuracyMeters: 4 }),
  }, project);
  assert.equal(result.evidence.gpsValidated, true);
  assert.equal(result.evidence.accuracyMeters, 4);
  assert.equal(result.evidence.caption, 'North row');
});

test('legacy and outside-boundary evidence never claims GPS validation', async () => {
  for (const metadata of [undefined, JSON.stringify({ photoSource: 'camera',
    latitude: 14, longitude: 80, accuracyMeters: 8 })]) {
    const f = fixture();
    const result = await f.service.addEvidence(f.ref, 'org', 'pit-digging', 'uid', photo,
      { stage: 'baseline', metadata }, project);
    assert.equal(result.evidence.gpsValidated, false);
  }
});
