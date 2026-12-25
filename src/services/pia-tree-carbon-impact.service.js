const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("csv-parse/sync");

const MODEL_NAME = "PIA Tree Carbon Model v1.0";
const FACTOR_LIBRARY_VERSION = "PIA-TREE-CARBON-FACTORS-V1-20261224";
const METHODOLOGY_VERSION = "modelled_linear_allocation_v1_project_planting_start";
const FACTOR_SOURCE =
  "TreeC02efactor_PIA_V1_24Dec2026.csv; modelled planning factors (not verified credits).";
const CREDITING_PERIOD_YEARS = 20;
const DAYS_PER_YEAR = 365.25;
const CREDITING_PERIOD_DAYS = CREDITING_PERIOD_YEARS * DAYS_PER_YEAR;
const DAY_MS = 24 * 60 * 60 * 1000;

const FACTOR_CSV_PATH = path.join(__dirname, "..", "data", "pia-tree-carbon-factors.csv");
const factorRows = parse(fs.readFileSync(FACTOR_CSV_PATH), {
  columns: true,
  skip_empty_lines: true,
  bom: true,
  trim: true,
});
const numericValue = (value) => {
  const parsed = Number.parseFloat(String(value || "").replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
};
const FACTORS = factorRows
  .filter((row) => row["Factor ID"] !== "GLOBAL-TREE-FALLBACK-V1")
  .map((row) => {
    const suppliedScientificName = String(row["Scientific name"] || "").trim();
    const suppliedSpecies = String(row["Species (display name)"] || row.Species || "").trim();
    // The supplied CSV placed Melia dubia's common name in the scientific-name
    // column. Keep that common name searchable while returning the accepted name.
    const reversedCommonName = suppliedSpecies.toLowerCase() === "melia dubia" &&
      suppliedScientificName.toLowerCase() === "malabar neem";
    const species = reversedCommonName ? suppliedScientificName : suppliedSpecies;
    const scientificName = reversedCommonName ? suppliedSpecies : suppliedScientificName;
    const aliases = [species, scientificName, ...String(row["Other names (app search list, not in reports)"] || "")
      .split(";").map(name => name.trim()).filter(name => name && name !== "-")];
    if (reversedCommonName) aliases.push(suppliedScientificName);
    return {
      id: String(row["Factor ID"] || "").trim(),
      species,
      scientificName: scientificName || null,
      aliases: [...new Set(aliases.filter(Boolean))],
      originNativeSpecies: String(row["Origin status (India)"] || "").trim() || "Unclassified",
      nativeStatus: String(row["Origin status (India)"] || "").trim() || "Unclassified",
      lifetimeTonnes: numericValue(row["Lifetime factor (tCO2e per tree, 20 years)"]),
      annualKg: numericValue(row["Annual value (kg CO2e per tree per year)"]),
      source: String(row["Source"] || "").trim() || FACTOR_SOURCE,
      confidence: String(row["Confidence (internal only)"] || "").trim() || null,
    };
  });
const fallbackRow = factorRows.find(row => row["Factor ID"] === "GLOBAL-TREE-FALLBACK-V1");
if (!fallbackRow) throw new Error("PIA factor file must include the global fallback.");
const FALLBACK = {
  id: fallbackRow["Factor ID"],
  species: fallbackRow["Species (display name)"] || fallbackRow.Species,
  scientificName: null,
  aliases: [],
  originNativeSpecies: fallbackRow["Origin status (India)"] || "Unclassified",
  nativeStatus: fallbackRow["Origin status (India)"] || "Unclassified",
  lifetimeTonnes: numericValue(fallbackRow["Lifetime factor (tCO2e per tree, 20 years)"]),
  annualKg: numericValue(fallbackRow["Annual value (kg CO2e per tree per year)"]),
  confidence: fallbackRow["Confidence (internal only)"] || null,
  source: fallbackRow.Source || FACTOR_SOURCE,
};

const BUNDLED_FACTOR_LIBRARY = {
  version: FACTOR_LIBRARY_VERSION, model: MODEL_NAME, source: FACTOR_SOURCE,
  factors: FACTORS, fallback: FALLBACK,
};

function validateFactorLibrary(library) {
  const rows = [...(library?.factors || []), library?.fallback];
  if (!library?.version || library.model !== MODEL_NAME || !Array.isArray(library.factors) ||
      !library.factors.length || !library.fallback || library.fallback.id !== "GLOBAL-TREE-FALLBACK-V1" ||
      rows.some(f => !f || !f.id || !Number.isFinite(f.lifetimeTonnes) || f.lifetimeTonnes <= 0 ||
        !Number.isFinite(f.annualKg) || Math.abs(f.lifetimeTonnes * 50 - f.annualKg) > 0.001 ||
        !Array.isArray(f.aliases)) || new Set(rows.map(f => f.id)).size !== rows.length)
    throw new Error("Invalid PIA tree carbon factor library.");
  return library;
}

const TERMINAL_STAGES = new Set(["dead", "missing", "harvested", "removed"]);
const round = (value, digits = 6) => Number(value.toFixed(digits));
const normalized = (value) =>
  String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function factorFor(species, library = BUNDLED_FACTOR_LIBRARY) {
  const candidates = String(species || "")
    .split(/[()]/)
    .map(normalized)
    .filter(Boolean)
    .map(name => ({ "java plum": "jamun", "pongam": "karanj" })[name] || name);
  return library.factors.find((factor) =>
    factor.aliases.some((alias) => candidates.includes(normalized(alias))),
  ) || library.fallback;
}

function makeSummary(projectId, records, calculatedAt, projectPlantingStart = null, library = BUNDLED_FACTOR_LIBRARY) {
  const calculatedAtMs = Date.parse(calculatedAt);
  const bySpecies = new Map();
  const plantings = {};
  let estimatedTco2e = 0;
  let projectedLifetimeTco2e = 0;
  let eligiblePlantings = 0;
  let ineligiblePlantings = 0;
  let dataErrorPlantings = 0;
  let verifiedSurvivingTrees = 0;
  let assumedSurvivingTrees = 0;
  let provisionalSurvivingTrees = 0;
  let unverifiedPlantings = 0;
  let provisionalPlantings = 0;

  for (const record of records) {
    const plantingDate = record.plantingDate || record.capturedAt;
    const projectStartMs = typeof projectPlantingStart === "string" ? Date.parse(projectPlantingStart) : NaN;
    const useProjectStart = Number.isFinite(projectStartMs);
    const carbonDate = useProjectStart ? projectPlantingStart : plantingDate;
    const plantedAt = typeof carbonDate === "string" ? Date.parse(carbonDate) : NaN;
    const plantedCount = record.kind === "seed_spot"
      ? Number(record.seedCount || 0)
      : 1;
    const stage = record.latestVerifiedStage || record.reviewedStage || null;
    const surviving = TERMINAL_STAGES.has(stage)
      ? 0
      : record.latestVerifiedSurvivingCount;
    const validSurvival = Number.isInteger(surviving) && surviving >= 0;
    const countExceedsPlanted = validSurvival && surviving > plantedCount;
    const missingDate = !Number.isFinite(plantedAt);
    const missingSurvival = !validSurvival;
    // Until a survival survey is verified, assume every recorded planting is
    // alive for a provisional planning estimate. Keep that assumption explicit.
    const assumedSurviving = validSurvival ? surviving : plantedCount;
    const eligible = !missingDate && !countExceedsPlanted;
    const factor = factorFor(record.species, library);
    const key = `${normalized(record.species) || "unknown species"}|${factor.id}`;
    const elapsedDays = Number.isFinite(plantedAt)
      ? Math.max(0, Math.floor(calculatedAtMs / DAY_MS) - Math.floor(plantedAt / DAY_MS))
      : null;
    const progress = elapsedDays == null
      ? null
      : Math.min(elapsedDays / CREDITING_PERIOD_DAYS, 1);
    const recordLifetimeTonnes = eligible ? factor.lifetimeTonnes * assumedSurviving : 0;
    const recordToDateTonnes = eligible ? recordLifetimeTonnes * progress : 0;
    const recordResult = {
      status: countExceedsPlanted
        ? "data_error"
        : missingDate
          ? "missing_planting_date"
          : missingSurvival
            ? "awaiting_survival_verification"
            : "eligible",
      calculationEligible: eligible,
      survivalVerificationStatus: missingSurvival ? "awaiting_verification" : "verified",
      provisionalEstimate: eligible && missingSurvival,
      factorId: factor.id,
      factorVersion: library.version,
      lifetimeFactorTco2ePerSurvivingTree: factor.lifetimeTonnes,
      annualizedKgCo2ePerSurvivingTreePerYear: factor.annualKg,
      originNativeSpecies: factor.originNativeSpecies,
      originStatusIndia: factor.originNativeSpecies,
      source: factor.source || FACTOR_SOURCE,
      plantedCount,
      verifiedSurvivingCount: validSurvival ? surviving : null,
      assumedSurvivingCount: eligible ? assumedSurviving : null,
      provisionalSurvivingCount: eligible && missingSurvival ? plantedCount : 0,
      plantingDate: typeof plantingDate === "string" && Number.isFinite(Date.parse(plantingDate)) ? new Date(plantingDate).toISOString() : null,
      carbonStartDate: Number.isFinite(plantedAt) ? new Date(plantedAt).toISOString() : null,
      dateBasis: useProjectStart ? "project_planting_start" : "tree_planting_date",
      elapsedDays: elapsedDays == null ? null : round(elapsedDays, 3),
      creditingProgress: progress == null ? null : round(progress, 8),
      estimatedKgCo2e: eligible ? round(recordToDateTonnes * 1000, 3) : null,
      projectedLifetimeKgCo2e: eligible ? round(recordLifetimeTonnes * 1000, 3) : null,
      remainingProjectedKgCo2e: eligible ? round((recordLifetimeTonnes - recordToDateTonnes) * 1000, 3) : null,
      error: countExceedsPlanted ? "Verified surviving count exceeds the recorded planted count." : null,
      manualOverride: record.manualOverride || null,
    };
    plantings[record.id] = recordResult;

    if (!bySpecies.has(key)) {
      bySpecies.set(key, {
        species: record.species || "Unknown species",
        factorSpecies: factor.species,
        scientificName: factor.scientificName,
        nativeStatus: factor.originNativeSpecies,
        originNativeSpecies: factor.originNativeSpecies,
        originStatusIndia: factor.originNativeSpecies,
        factorId: factor.id,
        factorVersion: library.version,
        source: factor.source || FACTOR_SOURCE,
        lifetimeTonnesPerSurvivingTree: factor.lifetimeTonnes,
        annualizedKgPerSurvivingTreePerYear: factor.annualKg,
        plantedCount: 0,
        verifiedSurvivingCount: 0,
        assumedSurvivingCount: 0,
        provisionalSurvivingCount: 0,
        eligiblePlantings: 0,
        ineligiblePlantings: 0,
        provisionalPlantings: 0,
        plantingsAwaitingSurvivalVerification: 0,
        dataErrorPlantings: 0,
        estimatedTco2e: 0,
        projectedLifetimeTco2e: 0,
      });
    }
    const group = bySpecies.get(key);
    group.plantedCount += Number.isFinite(plantedCount) ? plantedCount : 0;
    if (eligible) {
      group.eligiblePlantings++;
      if (validSurvival) group.verifiedSurvivingCount += surviving;
      group.assumedSurvivingCount += assumedSurviving;
      if (missingSurvival) group.provisionalSurvivingCount += plantedCount;
      group.estimatedTco2e += recordToDateTonnes;
      group.projectedLifetimeTco2e += recordLifetimeTonnes;
      eligiblePlantings++;
      assumedSurvivingTrees += assumedSurviving;
      if (validSurvival) verifiedSurvivingTrees += surviving;
      if (missingSurvival) {
        group.provisionalPlantings++;
        provisionalPlantings++;
        provisionalSurvivingTrees += plantedCount;
      }
      estimatedTco2e += recordToDateTonnes;
      projectedLifetimeTco2e += recordLifetimeTonnes;
    } else {
      group.ineligiblePlantings++;
      ineligiblePlantings++;
    }
    if (missingSurvival) {
      group.plantingsAwaitingSurvivalVerification++;
      unverifiedPlantings++;
    }
    if (countExceedsPlanted) {
      group.dataErrorPlantings++;
      dataErrorPlantings++;
    }
  }

  const species = [...bySpecies.values()]
    .map((row) => ({
      ...row,
      estimatedTco2e: round(row.estimatedTco2e),
      projectedLifetimeTco2e: round(row.projectedLifetimeTco2e),
      remainingProjectedTco2e: round(row.projectedLifetimeTco2e - row.estimatedTco2e),
    }))
    .sort((a, b) => a.species.localeCompare(b.species));
  const summary = {
    service: "PIA Tree Carbon Impact",
    model: MODEL_NAME,
    methodology: METHODOLOGY_VERSION,
    factorVersion: library.version,
    factorSource: library.source,
    carbonStartDate: projectPlantingStart || null,
    dateBasis: projectPlantingStart ? "project_planting_start" : "tree_planting_date",
    calculationTimestamp: calculatedAt,
    calculationDate: new Date(calculatedAt).toISOString().slice(0, 10),
    projectId,
    creditingPeriodYears: CREDITING_PERIOD_YEARS,
    daysPerYear: DAYS_PER_YEAR,
    creditingPeriodDays: CREDITING_PERIOD_DAYS,
    units: { estimated: "tCO2e", projectedLifetime: "tCO2e", perPlanting: "kgCO2e" },
    primaryMetricLabel: "Estimated CO2e sequestered to date",
    secondaryMetricLabel: "Projected lifetime CO2e sequestration",
    survivalAssumption: "Uses the latest verified surviving count where available; otherwise provisionally assumes all recorded planted trees are alive until survival is verified.",
    disclaimer: "Modelled estimate only. Not a verified carbon credit, measured carbon stock, or claim of permanent carbon removal.",
    totalPlantings: records.length,
    eligiblePlantings,
    ineligiblePlantings,
    dataErrorPlantings,
    plantingsAwaitingSurvivalVerification: unverifiedPlantings,
    provisionalPlantings,
    verifiedSurvivingTrees,
    assumedSurvivingTrees,
    provisionalSurvivingTrees,
    estimatedTco2e: round(estimatedTco2e),
    projectedLifetimeTco2e: round(projectedLifetimeTco2e),
    remainingProjectedTco2e: round(projectedLifetimeTco2e - estimatedTco2e),
    species,
  };
  return { summary, plantings };
}

function createPiaTreeCarbonImpact({ db, now = () => new Date(), factorLibraryLoader }) {
  let cachedLibrary, libraryExpires = 0, loadingLibrary;
  async function getFactorLibrary() {
    if (factorLibraryLoader) return validateFactorLibrary(await factorLibraryLoader());
    if (cachedLibrary && Date.now() < libraryExpires) return cachedLibrary;
    if (!loadingLibrary) loadingLibrary = (async () => {
      const doc = await db.collection("piaTreeCarbonFactorLibraries").doc("active").get();
      const library = validateFactorLibrary(doc.exists ? doc.data() : BUNDLED_FACTOR_LIBRARY);
      cachedLibrary = library;
      libraryExpires = Date.now() + 60000;
      return library;
    })().finally(() => { loadingLibrary = null; });
    return loadingLibrary;
  }
  const projects = db.collection("partnerProjects");

  async function calculateProject(projectId, project, suppliedRecords, suppliedRecordsComplete = false) {
    if (!project || project.scope !== "plant_trees") return null;
    const library = await getFactorLibrary();
    const projectRef = projects.doc(projectId);
    const cached = project.piaTreeCarbonImpact;
    const today = now().toISOString().slice(0, 10);
    if (
      suppliedRecords &&
      cached &&
      project.piaTreeCarbonImpactDirty !== true &&
      (cached.carbonStartDate || null) === (project.plantingStartDate || null) &&
      cached.factorVersion === library.version &&
      cached.methodology === METHODOLOGY_VERSION &&
      cached.calculationDate === today &&
      cached.calculationId
    ) {
      // Per-planting values are independent, so calculate them only for the
      // records this response returns. This avoids reading a potentially large
      // historical snapshot document just to decorate the visible tree list.
      const { plantings } = makeSummary(
        projectId,
        suppliedRecords,
        cached.calculationTimestamp,
        project.plantingStartDate, library,
      );
      return { summary: cached, plantings };
    }
    let records = suppliedRecords;
    if (!records || !suppliedRecordsComplete) {
      const snapshot = await projectRef.collection("trees").get();
      records = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    }
    const calculatedAt = now().toISOString();
    const { summary, plantings } = makeSummary(projectId, records, calculatedAt, project.plantingStartDate, library);
    const snapshotInput = records.map((record) => ({
      plantingId: record.id,
      carbonStartDate: plantings[record.id]?.carbonStartDate || null,
      plantingDate: record.plantingDate || record.capturedAt || null,
      species: record.species || null,
      kind: record.kind || null,
      plantedCount: record.kind === "seed_spot" ? Number(record.seedCount || 0) : 1,
      verifiedSurvivingCount: record.latestVerifiedSurvivingCount ?? null,
      latestVerifiedStage: record.latestVerifiedStage || record.reviewedStage || null,
      latestVerifiedAt: record.latestVerifiedSurvivalAt || null,
      latestVerifiedReviewedAt: record.latestVerifiedSurvivalReviewedAt || null,
      latestVerifiedReviewedByUid: record.latestVerifiedSurvivalReviewedByUid || null,
      latestVerifiedObservationId: record.latestVerifiedSurvivalObservationId || null,
      impact: plantings[record.id],
    }));
    const calculationId = `${summary.calculationDate}_${crypto
      .createHash("sha256")
      .update(JSON.stringify({ version: library.version, methodology: METHODOLOGY_VERSION, records: snapshotInput.map((r) => [r.plantingId, r.plantingDate, r.carbonStartDate, r.species, r.plantedCount, r.verifiedSurvivingCount, r.latestVerifiedStage, r.latestVerifiedAt, r.latestVerifiedReviewedAt, r.latestVerifiedObservationId]) }))
      .digest("hex")
      .slice(0, 24)}`;
    summary.calculationId = calculationId;
    const snapshotRef = projectRef.collection("piaTreeCarbonImpactCalculations").doc(calculationId);
    const snapshot = {
      ...summary,
      inputs: snapshotInput,
      outputs: {
        estimatedTco2e: summary.estimatedTco2e,
        projectedLifetimeTco2e: summary.projectedLifetimeTco2e,
        remainingProjectedTco2e: summary.remainingProjectedTco2e,
        bySpecies: summary.species,
      },
    };
    try {
      await snapshotRef.create(snapshot);
    } catch (error) {
      if (error.code !== 6 && error.code !== "already-exists") throw error;
    }
    if (
      project.piaTreeCarbonImpactDirty === true ||
      !cached ||
      cached.calculationId !== calculationId
    ) {
      await projectRef.set(
        { piaTreeCarbonImpact: summary, piaTreeCarbonImpactDirty: false },
        { merge: true },
      );
    }
    return { summary, plantings };
  }

  async function calculateOrganisation(orgId, projectDocuments) {
    const library = await getFactorLibrary();
    const projectResults = [];
    for (const document of projectDocuments) {
      const project = document.data();
      if (project.scope !== "plant_trees") continue;
      const cached = project.piaTreeCarbonImpact;
      const today = now().toISOString().slice(0, 10);
      if (
        cached &&
        project.piaTreeCarbonImpactDirty !== true &&
        cached.factorVersion === library.version &&
        cached.methodology === METHODOLOGY_VERSION &&
        cached.calculationDate === today
      ) {
        projectResults.push(cached);
      } else {
        const result = await calculateProject(document.id, project);
        projectResults.push(result.summary);
      }
    }
    const totals = projectResults.reduce(
      (sum, item) => {
        for (const key of ["estimatedTco2e", "projectedLifetimeTco2e", "remainingProjectedTco2e"]) sum[key] += item[key] || 0;
        for (const key of ["totalPlantings", "eligiblePlantings", "ineligiblePlantings", "dataErrorPlantings", "plantingsAwaitingSurvivalVerification", "provisionalPlantings", "verifiedSurvivingTrees", "assumedSurvivingTrees", "provisionalSurvivingTrees"]) sum[key] += item[key] || 0;
        return sum;
      },
      { estimatedTco2e: 0, projectedLifetimeTco2e: 0, remainingProjectedTco2e: 0, totalPlantings: 0, eligiblePlantings: 0, ineligiblePlantings: 0, dataErrorPlantings: 0, plantingsAwaitingSurvivalVerification: 0, provisionalPlantings: 0, verifiedSurvivingTrees: 0, assumedSurvivingTrees: 0, provisionalSurvivingTrees: 0 },
    );
    const bySpecies = new Map();
    for (const project of projectResults) {
      for (const row of project.species || []) {
        const key = `${normalized(row.species)}|${row.factorId}`;
        const old = bySpecies.get(key) || { ...row, estimatedTco2e: 0, projectedLifetimeTco2e: 0, remainingProjectedTco2e: 0, plantedCount: 0, verifiedSurvivingCount: 0, assumedSurvivingCount: 0, provisionalSurvivingCount: 0, eligiblePlantings: 0, ineligiblePlantings: 0, provisionalPlantings: 0, plantingsAwaitingSurvivalVerification: 0, dataErrorPlantings: 0 };
        for (const field of ["estimatedTco2e", "projectedLifetimeTco2e", "remainingProjectedTco2e", "plantedCount", "verifiedSurvivingCount", "assumedSurvivingCount", "provisionalSurvivingCount", "eligiblePlantings", "ineligiblePlantings", "provisionalPlantings", "plantingsAwaitingSurvivalVerification", "dataErrorPlantings"]) old[field] += row[field] || 0;
        bySpecies.set(key, old);
      }
    }
    const calculationTimestamp = now().toISOString();
    const summary = {
      service: "PIA Tree Carbon Impact",
      model: MODEL_NAME,
      methodology: METHODOLOGY_VERSION,
      factorVersion: library.version,
      factorSource: library.source,
      calculationTimestamp,
      calculationDate: calculationTimestamp.slice(0, 10),
      organisationId: orgId,
      projectCount: projectResults.length,
      ...Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, round(value)])),
      species: [...bySpecies.values()].sort((a, b) => a.species.localeCompare(b.species)),
      disclaimer: "Modelled estimate only. Not a verified carbon credit, measured carbon stock, or claim of permanent carbon removal.",
    };
    const inputFingerprint = projectResults.map((item) => item.calculationId).sort().join("|");
    const calculationId = `${summary.calculationDate}_${crypto.createHash("sha256").update(inputFingerprint).digest("hex").slice(0, 24)}`;
    summary.calculationId = calculationId;
    const snapshotRef = db.collection("organizations").doc(orgId).collection("piaTreeCarbonImpactCalculations").doc(calculationId);
    try {
      await snapshotRef.create({
        ...summary,
        inputs: { projectCalculationIds: projectResults.map((item) => item.calculationId) },
        outputs: { estimatedTco2e: summary.estimatedTco2e, projectedLifetimeTco2e: summary.projectedLifetimeTco2e, remainingProjectedTco2e: summary.remainingProjectedTco2e, bySpecies: summary.species },
      });
    } catch (error) {
      if (error.code !== 6 && error.code !== "already-exists") throw error;
    }
    return { summary, projects: projectResults };
  }

  return { calculateProject, calculateOrganisation, getFactorLibrary };
}

module.exports = {
  MODEL_NAME,
  FACTOR_LIBRARY_VERSION,
  FACTOR_SOURCE,
  CREDITING_PERIOD_YEARS,
  CREDITING_PERIOD_DAYS,
  FACTORS,
  FALLBACK,
  BUNDLED_FACTOR_LIBRARY,
  validateFactorLibrary,
  factorFor,
  createPiaTreeCarbonImpact,
};
