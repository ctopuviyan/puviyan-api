const crypto = require("node:crypto");
const { cropPlantTarget } = require("./planting-photo-assessment.service");

function needsPlantNet(assessment) {
  return assessment?.status !== "completed" ||
    assessment.identificationUncertainty !== "low" ||
    !assessment.speciesSuggestions?.length ||
    (assessment.flags || []).some(f => /unclear|human_review|not_clearly_visible|multiple_plants|mismatch/i.test(f));
}

async function enqueuePlantNet(db, { projectId, treeId, observationId = "baseline", storagePath, point }) {
  const id = crypto.createHash("sha256").update(JSON.stringify([projectId, treeId, observationId])).digest("hex");
  const ref = db.collection("partnerPlantNetReviews").doc(id);
  try {
    await ref.create({ projectId, treeId, observationId, storagePath, point: point || null,
      status: "pending", createdAt: new Date().toISOString() });
  } catch (error) {
    if (error.code !== 6 && error.code !== "already-exists") throw error;
  }
  return ref;
}

// Run from a separate worker. Results are advisory and never overwrite confirmed species.
async function processPlantNetReview({ db, ref, bucket, env = process.env, fetchImpl = fetch }) {
  if (env.PLANTNET_REVIEW_ENABLED !== "true" || !env.PLANTNET_API_KEY)
    throw new Error("Pl@ntNet review is not configured.");
  const now = new Date();
  const claim = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const job = snap.data();
    if (!job || job.status !== "pending") return null;
    const day = now.toISOString().slice(0, 10);
    const usage = db.collection("partnerPlantNetUsage").doc(day);
    const current = await tx.get(usage);
    const count = current.data()?.requests || 0;
    const limit = Number(env.PLANTNET_DAILY_LIMIT || 500);
    if (!Number.isInteger(limit) || limit < 1 || count >= limit) return null;
    tx.set(usage, { requests: count + 1, updatedAt: now.toISOString() }, { merge: true });
    tx.update(ref, { status: "processing", startedAt: now.toISOString() });
    return job;
  });
  if (!claim) return false;
  try {
    if (typeof claim.storagePath !== "string" || !claim.storagePath.startsWith("partner-projects/"))
      throw new Error("Invalid evidence path.");
    const [buffer] = await bucket.file(claim.storagePath).download();
    const crop = await cropPlantTarget({ buffer, contentType: "image/jpeg" }, claim.point);
    const form = new FormData();
    form.append("images", new Blob([crop?.buffer || buffer], { type: crop?.contentType || "image/jpeg" }), "plant.jpg");
    form.append("organs", "auto");
    const url = new URL("https://my-api.plantnet.org/v2/identify/all");
    url.searchParams.set("api-key", env.PLANTNET_API_KEY);
    url.searchParams.set("nb-results", "3");
    const response = await fetchImpl(url, { method: "POST", body: form, signal: AbortSignal.timeout(20000) });
    if (!response.ok && response.status !== 404) throw new Error("Provider request failed.");
    const payload = response.status === 404 ? {} : await response.json();
    const candidates = (payload.results || []).slice(0, 3).map(r => ({
      scientificName: r.species?.scientificNameWithoutAuthor || r.species?.scientificName || null,
      commonNames: (r.species?.commonNames || []).slice(0, 3),
      score: typeof r.score === "number" ? r.score : null,
    })).filter(r => r.scientificName);
    const result = { provider: "plantnet", candidates, reviewedAt: new Date().toISOString(),
      input: crop ? "target_crop" : "full_image" };
    await db.runTransaction(async tx => {
      const tree = db.collection("partnerProjects").doc(claim.projectId).collection("trees").doc(claim.treeId);
      const snap = await tx.get(tree);
      if (!snap.exists || snap.data().storagePath !== claim.storagePath && claim.observationId === "baseline") {
        tx.update(ref, { status: "stale" });
        return;
      }
      const observation = tree.collection("observations").doc(claim.observationId);
      const observationSnap = await tx.get(observation);
      if (observationSnap.exists && observationSnap.data().storagePath !== claim.storagePath) {
        tx.update(ref, { status: "stale" });
        return;
      }
      if (observationSnap.exists) tx.set(observation, { plantNetReview: result }, { merge: true });
      if (claim.observationId === "baseline") tx.set(tree, { plantNetReview: result }, { merge: true });
      tx.update(ref, { status: "completed", result });
    });
  } catch (_) {
    // Do not automatically repeat a potentially billed request after an ambiguous failure.
    await ref.update({ status: "failed", failure: "Review failed; inspect before retrying." });
  }
  return true;
}

module.exports = { needsPlantNet, enqueuePlantNet, processPlantNetReview };
