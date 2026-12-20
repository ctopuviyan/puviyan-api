// Apply only independently reviewed corrections. Default is a dry run.
// Input JSON array: {projectCode, treeId, expectedSpecies, scientificName, reviewer}.
require("dotenv").config();
const fs = require("node:fs");
const { initializeFirebase, initializePartnerFirebase, getPartnerFirestore } = require("../src/config/firebase.config");
const allowed = new Set(["PUV-PRJ00026", "PUV-PRJ00027"]);
async function main() {
  const file = process.argv[2];
  if (!file || file.startsWith("--")) throw new Error("Supply the reviewed JSON file.");
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(rows)) throw new Error("Expected a JSON array.");
  const apply = process.argv.includes("--apply");
  initializeFirebase(); initializePartnerFirebase();
  const db = getPartnerFirestore();
  const seen = new Set();
  for (const row of rows) {
    if (!allowed.has(row.projectCode) || !/^[A-Za-z0-9_-]+$/.test(row.treeId || "") ||
        typeof row.expectedSpecies !== "string" || typeof row.scientificName !== "string" ||
        !/^[A-Z][a-z]+ [a-z][a-z-]+$/.test(row.scientificName) ||
        typeof row.reviewer !== "string" || !row.reviewer.trim())
      throw new Error("Invalid reviewed row.");
    const key = row.projectCode + "/" + row.treeId;
    if (seen.has(key)) throw new Error("Duplicate tree: " + key);
    seen.add(key);
  }
  let updated = 0;
  for (const row of rows) {
    const projects = await db.collection("partnerProjects").where("projectCode", "==", row.projectCode).get();
    if (projects.size !== 1) throw new Error("Project lookup failed.");
    const project = projects.docs[0].ref;
    const tree = project.collection("trees").doc(row.treeId);
    await db.runTransaction(async tx => {
      const snap = await tx.get(tree);
      if (!snap.exists || (snap.data().species || "") !== row.expectedSpecies)
        throw new Error("Species changed or tree missing: " + row.treeId);
      if (!apply) return;
      const at = new Date().toISOString();
      tx.update(tree, { species: row.scientificName, speciesSource: "manual_review",
        speciesConfirmedAt: at, speciesReviewedBy: row.reviewer, updatedAt: at,
        revision: (snap.data().revision || 0) + 1 });
      tx.set(project, { piaTreeCarbonImpactDirty: true }, { merge: true });
      tx.create(db.collection("partnerPlantingAudit").doc(), { projectId: project.id,
        target: row.treeId, action: "planting.species.reviewed_backfill",
        actorUid: null, createdAt: at, detail: { previousSpecies: row.expectedSpecies,
          species: row.scientificName, reviewer: row.reviewer } });
    });
    updated++;
  }
  console.log(JSON.stringify({ validated: updated, applied: apply ? updated : 0 }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
