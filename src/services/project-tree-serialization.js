// Sign only existing evidence. Retake copies may have reference photos only.
async function serializeProjectTree(doc, { getBucket, treeCode, carbonImpact, expires = Date.now() + 15 * 60 * 1000 }) {
  const {
    storagePath, contextStoragePath, referenceStoragePath, referenceContextStoragePath,
    fingerprint, imageHashes, perceptualHash, contextPerceptualHash, captureSessionId, ...record
  } = doc.data();
  const result = { id: doc.id, ...record, treeCode: treeCode || record.treeCode || null, carbonImpact: carbonImpact || null };
  await Promise.all([
    ['photoUrl', storagePath], ['contextPhotoUrl', contextStoragePath],
    ['referencePhotoUrl', referenceStoragePath], ['referenceContextPhotoUrl', referenceContextStoragePath],
  ].filter(([, path]) => typeof path === 'string' && path.length).map(async ([field, path]) => {
    try {
      [result[field]] = await getBucket().file(path).getSignedUrl({ action: 'read', expires });
    } catch (error) {
      // A photo signing failure must not hide the tree list.
      result.photoTemporarilyUnavailable = true;
    }
  }));
  return result;
}
module.exports = { serializeProjectTree };
