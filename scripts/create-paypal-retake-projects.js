// Create independent staging retake projects. Source photos remain references.
const admin = require('firebase-admin');
const key = require('../service-account-partner-stage.json');
if (key.project_id !== 'puviyan-partner-stage') throw Error('Unexpected project');
admin.initializeApp({credential:admin.credential.cert(key)});
const db=admin.firestore(), projects=db.collection('partnerProjects');
const sources=[
  ['BLqPfZfMCtegkGlicIb2','PYPL-PRJ00002','PYPL-PRJ00042',126],
  ['sB0wayCyOY81XWs2xkDM','PYPL-PRJ00003','PYPL-PRJ00043',289],
  ['kHtPKWvvL1aQc6537Pzy','PYPL-PRJ00004','PYPL-PRJ00044',227],
];
const owner='paypal-chennai-1b2123', now=new Date().toISOString();
const destId=code=>'pypl-retake-'+code.slice(-5);
async function pool(items, fn, limit=24) {
  let i=0; const result=new Array(items.length);
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
    while(i<items.length){let n=i++;result[n]=await fn(items[n],n)}
  }));return result;
}
async function commit(entries) {
  let chunks=[];for(let i=0;i<entries.length;i+=20) chunks.push(entries.slice(i,i+20));
  async function write(chunk) {
    for(let attempt=0;;attempt++){
      const batch=db.batch();for(const [ref,data] of chunk) batch.set(ref,data);
      try {await batch.commit();return;}
      catch(e) {
        if(e.code===3 && /too big|too large|size/i.test(e.message) && chunk.length>1){
          let n=Math.floor(chunk.length/2);await write(chunk.slice(0,n));await write(chunk.slice(n));return;
        }
        if(attempt>=5 || ![4,8,10,13,14].includes(e.code)) throw e;
        await new Promise(r=>setTimeout(r,Math.min(15000,1000*2**attempt)));
      }
    }
  }
  let done=0;await pool(chunks,async c=>{await write(c);if(++done%50===0)console.log('batches',done,'/',chunks.length)},3);
}
async function main(){
  const plans=[];
  for(const [id,oldCode,newCode,count] of sources){
    const src=projects.doc(id), p=await src.get();
    if(!p.exists || p.data().projectCode!==oldCode || p.data().orgId!==owner)throw Error('Source mismatch '+oldCode);
    const collision=await projects.where('projectCode','==',newCode).limit(1).get();
    const target=projects.doc(destId(newCode)), prior=await target.get();
    if(!collision.empty && (!prior.exists || collision.docs[0].id!==target.id))throw Error('Code occupied '+newCode);
    if(prior.exists && (prior.data().retakeSourceProjectId!==id || prior.data().status!=='copying'))
      throw Error('Destination already exists '+newCode);
    const trees=await src.collection('trees').get();
    if(trees.size!==count)throw Error('Unexpected tree count '+oldCode);
    for(const t of trees.docs)if(!new RegExp('^'+oldCode+'_TRE\\d{7}$').test(t.data().treeCode||''))throw Error('Invalid tree code');
    plans.push({id,oldCode,newCode,src,p,target,trees:trees.docs,prior});
    console.log(oldCode,'->',newCode,'trees',trees.size);
  }
  if(!process.argv.includes('--apply')){console.log('Dry run.');return;}
  // Reserve numbers using the same organisation counter as the live allocator.
  await db.runTransaction(async tx=>{
    const orgSeq=db.collection('partnerIdentifierSequences').doc(owner);
    const prefix=db.collection('partnerIdentifierSequences').doc('prefix_PYPL');
    const [o,pr,...targets]=await tx.getAll(orgSeq,prefix,...plans.map(p=>p.target));
    const floor=Math.max(o.data()?.nextProjectNumber||0,pr.data()?.nextProjectNumber||0);
    if(floor>44 || (floor>41 && targets.some(t=>!t.exists)))throw Error('Sequence changed; choose fresh codes.');
    for(let i=0;i<plans.length;i++){
      const plan=plans[i];if(targets[i].exists)continue;
      const data={...plan.p.data(),name:plan.p.data().name+' (Retake)',projectCode:plan.newCode,
        status:'copying',createdAt:now,updatedAt:now,createdByUid:null,createdByName:'Staging retake copy',
        retakeSourceProjectId:plan.id,retakeSourceProjectCode:plan.oldCode,
        treeSequence:0,treeQrRanges:[],piaTreeCarbonImpactDirty:true};
      delete data.piaTreeCarbonImpact;delete data.reportPlantingAuditCorrection;
      tx.create(plan.target,data);
    }
    tx.set(orgSeq,{orgCode:'PAY',nextProjectNumber:44,updatedAt:now},{merge:true});
    tx.set(prefix,{orgCode:'PYPL',nextProjectNumber:44,updatedAt:now},{merge:true});
  });
  const entries=[];
  for(const plan of plans){
    const {id,oldCode,newCode,src,target,trees}=plan;
    for(const col of ['partners','outcomes','treeSiteActions']){
      const docs=await src.collection(col).get();
      for(const doc of docs.docs){
        const data={...doc.data()};if('projectId' in data)data.projectId=target.id;
        const ref=target.collection(col).doc(doc.id);entries.push([ref,data]);
        if(col==='treeSiteActions'){
          const evidence=await doc.ref.collection('evidence').get();
          for(const e of evidence.docs)entries.push([ref.collection('evidence').doc(e.id),e.data()]);
        }
      }
    }
    await pool(trees,async tree=>{
      const old=tree.data(), treeCode=newCode+old.treeCode.slice(oldCode.length);
      const data={...old,projectId:target.id,treeCode,
        retakeSource:{projectId:id,treeId:tree.id},retakeSourceTreeCode:old.treeCode,
        referenceStoragePath:old.storagePath||null,referenceContextStoragePath:old.contextStoragePath||null,
        storagePath:null,contextStoragePath:null,retakeStatus:'pending',
        verificationStatus:'awaiting_evidence',latestReviewStatus:'not_submitted',evidenceState:'awaiting_evidence',
        observationCount:0,revision:1,flags:[],validationRemarks:[],
        aiAssessment:{status:'not_configured'},updatedAt:now};
      for(const k of ['qrAttachedCode','qrTreeCode','qrAttachedAt','legacyQrCodes','captureSessionId',
        'fingerprint','perceptualHash','imageHashes','latestVerifiedStage','latestVerifiedSurvivingCount'])delete data[k];
      const ref=target.collection('trees').doc(tree.id);entries.push([ref,data]);
      const obs=await tree.ref.collection('observations').get();
      for(const d of obs.docs)entries.push([ref.collection('referenceObservations').doc(d.id),d.data()]);
    },32);
    console.log('Prepared',newCode);
  }
  await commit(entries);
  for(const p of plans){
    const count=await p.target.collection('trees').count().get();
    if(count.data().count!==p.trees.length)throw Error('Copy verification failed '+p.newCode);
    await p.target.update({status:p.p.data().status||'active',updatedAt:now});
    console.log('Activated',p.newCode,count.data().count);
  }
}
main().then(()=>db.terminate()).catch(e=>{console.error(e.message);process.exitCode=1;});
