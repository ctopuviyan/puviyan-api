const express = require('express');
const { factorFor, createPiaTreeCarbonImpact } = require('./pia-tree-carbon-impact.service');
const { activeTag } = require('./tree-qr-labels.service');

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const codePattern = /^([A-Z0-9]{2,16}-PRJ\d{5})_TRE\d{7}$/;
const dateLabel = value => {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  return new Intl.DateTimeFormat('en-GB', {day:'numeric', month:'short', year:'numeric', timeZone:'Asia/Kolkata'}).format(new Date(value));
};
async function lookup(db, code) {
  const match = codePattern.exec(code);
  if (!match) return null;
  const projects = await db.collection('partnerProjects').where('projectCode','==',match[1]).limit(2).get();
  if (projects.size !== 1) return null;
  const ref = projects.docs[0], project = ref.data();
  if (project.scope !== 'plant_trees' || project.deletedAt || project.status === 'deleted') return null;
  const binding = await ref.ref.collection('treeQrBindings').doc(code).get();
  if (!binding.exists || binding.data().status === 'retired' || !binding.data().plantingId) return null;
  const tree = await ref.ref.collection('trees').doc(binding.data().plantingId).get();
  if (!tree.exists || activeTag(tree.data()) !== code) return null;
  return {project, projectId:ref.id, tree:tree.data(), treeId:tree.id};
}
function render(card) {
  const e = escapeHtml;
  const orgs = card.orgs.map(o => `<section class="org"><span class="logo">${o.image ? `<img src="${e(o.image)}" alt="">` : e(o.name.slice(0,2).toUpperCase())}</span><div><small>${e(o.role)}</small><strong>${e(o.name)}</strong></div></section>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(card.species)} · I am Puviyan Org</title><style>
*{box-sizing:border-box}body{margin:0;background:#171717;color:#f5f5f5;font:14px Inter,Arial,sans-serif;padding:16px}main{max-width:390px;margin:auto;background:linear-gradient(#262626,#262626) padding-box,linear-gradient(110deg,#f9bc2c,#56cc71,#70dce7) border-box;border:1px solid transparent;border-radius:24px;padding:32px 24px;text-align:center;overflow-wrap:anywhere}h1{font-size:16px;line-height:24px;margin:0;font-weight:600}.photo{width:144px;height:192px;border:2px solid #f9bc2c;border-radius:16px;margin:24px auto;overflow:hidden;background:#333;display:grid;place-items:center}.photo img{width:100%;height:100%;object-fit:cover}h2{font-size:24px;line-height:32px;margin:0;font-weight:600}.tamil{font-size:16px;line-height:24px;margin:4px 0 0}.muted,small{color:#b8b8b8;font-size:12px;line-height:16px}.scientific{font-size:14px;font-style:italic;margin:4px 0 0;color:#b8b8b8}.meta{padding:16px 0 32px;display:grid;gap:8px;color:#b8b8b8;font-size:12px;line-height:16px}.box,.org{background:#333;border:1px solid #4a4a4a;border-radius:16px;padding:16px}.box{display:grid;gap:16px}.metrics{display:flex;align-items:center}.metric{flex:1;min-width:0}.metric b{color:#5fd566;font-size:24px;line-height:32px}.metric b span{font-size:12px}.divider{height:52px;width:1px;background:#5a5a5a}.orgs{display:grid;gap:12px;margin-top:32px}.org{display:flex;align-items:center;text-align:left;gap:12px;min-height:80px}.logo{width:48px;height:48px;flex:none;background:white;color:#267b36;border-radius:8px;display:grid;place-items:center;font-weight:bold}.logo img{width:40px;height:32px;object-fit:contain}.org small,.org strong{display:block}.org strong{font-size:14px;line-height:20px;margin-top:4px;font-weight:500}footer{padding-top:32px;color:#b8b8b8;font-size:12px;line-height:16px}footer b{display:flex;align-items:center;justify-content:center;gap:8px;color:white;font-size:14px;margin-bottom:12px}footer img{width:24px;height:24px}footer p{margin:4px 0}
</style></head><body><main><h1>${e(card.project)}</h1><div class="photo">${card.photo ? `<img src="${e(card.photo)}" alt="Tree photo">` : '<small>Photo unavailable</small>'}</div><h2>${e(card.species)}</h2>${card.tamil ? `<p class="tamil">${e(card.tamil)}</p>` : ''}${card.scientific ? `<p class="scientific">${e(card.scientific)}</p>` : ''}<div class="meta"><span>${e(card.code)}</span><span>${e(card.planted)}</span></div><section class="box"><small>Estimated carbon sequestration</small><div class="metrics"><div class="metric"><b>${e(card.lifetime)} <span>kg CO2e</span></b><br><small>Over 20 years</small></div><div class="divider"></div><div class="metric"><b>${e(card.toDate)} <span>kg CO2e</span></b><br><small>As of ${e(card.asOf)}</small></div></div><small>Species-based modelled estimate</small></section><div class="orgs">${orgs}</div><footer><b><img src="/tree-assets/app.png" alt=""> I am Puviyan Org</b><p>A product of Puviyan Digital Solutions</p><p>© 2026 Puviyan Digital Solutions Private Limited</p></footer></main></body></html>`;
}
function createPublicTreeRouter({db, getBucket, now = () => new Date()}) {
  const router = express.Router();
  const carbon = createPiaTreeCarbonImpact({db, now});
  const logoForName = name => {
    const n = String(name).toLowerCase().replace(/[^a-z]/g,'');
    const key = ({paypalchennai:'paypal', exnorainternationalfoundation:'exnora', governmentoftamilnadu:'government', puviyandigitalsolutions:'puviyan', puviyandigitalsolutionspvtltd:'puviyan'})[n];
    return key ? '/tree-assets/' + key + '.png' : null;
  };
  router.get('/tree/:code', async (req,res,next) => {
    try {
      const code = req.params.code, result = await lookup(db,code);
      res.set('Cache-Control','no-store').set('X-Robots-Tag','noindex, nofollow');
      if (!result) return res.status(404).type('text').send('Tree tag not found or not yet linked.');
      const {project, projectId, tree, treeId} = result;
      const library = await carbon.getFactorLibrary(), factor = factorFor(tree.species, library);
      const terminal = ['dead','missing','harvested','removed'].includes(tree.latestVerifiedStage || tree.reviewedStage);
      const surviving = terminal ? 0 : 1;
      const start = Date.parse(project.plantingStartDate || tree.plantingDate || tree.capturedAt);
      const today = now().getTime();
      const days = Number.isFinite(start) ? Math.max(0, Math.floor(today / 86400000) - Math.floor(start / 86400000)) : null;
      const lifetime = factor.lifetimeTonnes * 1000 * surviving;
      const toDate = days == null ? null : lifetime * Math.min(days / 7305, 1);
      const org = async (item, role) => {
        let name = item?.name || '', orgId = item?.partnerOrgId || item?.orgId || item?.organizationId;
        if (orgId && /^[a-zA-Z0-9_-]{1,128}$/.test(orgId)) {
          const d = await db.collection('organizations').doc(orgId).get();
          if (d.exists) name = d.data().name || d.data().organizationName || name;
        }
        return name ? {role,name,image:logoForName(name)} : null;
      };
      const owner = await org({orgId:project.orgId,name:project.actionOwnerOrgName},'Project owner');
      const implementations = project.implementationPartners?.length ? project.implementationPartners : [{name:project.implementationPartnerName}];
      const supports = project.supportingPartners || [];
      const managed = {name:project.managedServicePartnerName,orgId:project.managedServiceOrgId};
      const orgs = [owner,...await Promise.all(implementations.map(x=>org(x,'Implementing organization'))),...await Promise.all(supports.map(x=>org(x,'Supporting organization'))),await org(managed,'Managed services organization')].filter(Boolean);
      const alias = (factor.aliases || []).find(x => /[^\x00-\x7F]/.test(x));
      const asOf = dateLabel(now().toISOString());
      return res.type('html').send(render({
        project:project.name || project.projectCode, species:tree.species || 'Species to be confirmed',
        scientific:factor.scientificName, tamil:tree.tamilName || factor.tamilName || alias || '',
        code, planted:[dateLabel(tree.plantingDate || project.plantingStartDate || tree.capturedAt) ? 'Planted '+dateLabel(tree.plantingDate || project.plantingStartDate || tree.capturedAt) : '',project.locationName].filter(Boolean).join(' · '),
        lifetime:Number(lifetime.toFixed(1)),
        toDate:toDate == null ? '—' : Number(toDate.toFixed(3)),
        asOf, photo:tree.storagePath ? '/tree/'+encodeURIComponent(code)+'/photo' : null, orgs
      }));
    } catch(error) { next(error); }
  });
  router.get('/tree/:code/photo', async (req,res,next) => {
    try {
      const result = await lookup(db,req.params.code);
      if (!result?.tree.storagePath) return res.sendStatus(404);
      const file = getBucket().file(result.tree.storagePath);
      res.set('Cache-Control','no-store').set('Content-Type','image/jpeg');
      file.createReadStream().on('error', () => { if (!res.headersSent) res.sendStatus(404); else res.destroy(); }).pipe(res);
    } catch(error) { next(error); }
  });
  return router;
}
module.exports = {createPublicTreeRouter, lookup, render, codePattern};
