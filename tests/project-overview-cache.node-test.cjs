const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createPiaTreeCarbonImpact, BUNDLED_FACTOR_LIBRARY,
} = require('../src/services/pia-tree-carbon-impact.service');

test('a current overview uses the stored summary without reading trees', async () => {
  const db = { collection() { return { doc() { return {
    collection() { throw new Error('Unexpected tree scan'); },
  }; } }; } };
  const service = createPiaTreeCarbonImpact({
    db, now: () => new Date('2026-12-25T12:00:00Z'),
    factorLibraryLoader: async () => BUNDLED_FACTOR_LIBRARY,
  });
  const summary = {
    calculationId: 'current',
    calculationDate: '2026-12-25',
    calculationTimestamp: '2026-12-25T10:00:00Z',
    methodology: 'modelled_linear_allocation_v1_project_planting_start',
    factorVersion: BUNDLED_FACTOR_LIBRARY.version,
    carbonStartDate: '2026-10-10',
    species: [{ plantedCount: 500 }],
  };
  const result = await service.calculateProject('project', {
    scope: 'plant_trees', plantingStartDate: '2026-10-10',
    piaTreeCarbonImpact: summary, piaTreeCarbonImpactDirty: false,
  });
  assert.deepEqual(result.summary, summary);
  assert.deepEqual(result.plantings, {});
});
