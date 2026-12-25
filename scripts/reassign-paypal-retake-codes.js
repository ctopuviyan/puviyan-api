// Staging-only: give the populated projects 42–44 and leave 02–04 empty.
// Back up every modified tree and deleted reference observation before writes.
const admin=require('firebase-admin');
const key=require('../service-account-partner-stage.json');
if(key.project_id!=='puviyan-partner-stage')throw Error('Unexpected project');
admin.initializeApp({credential:admin.credential.cert(key)});
const db=admin.firestore(), projects=db.collection('partnerProjects');
const archive=db.collection('partnerProjectMigrationArchives').doc('paypal-code-reassignment-v1');
const pairs=[
  ['BLqPfZfMCtegkGlicIb2','pypl-retake-00042','PYPL-PRJ00002','PYPL-PRJ00042',126],
  ['sB0wayCyOY81XWs2xkDM','pypl-retake-00043','PYPL-PRJ00003','PYPL-PRJ00043',289],
  ['kHtPKWvvL1aQc6537Pzy','pypl-retake-00044','PYPL-PRJ00004','PYPL-PRJ00044',227]
];
async function pool(xs,fn,n=32){let i=0,out=new Array(xs.length);await Promise.all(Array.from({length:Math.min(n,xs.length)},async()=>{while(i<xs.length){let j=i++;out[j]=await fn(xs[j],j)}}));return out}
async function batches(ops){
  let chunks=[];for(let i=0;i<ops.length;i+=20)chunks.push(ops.slice(i,i+20));
  async function commit(chunk){
    for(let attempt=0;;attempt++){
      let b=db.batch();for(let op of chunk)op(b);
      try{await b.commit();return}catch(e){
        if(e.code===3 && /too big|too large|size/i.test(e.message)&&chunk.length>1){
          let m=Math.floor(chunk.length/2);await commit(chunk.slice(0,m));await commit(chunk.slice(m));return;
        }
        if(attempt>=5||![4,8,10,13,14].includes(e.code))throw e;
        await new Promise(r=>setTimeout(r,Math.min(15000,1000*2**attempt)));
      }
    }
  }
  await pool(chunks,commit,3);
}
async function main(){
  if((await archive.get()).exists)throw Error('Archive exists; inspect before retrying.');
  const plans=[];
  for(const [sourceId,emptyId,oldCode,newCode,count] of pairs){
    const source=projects.doc(sourceId),empty=projects.doc(emptyId);
    const [s,e,st,et,sb,eb]=await Promise.all([source.get(),empty.get(),source.collection('trees').get(),empty.collection('trees').get(),
      source.collection('treeQrBindings').count().get(),empty.collection('treeQrBindings').count().get()]);
    if(!s.exists||!e.exists||s.data().projectCode!==oldCode||e.data().projectCode!==newCode||
      e.data().retakeSourceProjectId!==sourceId||st.size!==count||et.size!==count||sb.data().count||eb.data().count)
      throw Error('Project state changed '+oldCode);
    if(st.docs.some(t=>!new RegExp('^'+oldCode+'_TRE\\d{7}$').test(t.data().treeCode||'')))throw Error('Invalid source code');
    if(et.docs.some(t=>t.data().retakeStatus!=='pending'||t.data().storagePath||t.data().observationCount!==0||
        t.data().retakeSource?.projectId!==sourceId))throw Error('Retake contains new evidence; stopping');
    const refs=await pool(et.docs,async t=>{
      const [r,o]=await Promise.all([t.ref.collection('referenceObservations').get(),t.ref.collection('observations').limit(1).get()]);
      if(!o.empty)throw Error('Retake has observations; stopping');
      return r.docs;
    });
    plans.push({source,empty,s,e,st:st.docs,et:et.docs,refs,oldCode,newCode});
    console.log(oldCode,'populated ->',newCode,'empty ->',oldCode,'trees',count);
  }
  if(!process.argv.includes('--apply')){console.log('Dry run.');return;}
  await archive.create({status:'archiving',createdAt:admin.firestore.FieldValue.serverTimestamp()});
  const backups=[];
  for(const p of plans){
    for(const [ref,snap,trees,refs] of [[p.source,p.s,p.st,null],[p.empty,p.e,p.et,p.refs]]){
      const root=archive.collection('projects').doc(ref.id);
      backups.push(b=>b.set(root,snap.data()));
      trees.forEach((t,i)=>{
        const tr=root.collection('trees').doc(t.id);
        backups.push(b=>b.set(tr,t.data()));
        if(refs)for(const r of refs[i])backups.push(b=>b.set(tr.collection('referenceObservations').doc(r.id),r.data()));
      });
    }
  }
  await batches(backups);await archive.update({status:'archived'});
  const changes=[];
  for(const p of plans){
    for(const t of p.st){
      const v=t.data(), code=p.newCode+v.treeCode.slice(p.oldCode.length);
      const patch={treeCode:code,legacyQrCodes:[...new Set([...(v.legacyQrCodes||[]),v.treeCode,v.qrAttachedCode,v.qrTreeCode].filter(Boolean))]};
      for(const k of ['qrAttachedCode','qrTreeCode'])if(typeof v[k]==='string'&&v[k].startsWith(p.oldCode+'_TRE'))
        patch[k]=p.newCode+v[k].slice(p.oldCode.length);
      changes.push(b=>b.update(t.ref,patch,{lastUpdateTime:t.updateTime}));
    }
    p.et.forEach((t,i)=>{
      for(const r of p.refs[i])changes.push(b=>b.delete(r.ref,{lastUpdateTime:r.updateTime}));
      changes.push(b=>b.delete(t.ref,{lastUpdateTime:t.updateTime}));
    });
  }
  await batches(changes);await archive.update({status:'trees_reassigned'});
  await db.runTransaction(async tx=>{
    const docs=await tx.getAll(...plans.flatMap(p=>[p.source,p.empty]));
    for(let i=0;i<plans.length;i++){
      const p=plans[i],s=docs[i*2],e=docs[i*2+1];
      if(s.data()?.projectCode!==p.oldCode||e.data()?.projectCode!==p.newCode)throw Error('Project changed');
      const clear=admin.firestore.FieldValue.delete();
      tx.update(p.source,{projectCode:p.newCode,piaTreeCarbonImpact:clear,piaTreeCarbonImpactDirty:true});
      tx.update(p.empty,{projectCode:p.oldCode,retakeSourceProjectCode:p.newCode,
        treeSequence:0,treeQrRanges:[],
        piaTreeCarbonImpact:clear,piaTreeCarbonImpactDirty:true});
    }
  });
  await archive.update({status:'complete',completedAt:admin.firestore.FieldValue.serverTimestamp()});
  console.log('Reassignment complete.');
}
main().then(()=>db.terminate()).catch(e=>{console.error(e.message);process.exitCode=1});
