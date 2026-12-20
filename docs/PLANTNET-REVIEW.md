# Plant identification review

The camera finder covers 68% of each dimension. For current photos with a target point, the API crops the oriented image to that rectangle before Gemini and preserves the original evidence. Gemini uses a central 68% crop for images without a point, including reference images. Camera preview and photo aspect ratios can differ, so verify the crop on supported devices.

The optional Pl@ntNet review queue is disabled by default. Gemini uncertainty is advisory and not a calibrated confidence score. Low uncertainty with a suggestion and no review flags skips the queue. Other results are queued after evidence is saved. The worker stores candidate names and provider scores for review without changing confirmed species or carbon calculations.

Configure PLANTNET_REVIEW_ENABLED=true and PLANTNET_API_KEY as a secret in the API and worker environments. Set PLANTNET_DAILY_LIMIT to the permitted daily request budget (default 500). Run scripts/process-plantnet-reviews.js as a separate scheduled Cloud Run job with the same partner Firebase and private bucket configuration. No scheduler is provisioned by this code. A job in processing after a crash or failed job needs inspection before a manual retry, since the provider may have billed it.

For the two historical projects run scripts/prepare-plantnet-backfill.js for counts. Add --enqueue to create review jobs. This does not update species. Run the worker only after authorizing photo transfer and checking the provider plan. Review candidates with a qualified person and use the existing species confirmation endpoint to update records and invalidate carbon calculations. Historical photos without a target point cannot be accurately cropped. The Pl@ntNet worker sends the full image in that case.

Pl@ntNet permits one free account per person or legal entity. Do not create extra accounts to bypass quotas. The free allowance resets at midnight UTC. Use the paid plan or approved nonprofit terms if necessary.

To apply independently verified corrections for the two projects, supply a JSON array to
`node scripts/apply-reviewed-plant-species.js reviewed.json`. Each row contains
`projectCode`, `treeId`, `expectedSpecies`, `scientificName`, and `reviewer`.
The default validates current values only. Add `--apply` to write reviewed
changes and mark project carbon calculations dirty. Each change is audited.
The script stops if a current value differs from the expected value. Changes
are per-record transactions, so a failure can leave earlier rows applied.
