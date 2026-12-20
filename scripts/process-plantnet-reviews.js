// Run as a separate scheduled job. No provider calls unless explicitly enabled.
require("dotenv").config();
const { initializeFirebase, getPartnerFirestore, initializePartnerFirebase } = require("../src/config/firebase.config");
const { getPartnerTreeBucket } = require("../src/services/partner-tree-storage.service");
const { processPlantNetReview } = require("../src/services/plantnet-review.service");

async function main() {
  if (process.env.PLANTNET_REVIEW_ENABLED !== "true" || !process.env.PLANTNET_API_KEY)
    throw new Error("Set PLANTNET_REVIEW_ENABLED=true and PLANTNET_API_KEY first.");
  initializeFirebase();
  initializePartnerFirebase();
  const db = getPartnerFirestore();
  const jobs = await db.collection("partnerPlantNetReviews").where("status", "==", "pending").limit(500).get();
  let processed = 0;
  for (const job of jobs.docs) {
    if (await processPlantNetReview({ db, ref: job.ref, bucket: getPartnerTreeBucket() })) processed++;
  }
  console.log(JSON.stringify({ pendingFetched: jobs.size, processed }));
}
main().catch(() => { console.error("Plant review worker failed; check configuration and permissions."); process.exitCode = 1; });
