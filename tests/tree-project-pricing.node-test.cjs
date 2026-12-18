const test = require('node:test');
const assert = require('node:assert/strict');
const { store } = require('./helpers/partner-fixture.cjs');
const { createTreePricing } = require('../src/services/tree-project-pricing.service');

test('tree pricing rounds up each started block of 100', async () => {
  const { db } = store();
  const pricing = createTreePricing(db);
  for (const [trees, amount] of [[1, 3000], [100, 3000], [101, 6000], [200, 6000], [201, 9000], [500, 15000]]) {
    assert.equal((await pricing.quote(trees)).amount, amount);
  }
  await assert.rejects(pricing.quote(0));
  await assert.rejects(pricing.quote(1.5));
});

test('pricing updates apply margin and reject stale or invalid changes', async () => {
  const { db } = store();
  const pricing = createTreePricing(db);
  const updated = await pricing.update({ basePer100: 3000, marginPercent: 20, fieldVisit: 500, consulting: null, revision: 0 }, 'root');
  assert.equal(updated.revision, 1);
  const quote = await pricing.quote(101);
  assert.equal(quote.amount, 7200);
  assert.equal(quote.fieldVisit, 500);
  assert.equal(quote.consulting, null);
  await assert.rejects(pricing.update({ ...updated, revision: 0 }, 'root'));
  await assert.rejects(pricing.update({ ...updated, marginPercent: -1 }, 'root'));
});
