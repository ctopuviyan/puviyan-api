const test = require('node:test');
const assert = require('node:assert/strict');
const { serializeProjectTree } = require('../src/services/project-tree-serialization');
test('retake trees without current photos remain visible and sign reference photos only', async () => {
  const calls = [];
  const getBucket = () => ({file(path) {
    assert.equal(typeof path, 'string'); calls.push(path);
    return {getSignedUrl: async () => ['signed:' + path]};
  }});
  const result = await serializeProjectTree({id:'tree1', data:()=>({
    treeCode:'PYPL-PRJ00044_TRE0000001', storagePath:null,
    referenceStoragePath:'original/photo', referenceContextStoragePath:'original/leaf',
    fingerprint:'private', captureSessionId:'private',
  })}, {getBucket});
  assert.deepEqual(calls.sort(), ['original/leaf','original/photo']);
  assert.equal(result.referencePhotoUrl, 'signed:original/photo');
  assert.equal(result.photoUrl, undefined);
  assert.equal(result.referenceStoragePath, undefined);
  assert.equal(result.fingerprint, undefined);
  assert.equal(result.id, 'tree1');
});
test('ordinary trees still return current photo URLs', async () => {
  const result = await serializeProjectTree({id:'t',data:()=>({storagePath:'current'})}, {
    getBucket:()=>({file:p=>({getSignedUrl:async()=>['signed:'+p]})})
  });
  assert.equal(result.photoUrl,'signed:current');
});
test('a temporary signing failure does not hide tree metadata', async () => {
  const result = await serializeProjectTree({id:'t',data:()=>({treeCode:'T1',storagePath:'p'})}, {
    getBucket:()=>({file:()=>({getSignedUrl:async()=>{throw Error('unavailable')}})})
  });
  assert.equal(result.treeCode,'T1');
  assert.equal(result.photoTemporarilyUnavailable,true);
  assert.equal(result.storagePath,undefined);
});
