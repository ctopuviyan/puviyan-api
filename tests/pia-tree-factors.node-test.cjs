const test = require('node:test');
const assert = require('node:assert/strict');
const { MODEL_NAME, FACTOR_LIBRARY_VERSION, FACTORS, FALLBACK, factorFor, createPiaTreeCarbonImpact } = require('../src/services/pia-tree-carbon-impact.service');

test('V1 factors and fallback use the supplied units', () => {
  assert.equal(MODEL_NAME, 'PIA Tree Carbon Model v1.0');
  assert.equal(FACTOR_LIBRARY_VERSION, 'PIA-TREE-CARBON-FACTORS-V1');
  assert.equal(FACTORS.length, 35);
  assert.equal(new Set(FACTORS.map(f => f.id)).size, FACTORS.length);
  assert.equal(factorFor('Neem').lifetimeTonnes, 0.35);
  assert.equal(factorFor('Azadirachta indica').annualKg, 17.5);
  assert.equal(factorFor('Malabar neem').id, 'MEL-DUBIA-V1');
  assert.equal(factorFor('unlisted species'), FALLBACK);
  assert.equal(FALLBACK.lifetimeTonnes, 0.3);
  for (const factor of [...FACTORS, FALLBACK]) {
    assert.ok(Number.isFinite(factor.lifetimeTonnes));
    assert.equal(factor.lifetimeTonnes * 1000 / 20, factor.annualKg);
  }
});

test('project calculations omit internal confidence from outputs and snapshots', async () => {
  const snapshots = [];
  const ref = {
    collection: () => ({ doc: () => ({ create: async data => snapshots.push(data) }) }),
    set: async () => {},
  };
  const db = { collection: () => ({ doc: () => ref }) };
  const service = createPiaTreeCarbonImpact({ db, now: () => new Date('2026-12-17T00:00:00Z') });
  const result = await service.calculateProject('p1', { scope: 'plant_trees' }, [
    { id: 't1', species: 'Neem', plantingDate: '2026-12-01' },
  ], true);
  assert.equal(result.summary.model, MODEL_NAME);
  assert.equal(result.summary.projectedLifetimeTco2e, 0.35);
  assert.doesNotMatch(JSON.stringify([result, snapshots]), /confidence/i);
});
