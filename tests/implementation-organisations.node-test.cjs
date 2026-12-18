const test = require('node:test');
const assert = require('node:assert/strict');
const { isImplementationOrganisation, selectedPartner } = require('../src/services/water-body-project');

const org = { name: 'Implementation Co', status: 'active', accountType: 'sustainability_service_provider',
  serviceTypes: ['Implementation and support'] };

test('only active onboarded implementation providers are listed', () => {
  assert.equal(isImplementationOrganisation(org), true);
  assert.equal(isImplementationOrganisation({ ...org, status: 'inactive' }), false);
  assert.equal(isImplementationOrganisation({ ...org, serviceTypes: ['Audit and assurance'] }), false);
  assert.equal(isImplementationOrganisation({ ...org, accountType: 'sustainability_action_owner' }), false);
  assert.equal(isImplementationOrganisation({ ...org, accountType: 'sustainability_action_owner',
    accountTypes: ['sustainability_action_owner', 'sustainability_service_provider'] }), true);
});
test('selection revalidates the organisation and preserves its ID for access and notifications', async () => {
  const db = { collection: name => ({ doc: id => ({ get: async () => ({
    exists: name === 'organizations' && id === 'org1', data: () => org,
  }) }) }) };
  const selected = await selectedPartner(db, 'orgp_org1', 'implementation', false);
  assert.equal(selected.partnerOrgId, 'org1');
  assert.equal(selected.partnerId, 'orgp_org1');
  await assert.rejects(selectedPartner(db, 'orgp_missing', 'implementation', false));
  await assert.rejects(selectedPartner(db, 'orgp_org1', 'assurance', false));
});
