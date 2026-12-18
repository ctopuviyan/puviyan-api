const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

function requestIp(trust, forwarded) {
  const app = express();
  if (trust !== undefined) app.set('trust proxy', trust);
  const req = Object.create(app.request);
  req.socket = { remoteAddress: '10.0.0.2' };
  req.headers = { 'x-forwarded-for': forwarded };
  return req.ip;
}

test('one trusted frontend ignores caller-supplied entries to the left', () => {
  assert.equal(requestIp(1, '198.51.100.90, 203.0.113.4'), '203.0.113.4');
  assert.equal(requestIp(1, '203.0.113.5'), '203.0.113.5');
});
test('direct local requests do not trust forwarded headers', () => {
  assert.equal(requestIp(undefined, '198.51.100.90'), '10.0.0.2');
});
