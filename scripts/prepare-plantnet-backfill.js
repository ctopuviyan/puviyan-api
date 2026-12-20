// Read-only by default. --enqueue creates review jobs, without changing species.
require("dotenv").config();
const { initializeFirebase, initializePartnerFirebase, getPartnerFirestore } = require("../src/config/firebase.config");
const { enqueuePlantNet } = require("../src/services/plantnet-review.service");
const codes = ["PUV-PRJ00026", "PUV-PRJ00027"];
async function main() {
  const enqueue = process.argv.includes("--enqueue");
  if (enqueue && process.env.PLANTNET_REVIEW_ENABLED !== "true")
    throw new Error("Enable review explicitly before enqueueing.");
  initializeFirebase();
  initializePartnerFirebase();
  const db = getPartnerFirestore();
  for (const code of codes) {
    const projects = await db.collection("partnerProjects").where("projectCode", "==", code).get();
    if (projects.size !== 1) throw new Error("Expected one project for " + code);
    const project = projects.docs[0];
    const trees = await project.ref.collection("trees").get();
    let eligible = 0, skipped = 0;
    for (const tree of trees.docs) {
      const data = tree.data();
      if (!data.storagePath?.startsWith("partner-projects/") || data.plantNetReview) { skipped++; continue; }
      eligible++;
      if (enqueue) await enqueuePlantNet(db, {
        projectId: project.id, treeId: tree.id, storagePath: data.storagePath,
        point: data.selectedTargetPoint,
      });
    }
    console.log(JSON.stringify({ project: code, records: trees.size, eligible, skipped, mode: enqueue ? "enqueue" : "dry-run" }));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
