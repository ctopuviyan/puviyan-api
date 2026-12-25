// Tree codes are public labels, never credentials. Reservations are scoped to a project.
const { fail } = require('./partner-project-policy');
const prefixFor = project => /^(.+[-_]PRJ\d{5})$/.exec(project.projectCode || '')?.[1];
const codeFor = (prefix, n) => `${prefix}_TRE${String(n).padStart(7, '0')}`;
function sequenceFor(project, code) {
  const prefix = prefixFor(project);
  if (!prefix || typeof code !== 'string' || !code.startsWith(prefix + '_TRE')) return null;
  const suffix = code.slice((prefix + '_TRE').length);
  if (!/^\d{7}$/.test(suffix) || Number(suffix) < 1) return null;
  return Number(suffix);
}
const activeTag = tree => tree.qrAttachedCode || tree.qrTreeCode || null;
const reserved = (project, n) => n != null && (project.treeQrRanges || []).some(r => n >= r.first && n <= r.last);
async function prepare(db, ref, buffer = 0) {
  if (!Number.isInteger(buffer) || buffer < 0 || buffer > 500)
    fail(400, 'Enter a buffer between 0 and 500.');
  return db.runTransaction(async tx => {
    const [projectDoc, trees, bindings] = await Promise.all([tx.get(ref), tx.get(ref.collection('trees')), tx.get(ref.collection('treeQrBindings'))]);
    const project = projectDoc.data(), prefix = prefixFor(project);
    if (!prefix) fail(409, 'Assign a project code before printing tags.');
    if (trees.size > 10000) fail(400, 'This print sheet supports up to 10,000 tree cards.');
    const records = trees.docs.map(d => d.data());
    const codes = records.filter(d => d.kind !== 'seed_spot').map(d => activeTag(d) || d.treeCode);
    const retired = new Set(bindings.docs.filter(d => d.data().status === 'retired').map(d => d.id));
    if (codes.some(c => sequenceFor(project, c) == null)) fail(409, 'Some trees do not have valid Tree IDs yet.');
    if (new Set(codes).size !== codes.length) fail(409, 'Duplicate Tree IDs must be reviewed before printing.');
    const ranges = [...(project.treeQrRanges || [])];
    let sequence = Math.max(project.treeSequence || 0, ...records.flatMap(d => [sequenceFor(project, d.treeCode) || 0, sequenceFor(project, activeTag(d)) || 0]), ...ranges.map(r => r.last));
    const all = new Set(codes);
    for (const range of ranges) for (let n = range.first; n <= range.last; n++) {
      const code = codeFor(prefix, n);
      if (!retired.has(code)) all.add(code);
    }
    const goal = (Number.isInteger(project.treeGoal) ? project.treeGoal : codes.length) + buffer;
    if (goal > 10000 || all.size > 10000) fail(400, 'This print sheet supports up to 10,000 tree cards.');
    const needed = Math.max(0, goal - all.size);
    if (sequence + needed > 9999999) fail(409, 'Tree ID range exhausted.');
    if (needed) {
      ranges.push({ first: sequence + 1, last: sequence + needed });
      for (let n = sequence + 1; n <= sequence + needed; n++) all.add(codeFor(prefix, n));
      sequence += needed;
    }
    if (needed || project.treeSequence !== sequence) {
      tx.update(ref, { treeSequence: sequence, treeQrRanges: ranges });
    }
    // Keep every linked tree in the sheet, then fill only the requested
    // project target plus buffer. Older surplus reservations remain valid.
    const linked = new Set(codes);
    const ordered = [...all].sort((a,b) => sequenceFor(project,a) - sequenceFor(project,b));
    const selected = new Set(linked);
    for (const code of ordered) {
      if (selected.size >= Math.max(goal, linked.size)) break;
      selected.add(code);
    }
    return { codes: ordered.filter(code => selected.has(code)) };
  });
}
// Additional tags receive new IDs. Reprinting a lost physical tag uses resolve
// and never allocates a second identity for the same tree.
async function generateExtra(db, ref, count, requestId) {
  if (!Number.isInteger(count) || count < 1 || count > 500)
    fail(400, 'Enter a quantity between 1 and 500.');
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId))
    fail(400, 'Invalid print request ID.');
  // Initialize the sequence from existing records before allocating.
  await prepare(db, ref);
  return db.runTransaction(async tx => {
    const requestRef = ref.collection('treeQrPrintRequests').doc(requestId);
    const [projectDoc, prior] = await Promise.all([tx.get(ref), tx.get(requestRef)]);
    const project = projectDoc.data(), prefix = prefixFor(project);
    if (!prefix) fail(409, 'Assign a project code before printing tags.');
    if (prior.exists) {
      const saved = prior.data();
      if (saved.count !== count) fail(409, 'This print request has a different quantity.');
      return { codes: Array.from({ length: count }, (_, i) => codeFor(prefix, saved.first + i)) };
    }
    const ranges = [...(project.treeQrRanges || [])];
    const allocated = ranges.reduce((sum, r) => sum + r.last - r.first + 1, 0);
    if (allocated + count > 10000) fail(400, 'This project supports up to 10,000 reserved tags.');
    const first = (project.treeSequence || 0) + 1, last = first + count - 1;
    if (last > 9999999) fail(409, 'Tree ID range exhausted.');
    ranges.push({ first, last });
    tx.update(ref, { treeSequence: last, treeQrRanges: ranges });
    tx.create(requestRef, { count, first, last, createdAt: new Date().toISOString() });
    return { codes: Array.from({ length: count }, (_, i) => codeFor(prefix, first + i)) };
  });
}
async function resolve(ref, project, code, byId = false) {
  const n = sequenceFor(project, code);
  if (n == null) {
    // A physical tag printed before a project-code migration remains usable.
    if (typeof code !== 'string' || !/^[A-Z0-9_-]{1,100}_TRE\d{7}$/.test(code))
      fail(400, 'This QR code does not belong to this project.');
    const legacy = await ref.collection('trees').where('legacyQrCodes', 'array-contains', code).limit(2).get();
    if (legacy.size > 1) fail(409, 'Duplicate legacy Tree ID. Contact an administrator.');
    if (legacy.size !== 1) fail(400, 'This QR code does not belong to this project.');
    const tree = legacy.docs[0];
    return { treeCode: tree.data().treeCode, plantingId: tree.id };
  }
  const [found, binding] = await Promise.all([
    ref.collection('trees').where('treeCode', '==', code).limit(2).get(),
    ref.collection('treeQrBindings').doc(code).get()
  ]);
  if (found.size > 1) fail(409, 'Duplicate Tree ID. Contact an administrator.');
  if (byId && found.size === 1) return { treeCode: code, plantingId: found.docs[0].id };
  if (binding.exists && binding.data().status === 'retired')
    fail(409, 'This QR tag was replaced. Use the active tag or search by Tree ID.');
  if (found.size === 1) {
    const tree = found.docs[0];
    if (activeTag(tree.data()) && activeTag(tree.data()) !== code)
      fail(409, 'This QR tag was replaced. Use the active tag or search by Tree ID.');
    return { treeCode: code, plantingId: tree.id };
  }
  if (binding.exists) {
    const tree = await ref.collection('trees').doc(binding.data().plantingId).get();
    if (!tree.exists || activeTag(tree.data()) !== code)
      fail(409, 'This QR tag is no longer active.');
    return { treeCode: code, plantingId: tree.id };
  }
  if (!reserved(project, n)) fail(404, 'This Tree ID is not registered or reserved.');
  return { treeCode: code, plantingId: null };
}
// Read before any writes in the caller's transaction. A binding prevents concurrent reuse.
async function checkClaim(tx, ref, project, code) {
  const n = sequenceFor(project, code);
  if (!reserved(project, n)) fail(400, 'Scan a reserved tag for this project.');
  const binding = ref.collection('treeQrBindings').doc(code);
  const [claim, existing] = await Promise.all([
    tx.get(binding), tx.get(ref.collection('trees').where('treeCode', '==', code).limit(1))
  ]);
  if (claim.exists || !existing.empty) fail(409, 'This tag is already linked to a tree. Scan it to open the growth check.');
  return binding;
}
module.exports = { prepare, generateExtra, resolve, checkClaim, sequenceFor, activeTag };
