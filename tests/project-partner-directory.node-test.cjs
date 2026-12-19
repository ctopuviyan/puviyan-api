const test = require('node:test');
const assert = require('node:assert/strict');
const { selectedPartner, isServiceProviderOrganisation } = require('../src/services/water-body-project');

function directory(org) {
  return { collection: () => ({ doc: () => ({ get: async () => ({ exists: !!org, data: () => org }) }) }) };
}
test('managed services use active onboarded provider accounts', async () => {
  const org = { name: 'Managed provider', status: 'active', accountTypes: ['sustainability_service_provider'] };
  assert.equal(isServiceProviderOrganisation(org), true);
  const selected = await selectedPartner(directory(org), 'orgp_provider', 'managed_service', true);
  assert.equal(selected.partnerOrgId, 'provider');
  assert.equal(selected.name, 'Managed provider');
  assert.equal(selected.access, 'write');
});
test('inactive and non-provider organizations cannot be assigned managed service', async () => {
  for (const org of [
    { status: 'deleted', accountType: 'sustainability_service_provider' },
    { status: 'active', accountType: 'sustainability_action_owner' },
  ]) {
    await assert.rejects(selectedPartner(directory(org), 'orgp_provider', 'managed_service', true), e => e.status === 400);
  }
});
test('supporting organizations retain read-only default', async () => {
  const org = { name: 'Support', status: 'active', accountType: 'sustainability_service_provider', serviceType: 'Implementation and support' };
  const selected = await selectedPartner(directory(org), 'orgp_support', 'supporting', true);
  assert.equal(selected.access, 'read_only');
  assert.equal(selected.partnerOrgId, 'support');
});
