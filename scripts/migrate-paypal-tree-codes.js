// Staging-only migration. Dry run by default. Archives complete project trees and
// related records before changing public codes; document IDs remain stable.
const admin = require('firebase-admin');
const key = require('../service-account-partner-stage.json');
if (key.project_id !== 'puviyan-partner-stage') throw Error('Unexpected Firebase project');
admin.initializeApp({ credential: admin.credential.cert(key) });
const db = admin.firestore();
const sources = [
  ['BLqPfZfMCtegkGlicIb2','PAY-PRJ00002','PYPL-PRJ00002',126],
  ['sB0wayCyOY81XWs2xkDM','PAY-PRJ00003','PYPL-PRJ00003',289],
  ['kHtPKWvvL1aQc6537Pzy','PAY-PRJ00004','PYPL-PRJ00004',227],
];
const apply = process.argv.includes('--apply');
const run = db.collection('partnerProjectMigrationArchives').doc('paypal-pypl-v1');
function replace(value, oldCode, newCode, sourceId, copyId) {
  if (typeof value === 'string') {
    if (value === oldCode || (value.startsWith(oldCode + '_TRE') && /^\d{7}$/.test(value.slice(oldCode.length + 4))))
      return newCode + value.slice(oldCode.length);
    if (copyId && value === sourceId) return copyId;
    return value;
  }
  if (Array.isArray(value)) return value.map(v => replace(v, oldCode, newCode, sourceId, copyId));
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, replace(v,oldCode,newCode,sourceId,copyId)]));
  return value;
}
async function pool(items, fn, limit = 16) {
  let next = 0; const result = new Array(items.length);
  await Promise.all(Array.from({length: Math.min(limit,items.length)}, async () => {
    while (next < items.length) { const i = next++; result[i] = await fn(items[i],i); }
  })); return result;
}
async function collect(root) {
  const rows = [];
  for (const col of await root.listCollections()) {
    const docs = await col.get();
    for (const doc of docs.docs) rows.push({snap:doc,path:[col.id,doc.id]});
  }
  const trees = rows.filter(r => r.path[0] === 'trees');
  await pool(trees, async row => {
    const docs = await row.snap.ref.collection('observations').get();
    for (const doc of docs.docs) rows.push({snap:doc,path:[...row.path,'observations',doc.id]});
  }, 40);
  const actions = rows.filter(r => r.path[0] === 'treeSiteActions' && r.path.length === 2);
  await pool(actions, async row => {
    const docs = await row.snap.ref.collection('evidence').get();
    for (const doc of docs.docs) rows.push({snap:doc,path:[...row.path,'evidence',doc.id]});
  }, 8);
  return rows;
}
async function commitArchive(entries) {
  const chunks = [];
  for (let i=0;i<entries.length;i+=25) chunks.push(entries.slice(i,i+25));
  let completed = 0;
  async function commit(chunk) {
    for (let attempt=0;;attempt++) {
      const batch=db.batch();
      for (const [ref,data] of chunk) batch.set(ref,data);
      try { await batch.commit(); return; }
      catch (e) {
        if (e.code === 3 && /too big|too large|size/i.test(e.message) && chunk.length > 1) {
          const mid=Math.floor(chunk.length/2);
          await commit(chunk.slice(0,mid)); await commit(chunk.slice(mid)); return;
        }
        if (attempt >= 5 || ![4,8,10,13,14].includes(e.code)) throw e;
        await new Promise(resolve=>setTimeout(resolve, Math.min(15000,1000*2**attempt)));
      }
    }
  }
  await pool(chunks, async chunk => {
    await commit(chunk);
    if (++completed % 100 === 0) console.log('Archive batches',completed,'/',chunks.length);
  }, 4);
}
async function main() {
  const prior = await run.get();
  const resume = process.argv.includes('--resume-archive');
  if (prior.exists && !(resume && prior.data().status === 'archiving'))
    throw Error('Migration archive exists; inspect it before retrying.');
  if (resume && !prior.exists) throw Error('No interrupted archive to resume.');
  const plans = [];
  const relatedNames = ['partnerCaptureSessions','partnerPlantingAudit','partnerPlantingCells','partnerPlantingImages','partnerPlantingLocations','partnerProjectNotifications'];
  for (const [id,oldCode,newCode,count] of sources) {
    const ref = db.collection('partnerProjects').doc(id), snap = await ref.get();
    if (!snap.exists || snap.data().projectCode !== oldCode || snap.data().orgId !== 'paypal-chennai-1b2123') throw Error('Source identity mismatch '+oldCode);
    const collision = await db.collection('partnerProjects').where('projectCode','==',newCode).limit(1).get();
    if (!collision.empty) throw Error('Target already exists '+newCode);
    const rows = await collect(ref);
    const expectedRows = {'PAY-PRJ00002':449,'PAY-PRJ00003':905,'PAY-PRJ00004':734}[oldCode];
    if (rows.length !== expectedRows) throw Error('Unexpected nested record count '+oldCode+' '+rows.length);
    const trees = rows.filter(r => r.path.length === 2 && r.path[0] === 'trees');
    if (trees.length !== count || trees.some(r => !new RegExp('^'+oldCode+'_TRE\\d{7}$').test(r.snap.data().treeCode || '')))
      throw Error('Unexpected tree count or code '+oldCode);
    if (new Set(trees.map(r=>r.snap.data().treeCode)).size !== count) throw Error('Duplicate tree codes '+oldCode);
    if (rows.some(r => r.path[0] === 'treeQrBindings')) throw Error('Existing QR bindings require separate review '+oldCode);
    const related = [];
    await pool(relatedNames, async name => {
      const docs = await db.collection(name).where('projectId','==',id).get();
      for (const doc of docs.docs) related.push({name,snap:doc});
    }, 4);
    console.log(oldCode,'->',newCode,'trees',trees.length,'nested records',rows.length,'related',related.length);
    plans.push({id,oldCode,newCode,ref,snap,rows,related});
  }
  if (!apply) { console.log('Dry run only. Use --apply to write staging.'); return; }
  // Create the archive marker first so interrupted runs cannot be repeated blindly.
  if (!resume) await run.create({status:'archiving',createdAt:admin.firestore.FieldValue.serverTimestamp(),sources:sources.map(([id,oldCode,newCode])=>({id,oldCode,newCode}))});
  const writes = [];
  const add = (ref,data) => writes.push([ref,data]);
  for (const p of plans) {
    const {id,oldCode,newCode,snap,rows,related} = p;
    const original = run.collection('originals').doc(oldCode);
    const copy = run.collection('copies').doc(newCode);
    const convert = (data, isCopy) => replace(data,oldCode,newCode,id,isCopy ? newCode : null);
    add(original,snap.data()); add(copy,convert(snap.data(),true));
    for (const {snap:doc,path} of rows) {
      add(db.doc(original.path+'/'+path.join('/')),doc.data());
      add(db.doc(copy.path+'/'+path.join('/')),convert(doc.data(),true));
    }
    for (const {name,snap:doc} of related) {
      add(original.collection('related_'+name).doc(doc.id),doc.data());
      add(copy.collection('related_'+name).doc(doc.id),convert(doc.data(),true));
    }
  }
  await commitArchive(writes);
  console.log('All archive writes acknowledged.');
  await run.update({status:'archives_complete'});
  // Preconditions protect records edited since the snapshot was read.
  // Update trees and child documents before the project header.
  for (const p of plans) {
    const changed = p.rows.map(({snap}) => {
      const data = snap.data();
      const updated = replace(data,p.oldCode,p.newCode,p.id,null);
      const changes = Object.fromEntries(Object.entries(updated).filter(([k,v])=>JSON.stringify(v)!==JSON.stringify(data[k])));
      if (data.treeCode && data.treeCode.startsWith(p.oldCode+'_TRE')) {
        changes.legacyQrCodes = [...new Set([...(data.legacyQrCodes || []),data.treeCode,
          data.qrAttachedCode || data.qrTreeCode].filter(Boolean))];
      }
      return {snap,changes};
    }).filter(x=>Object.keys(x.changes).length);
    for (let i=0;i<changed.length;i+=150) {
      const batch=db.batch();
      for (const {snap,changes} of changed.slice(i,i+150)) batch.update(snap.ref,changes,{lastUpdateTime:snap.updateTime});
      await batch.commit();
    }
    await p.ref.update({projectCode:p.newCode},{lastUpdateTime:p.snap.updateTime});
    console.log('Updated',p.newCode,'child documents',changed.length);
  }
  await run.update({status:'complete',completedAt:admin.firestore.FieldValue.serverTimestamp()});
}
main().then(()=>db.terminate()).catch(e=>{console.error(e.message);process.exitCode=1;});
