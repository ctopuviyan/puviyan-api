const test = require('node:test');
const assert = require('node:assert/strict');
const { MODEL_NAME, FACTOR_LIBRARY_VERSION, FACTORS, FALLBACK, BUNDLED_FACTOR_LIBRARY, validateFactorLibrary, factorFor, createPiaTreeCarbonImpact } = require('../src/services/pia-tree-carbon-impact.service');

test('V1 factors and fallback use the supplied units', () => {
  assert.equal(MODEL_NAME, 'PIA Tree Carbon Model v1.0');
  assert.equal(FACTOR_LIBRARY_VERSION, 'PIA-TREE-CARBON-FACTORS-V1-20261224');
  assert.equal(FACTORS.length, 45);
  assert.equal(new Set(FACTORS.map(f => f.id)).size, FACTORS.length);
  assert.equal(factorFor('Neem').lifetimeTonnes, 0.35);
  assert.equal(factorFor('Azadirachta indica').annualKg, 17.5);
  assert.equal(factorFor('Malabar neem').id, 'MEL-DUBIA-V1');
  assert.equal(factorFor('Java Plum').id, 'SYZ-CUMINI-V1');
  assert.equal(factorFor('Pongam').id, 'PON-PINNATA-V1');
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
  const service = createPiaTreeCarbonImpact({ db, factorLibraryLoader: async () => BUNDLED_FACTOR_LIBRARY, now: () => new Date('2026-12-17T00:00:00Z') });
  const result = await service.calculateProject('p1', { scope: 'plant_trees' }, [
    { id: 't1', species: 'Neem', plantingDate: '2026-12-01' },
  ], true);
  assert.equal(result.summary.model, MODEL_NAME);
  assert.equal(result.summary.projectedLifetimeTco2e, 0.35);
  assert.doesNotMatch(JSON.stringify([result, snapshots]), /confidence/i);
});

test('carbon uses each planting date rather than capture time, by calendar day', async () => {
  const ref = {
    collection: () => ({ doc: () => ({ create: async () => {} }) }),
    set: async () => {},
  };
  const service = createPiaTreeCarbonImpact({
    db: { collection: () => ({ doc: () => ref }) },
    factorLibraryLoader: async () => BUNDLED_FACTOR_LIBRARY,
    now: () => new Date('2026-12-21T18:00:00Z'),
  });
  const { summary, plantings } = await service.calculateProject('p', { scope: 'plant_trees' }, [
    { id: 'a', species: 'Neem', plantingDate: '2026-10-10', capturedAt: '2026-12-19T12:00:00Z' },
    { id: 'b', species: 'Neem', plantingDate: '2026-12-19', capturedAt: '2026-12-19T12:00:00Z' },
  ], true);
  assert.equal(plantings.a.elapsedDays, 72);
  assert.equal(plantings.b.elapsedDays, 2);
  assert.ok(Math.abs(summary.estimatedTco2e - 0.35 * 74 / 7305) < 0.000001);
});

test('project planting start controls carbon without overwriting tree dates', async () => {
  const ref = {
    collection: () => ({ doc: () => ({ create: async () => {} }) }),
    set: async () => {},
  };
  const service = createPiaTreeCarbonImpact({
    db: { collection: () => ({ doc: () => ref }) },
    factorLibraryLoader: async () => BUNDLED_FACTOR_LIBRARY,
    now: () => new Date('2026-12-21T18:00:00Z'),
  });
  const trees = [{ id: 'a', species: 'Neem', plantingDate: '2026-12-19' }];
  const { summary, plantings } = await service.calculateProject('p', {
    scope: 'plant_trees', plantingStartDate: '2026-10-10', pitStartDate: '2026-09-01',
  }, trees, true);
  assert.equal(plantings.a.elapsedDays, 72);
  assert.equal(plantings.a.plantingDate, '2026-12-19T00:00:00.000Z');
  assert.equal(plantings.a.carbonStartDate, '2026-10-10T00:00:00.000Z');
  assert.equal(summary.dateBasis, 'project_planting_start');
  assert.ok(Math.abs(summary.estimatedTco2e - .35 * 72 / 7305) < .000001);
});

test('published library validates and adds species-specific factors', () => {
  assert.equal(validateFactorLibrary(BUNDLED_FACTOR_LIBRARY), BUNDLED_FACTOR_LIBRARY);
  assert.equal(factorFor('Indian Almond').id, 'TER-CATAPPA-V1');
  assert.equal(factorFor('Pink Trumpet Tree').id, 'TAB-ROSEA-V1');
  assert.throws(() => validateFactorLibrary({ ...BUNDLED_FACTOR_LIBRARY, factors: [] }));
});
