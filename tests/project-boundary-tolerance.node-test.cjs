const test = require('node:test');
const assert = require('node:assert/strict');
const { boundaryStatus } = require('../src/services/project-boundary-tolerance');
test('circle allows twenty metres beyond the edge', () => {
  const project = { boundary: { center: {latitude:0,longitude:0}, radiusMeters:100 } };
  const point = metres => ({ latitude: metres / 6371008.8 * 180 / Math.PI, longitude:0 });
  assert.equal(boundaryStatus(project, point(119)), 'inside');
  assert.equal(boundaryStatus(project, point(121)), 'outside');
});
test('polygon tolerance applies to edge distance', () => {
  const project = { boundary: { center:{latitude:0,longitude:0}, radiusMeters:200,
    vertices:[{latitude:0,longitude:0},{latitude:0,longitude:.001},{latitude:.001,longitude:.001},{latitude:.001,longitude:0}] } };
  assert.equal(boundaryStatus(project,{latitude:-.0001,longitude:.0005}), 'inside');
  assert.equal(boundaryStatus(project,{latitude:-.0003,longitude:.0005}), 'outside');
  assert.equal(boundaryStatus({}, {latitude:0,longitude:0}), 'unavailable');
});
