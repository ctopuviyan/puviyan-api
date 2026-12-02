# PIA Tree Carbon Impact (MVP)

PIA reports a modelled time-based estimate. It is not a verified carbon credit, measured carbon stock, or claim of permanent carbon removal.

## Calculation

For each planting, the service matches the confirmed tree name to the versioned factor library. Unknown or unmatched names use `GLOBAL-TREE-FALLBACK-V1`. When available, the service uses the latest reviewer-approved survival count. Until a survival count is verified, it provisionally assumes all recorded planted trees are alive and clearly labels the impact as provisional. An approved `dead`, `missing`, `harvested`, or `removed` observation sets survival to zero. Counts greater than the planted count are reported as data errors and excluded.

`elapsedDays = max(0, (calculationTimestamp - plantingDate) / 86,400,000)`

`progress = min(elapsedDays / (20 × 365.25), 1)`

`assumed surviving count = verified surviving count, if available; otherwise planted count`

`estimated tCO2e = lifetime factor × assumed surviving count × progress`

`projected lifetime tCO2e = lifetime factor × assumed surviving count`

Results are calculated per planting and species, then summed for project and organisation totals. Tree cards show kilograms; project and organisation summaries show tonnes. Future planting dates have zero elapsed progress. Missing planting dates are ineligible. Allocation stops at 100% after 20 years.

## Factor library

The versioned source dataset is [`src/data/pia-tree-carbon-factors.csv`](../src/data/pia-tree-carbon-factors.csv), supplied as `TreePlantingCO2e_IamPuviyanOrg_PIA.csv`. It contains 35 named tree species plus the generic fallback row. Lifetime and annual values are parsed from the source's labelled units; each factor retains its source/basis and confidence notes.

Each factor response includes `originNativeSpecies` (also exposed as the compatibility alias `originStatusIndia`) with the source classification such as `Native`, `Naturalised`, or `Introduced`. The legacy `nativeStatus` summary property is retained with the same classification so existing report consumers continue to work. The factor library version is `PIA-TREE-CARBON-FACTORS-V2`; changing this version forces cached project summaries to recalculate and keeps older snapshots immutable.

The CSV row for *Melia dubia* had “Malabar neem” in its scientific-name column. The service normalizes this one reversed row to common name `Malabar neem`, scientific name `Melia dubia`, and keeps both strings searchable. Kew Plants of the World Online accepts *Melia dubia* as the species name: https://powo.science.kew.org/taxon/578966-1.

## Survival verification

Growth evidence can include `survivingCount` as a non-negative whole number. It becomes the latest verified count only after an organisation reviewer approves that observation. Terminal stages set the count to zero. A newer approved observation without a count does not erase a previously verified count. For seed spots, the count represents living seedlings from the original seed count; for an individual sapling/tree record it is normally zero or one. A count greater than the original planted count is surfaced as a data error rather than rejected or silently capped. Pending survival verification does not block PIA calculations or report generation; estimates use the planted count provisionally and replace it with the approved count when available.

## API and persistence

- `GET /partner-app/projects/:id` includes `project.carbonImpact` and a `carbonImpact` result on each returned tree record.
- `GET /partner-app/tree-species` returns the versioned species catalog, factor values, and origin classification.
- `GET /partner-app/projects/carbon-impact/organisation?orgId=...` returns organisation totals, species breakdowns, and project summaries. Access is scoped by membership/collaboration and department.
- Project snapshots are stored in `partnerProjects/{projectId}/piaTreeCarbonImpactCalculations/{calculationId}` and the current summary is cached on the project document.
- Organisation snapshots are stored in `organizations/{orgId}/piaTreeCarbonImpactCalculations/{calculationId}`.

The service's factor source is the checked-in CSV bundled with the API, not a separately managed Firestore factor collection. Recalculated project and organisation summaries/snapshots persist the factor version and per-species origin classification.

The app labels all values as estimates and shows the disclaimer: “Modelled estimate only. Not a verified carbon credit, measured carbon stock, or claim of permanent carbon removal.” Plantings without verified survival remain visible as pending, not as zero impact.
