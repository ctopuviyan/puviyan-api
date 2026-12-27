const treeQr = require('./tree-qr-labels.service');
const { boundaryStatus: projectBoundaryStatus } = require('./project-boundary-tolerance');
const crypto = require("node:crypto");
const { needsPlantNet, enqueuePlantNet } = require("./plantnet-review.service");
const { geohashForLocation, geohashQueryBounds } = require("geofire-common");
const {
  fail,
  contextFor,
  assertProject,
  text,
  validDate,
} = require("./partner-project-policy");
const {
  id,
  number,
  distance,
  captureMetadata,
  inspectPhoto,
  similar,
  dueAt,
  canReview,
  publicRecord,
} = require("./planting-monitoring-policy");
const { addUtcMonths } = require("./in-app-project-notifications.service");
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
function createPlantingMonitoring({
  db,
  getBucket,
  carbonImpact,
  logger = console,
  now = () => new Date(),
  assess = async () => ({ status: "not_configured" }),
}) {
  const projects = db.collection("partnerProjects"),
    locations = db.collection("partnerPlantingLocations"),
    images = db.collection("partnerPlantingImages"),
    sessions = db.collection("partnerCaptureSessions");
  const stamp = () => now().toISOString();
  const locationId = (projectId, treeId) => `${projectId}_${treeId}`;
  function rejectUnclearPlantPhoto(assessment) {
    if (assessment?.status !== "completed") return;
    const flags = new Set(assessment.flags || []);
    const unclear =
      assessment.visiblePlant !== true ||
      assessment.imageQuality !== "good" ||
      [
        "plant_not_clearly_visible",
        "image_quality_unclear",
        "needs_human_review",
        "selected_target_unclear",
      ].some((flag) => flags.has(flag));
    if (unclear)
      fail(
        422,
        "Gemini could not clearly confirm a plant in this photo. Take a closer, well-lit photo with the plant clearly visible, then submit again.",
      );
  }
  // Partner assignments are scoped to this project only. Recheck the relation
  // inside transactions before accepting a write.
  async function assertPlantingProject(context, projectRef, snapshot, write = false, tx = null) {
    const project = snapshot.exists ? snapshot.data() : null;
    if (!project || context.superAdmin || context.orgId === project.orgId ||
        context.collaborations?.[project.orgId] || !context.orgId) {
      assertProject(context, project, write);
      return;
    }
    const query = projectRef.collection("partners").where("partnerOrgId", "==", context.orgId).limit(20);
    const matches = tx ? await tx.get(query) : await query.get();
    const relations = matches.docs.map(doc => doc.data())
      .filter(r => ["implementation", "supporting", "assurance", "managed_service"].includes(r.partnerType));
    if (!relations.length) fail(403, "This organisation is outside your access.");
    if (write && !relations.some(r => r.access === "write" && ["implementation", "supporting", "managed_service"].includes(r.partnerType))) {
      fail(403, "This partner has view-only access to the project.");
    }
    assertProject({ ...context, collaborations: { ...context.collaborations, [project.orgId]: write ? "write" : "read_only" }, providerCanWrite: true }, project, write);
  }
  async function actor(tx, context, projectRef, write = false, review = false) {
    const [user, project] = await Promise.all([
      tx.get(db.collection("partnerUsers").doc(context.uid)),
      tx.get(projectRef),
    ]);
    const c = contextFor(
      context.uid,
      user.exists ? user.data() : null,
      context.collaborations || {},
    );
    await assertPlantingProject(c, projectRef, project, write, tx);
    if (project.data().scope !== "plant_trees")
      fail(400, "Planting records belong to Plant Trees projects.");
    if (review && !canReview(c))
      fail(403, "An organisation reviewer is required.");
    return { context: c, project: project.data() };
  }
  async function validSession(tx, context, projectId, data, plantingId) {
    if (!data.captureSessionId) return { legacy: true };
    const ref = sessions.doc(id(data.captureSessionId)),
      doc = await tx.get(ref),
      s = doc.data();
    if (
      !doc.exists ||
      s.uid !== context.uid ||
      s.projectId !== projectId ||
      s.plantingId !== (plantingId || null) ||
      s.used ||
      Date.parse(s.expiresAt) <= now().getTime()
    )
      fail(
        409,
        "This capture session expired or was used. Start a new capture.",
      );
    if (
      Date.parse(data.capturedAt) < Date.parse(s.createdAt) - 30000 ||
      Date.parse(data.locationCapturedAt) < Date.parse(s.createdAt) - 30000
    )
      fail(
        400,
        "Take fresh photos and refresh GPS after starting the capture.",
      );
    return { ref, legacy: false };
  }
  function audit(tx, context, projectId, target, action, detail = {}) {
    tx.create(db.collection("partnerPlantingAudit").doc(), {
      actorUid: context.uid,
      orgId: context.orgId,
      projectId,
      target,
      action,
      detail,
      createdAt: stamp(),
    });
  }
  async function storePhotos(
    project,
    projectId,
    treeId,
    obsId,
    photos,
    commit,
    ref,
  ) {
    const paths = [];
    let committed = false;
    try {
      for (const photo of photos) {
        const path = `partner-projects/${project.orgId}/${projectId}/${treeId}/observations/${obsId}/${crypto.randomUUID()}`;
        paths.push(path);
        await getBucket()
          .file(path)
          .save(photo.buffer, {
            resumable: false,
            contentType: photo.contentType,
            metadata: { cacheControl: "private, max-age=604800, immutable" },
          });
      }
      const result = await commit(paths);
      committed = result.created;
      if (!committed)
        for (const path of paths)
          await getBucket().file(path).delete({ ignoreNotFound: true });
      return result;
    } catch (error) {
      // A lost commit acknowledgement must not delete an image referenced by Firestore.
      if (paths.length) {
        try {
          const check = await ref.get();
          committed = check.exists && check.data().storagePath === paths[0];
        } catch (_) {
          logger.error("Planting photo requires reconciliation", { paths });
          throw error;
        }
      }
      if (!committed)
        for (const path of paths)
          await getBucket()
            .file(path)
            .delete({ ignoreNotFound: true })
            .catch(() => logger.error("Orphan planting photo", { path }));
      throw error;
    }
  }
  async function sign(data) {
    const result = publicRecord(data);
    if (data.storagePath)
      [result.photoUrl] = await getBucket()
        .file(data.storagePath)
        .getSignedUrl({
          action: "read",
          expires: now().getTime() + 15 * 60000,
        });
    if (data.contextStoragePath)
      [result.contextPhotoUrl] = await getBucket()
        .file(data.contextStoragePath)
        .getSignedUrl({
          action: "read",
          expires: now().getTime() + 15 * 60000,
        });
    if (data.referenceStoragePath)
      [result.referencePhotoUrl] = await getBucket().file(data.referenceStoragePath)
        .getSignedUrl({ action: "read", expires: now().getTime() + 15 * 60000 });
    if (data.referenceContextStoragePath)
      [result.referenceContextPhotoUrl] = await getBucket().file(data.referenceContextStoragePath)
        .getSignedUrl({ action: "read", expires: now().getTime() + 15 * 60000 });
    return result;
  }
  async function checkedPhotoHashes(tx, photos) {
    const docs = await Promise.all(
      photos.map((p) => tx.get(images.doc(p.sha256))),
    );
    if (docs.some((d) => d.exists))
      fail(
        409,
        "A supplied photo has already been used. Take a new photo rather than registering the same evidence again.",
      );
    if (new Set(photos.map((p) => p.sha256)).size !== photos.length)
      fail(400, "Use different close-up and planting-context photos.");
  }
  function saveHashes(tx, photos, projectId, treeId, obsId) {
    for (const p of photos)
      tx.create(images.doc(p.sha256), {
        projectId,
        treeId,
        observationId: obsId,
        createdAt: stamp(),
      });
  }
  async function requestAssessment(projectId, treeId, obsId, photos, baseline) {
    let assessmentPhotos = photos.map((p, index) => ({
      buffer: p.buffer,
      contentType: p.contentType,
      role: baseline.photoEvidenceMode === "whole_and_leaf_v1"
        ? (index === 0 ? "whole_plant" : "leaf_detail") : undefined,
    }));
    if (baseline.previousStoragePath) {
      try {
        const [prior] = await getBucket()
          .file(baseline.previousStoragePath)
          .download();
        assessmentPhotos = [
          { buffer: prior, contentType: "image/jpeg", reference: true },
          ...assessmentPhotos,
        ];
      } catch (_) {
        baseline.previousImageUnavailable = true;
      }
    }
    try {
      return await assess({
        photos: assessmentPhotos,
        baseline,
        projectId,
        treeId,
        observationId: obsId,
      });
    } catch (_) {
      return {
        status: "unavailable",
        reason: "AI assessment failed; manual review is required.",
      };
    }
  }
  async function saveAssessment(projectId, treeId, obsId, result) {
    // AI is advisory: it can never write approval, growth measurements or planting coordinates.
    const allowed = ["not_configured", "unavailable", "completed"];
    if (!result || !allowed.includes(result.status))
      result = {
        status: "unavailable",
        reason: "Invalid AI response; manual review is required.",
      };
    const safe = {
      status: result.status,
      provider: result.provider || null,
      model: result.model || null,
      identificationUncertainty: result.identificationUncertainty || "unknown",
      summary: String(result.summary || result.reason || "").slice(0, 1500),
      flags: Array.isArray(result.flags)
        ? result.flags.filter((v) => typeof v === "string").slice(0, 20)
        : [],
      speciesSuggestions: Array.isArray(result.speciesSuggestions)
        ? result.speciesSuggestions.slice(0, 1)
        : [],
      familySuggestions: Array.isArray(result.familySuggestions)
        ? result.familySuggestions
            .filter((v) => typeof v === "string")
            .slice(0, 1)
        : [],
      providerDiagnostics: Array.isArray(result.providerDiagnostics)
        ? result.providerDiagnostics
            .filter((v) => typeof v === "string")
            .slice(0, 3)
            .map((v) => v.slice(0, 300))
        : [],
      visiblePlant:
        typeof result.visiblePlant === "boolean" ? result.visiblePlant : null,
      visiblePlantCount:
        Number.isInteger(result.visiblePlantCount) &&
        result.visiblePlantCount >= 0
          ? Math.min(result.visiblePlantCount, 50)
          : null,
      likelyStage:
        typeof result.likelyStage === "string" ? result.likelyStage : null,
      imageQuality:
        typeof result.imageQuality === "string" ? result.imageQuality : null,
      plantIdentityMatch:
        typeof result.plantIdentityMatch === "boolean"
          ? result.plantIdentityMatch
          : null,
      assessedAt: stamp(),
    };
    const treeRef = projects.doc(projectId).collection("trees").doc(treeId);
    await Promise.all([
      treeRef
        .collection("observations")
        .doc(obsId)
        .set({ aiAssessment: safe }, { merge: true }),
      treeRef.set(
        {
          aiAssessment: safe,
          updatedAt: safe.assessedAt,
          ...(obsId === "baseline" && safe.familySuggestions[0]
            ? { plantFamily: safe.familySuggestions[0] }
            : {}),
          ...(obsId === "baseline" && safe.speciesSuggestions[0]
            ? {
                species: safe.speciesSuggestions[0].replace(/\s+\(\d+%\)$/, ""),
                speciesSource: "ai_highest_match",
              }
            : {}),
        },
        { merge: true },
      ),
    ]);
    if (obsId === "baseline" && safe.familySuggestions[0]) {
      const tree = await treeRef.get();
      const location = tree.data() || {};
      const bounds = geohashQueryBounds(
        [location.latitude, location.longitude],
        2,
      );
      const pages = await Promise.all(
        bounds.map(([start, end]) =>
          locations
            .orderBy("geohash")
            .startAt(start)
            .endAt(end)
            .limit(100)
            .get(),
        ),
      );
      const candidates = new Set();
      for (const page of pages) {
        for (const pointDoc of page.docs) {
          const point = pointDoc.data();
          if (
            point.projectId === projectId &&
            point.treeId !== treeId &&
            distance(location, point) <= 2
          )
            candidates.add(point.treeId);
        }
      }
      const matches = [];
      for (const candidateId of candidates) {
        const candidateRef = projects
          .doc(projectId)
          .collection("trees")
          .doc(candidateId);
        const candidate = await candidateRef.get();
        if (
          candidate.exists &&
          candidate.data().plantFamily === safe.familySuggestions[0]
        ) {
          matches.push(candidateRef);
        }
      }
      if (matches.length) {
        const duplicateFlag = "same_location_same_family";
        const refs = [
          treeRef,
          treeRef.collection("observations").doc("baseline"),
          ...matches.flatMap((ref) => [
            ref,
            ref.collection("observations").doc("baseline"),
          ]),
        ];
        await db.runTransaction(async (tx) => {
          const docs = await Promise.all(refs.map((ref) => tx.get(ref)));
          docs.forEach((doc, index) => {
            if (!doc.exists) return;
            tx.set(
              refs[index],
              {
                flags: [
                  ...new Set([...(doc.data().flags || []), duplicateFlag]),
                ],
                sameLocationFamilyMatch: true,
                updatedAt: stamp(),
              },
              { merge: true },
            );
          });
        });
        safe.flags = [...new Set([...safe.flags, duplicateFlag])];
      }
    }
    if (process.env.PLANTNET_REVIEW_ENABLED === "true" && needsPlantNet(safe)) {
      try {
        const observation = await treeRef.collection("observations").doc(obsId).get();
        const data = observation.data() || {};
        if (data.storagePath) await enqueuePlantNet(db, {
          projectId, treeId, observationId: obsId, storagePath: data.storagePath,
          point: data.selectedTargetPoint,
        });
      } catch (_) {
        logger.warn("Could not enqueue plant identification review", { projectId, treeId, obsId });
      }
    }
    return safe;
  }
  return {
    async beginCapture(context, projectId, body = {}) {
      const projectRef = projects.doc(id(projectId)),
        plantingId = body.plantingId == null ? null : id(body.plantingId),
        ref = sessions.doc();
      return db.runTransaction(async (tx) => {
        await actor(tx, context, projectRef, true);
        if (plantingId) {
          const tree = await tx.get(
            projectRef.collection("trees").doc(plantingId),
          );
          if (!tree.exists) fail(404, "Planting not found.");
        }
        const data = {
          uid: context.uid,
          projectId,
          plantingId,
          createdAt: stamp(),
          expiresAt: new Date(now().getTime() + 15 * 60000).toISOString(),
          used: false,
        };
        tx.create(ref, data);
        return { id: ref.id, expiresAt: data.expiresAt };
      });
    },
    async baseline(context, projectId, input, primary, contextPhoto) {
      const projectRef = projects.doc(id(projectId)),
        legacy = input.monitoringVersion !== 2;
      const data = captureMetadata(input, {
        baseline: true,
        legacy,
        now: now().getTime(),
      });
      const ref = projectRef.collection("trees").doc(data.recordId),
        obsRef = ref.collection("observations").doc("baseline");
      const photos = [
        await inspectPhoto(primary),
        ...(contextPhoto ? [await inspectPhoto(contextPhoto)] : []),
      ];
      const fingerprint = sha(
        JSON.stringify(data) + photos.map((p) => p.sha256).join(":"),
      );
      const initial = await projectRef.get();
      await assertPlantingProject(context, projectRef, initial, true);
      if (initial.data().scope !== "plant_trees")
        fail(400, "Choose a Plant Trees project.");
      if (data.photoEvidenceMode === "whole_and_leaf_v1" && !contextPhoto)
        fail(400, "A leaf detail photo is required.");
      const assessmentBaseline = {
        kind: data.kind,
        stage: data.stage,
        species: data.species,
        selectedTargetPoint: data.selectedTargetPoint || null,
        photoEvidenceMode: data.photoEvidenceMode || null,
        leafTargetPoint: data.leafTargetPoint || null,
      };
      const assessment = await requestAssessment(
        projectId,
        ref.id,
        "baseline",
        photos,
        assessmentBaseline,
      );
      rejectUnclearPlantPhoto(assessment);
      const pointId = locationId(projectId, ref.id);
      const result = await storePhotos(
        initial.data(),
        projectId,
        ref.id,
        "baseline",
        photos,
        async (paths) =>
          db.runTransaction(async (tx) => {
            const { project } = await actor(tx, context, projectRef, true),
              existing = await tx.get(ref);
            const boundaryStatus = projectBoundaryStatus(project, data);
            if (boundaryStatus === "outside" && data.locationPolicyVersion === 1 && !data.boundaryOverride)
              fail(409, "This tree is outside the project boundary.");
            if (existing.exists) {
              if (
                existing.data().createdByUid !== context.uid ||
                existing.data().fingerprint !== fingerprint
              )
                fail(409, "This record ID already has different evidence.");
              return { id: ref.id, created: false, saved: true };
            }
            const deleted = await tx.get(db.collection("partnerPlantingDeletions").doc(`${projectId}_${ref.id}`));
            if (deleted.exists) fail(409, "This tree record was permanently deleted. Start a new capture.");
            const session = await validSession(
              tx,
              context,
              projectId,
              data,
              null,
            );
            if (data.eventId) {
              const event = await tx.get(
                projectRef.collection("events").doc(data.eventId),
              );
              if (!event.exists)
                fail(
                  400,
                  "The selected event does not belong to this project.",
                );
            }
            await checkedPhotoHashes(tx, photos);
            const flags = [];
            const validationRemarks = [...data.validationRemarks];
            if (data.accuracyMeters > 20) flags.push("gps_accuracy_over_20m");
            if (data.locationSource === "map_corrected")
              flags.push("phone_gps_unavailable_project_pin_used");
            if (
              data.vegetationCoveragePercent != null &&
              data.vegetationCoveragePercent < 80
            )
              flags.push("low_vegetation_coverage");
            if (boundaryStatus === "outside") {
              flags.push("outside_project_boundary");
              validationRemarks.push("location_outside_project_boundary");
            } else if (boundaryStatus === "unavailable") {
              flags.push("project_boundary_unavailable");
              validationRemarks.push("project_boundary_unavailable");
            }
            if (assessment?.visiblePlant === false) {
              flags.push("ai_plant_not_confirmed");
              validationRemarks.push("ai_did_not_confirm_plant");
            }
            if (assessment?.status !== "completed") {
              flags.push("ai_validation_unavailable");
              validationRemarks.push("ai_validation_unavailable");
            }
            if (session.legacy) flags.push("legacy_capture_without_session");
            if (data.photoSource !== "camera")
              flags.push("gallery_capture_unverified");
            if (data.vegetationCoverageOverride)
              flags.push("low_vegetation_coverage_override");
            const point = {
              projectId,
              treeId: ref.id,
              orgId: project.orgId,
              latitude: data.latitude,
              longitude: data.longitude,
              accuracyMeters: data.accuracyMeters,
              locationSource: data.locationSource,
              perceptualHash: photos[0].perceptualHash,
            };
            if (data.qrTreeCode && data.kind === "seed_spot")
              fail(400, "Tree tags cannot identify a group of seeds.");
            const qrBinding = data.qrTreeCode
              ? await treeQr.checkClaim(tx, projectRef, project, data.qrTreeCode)
              : null;
            const createdAt = stamp();
            const treeSequence = Number.isInteger(project.treeSequence)
              ? project.treeSequence + 1
              : 1;
            const projectPrefix =
              /^(.+[-_]PRJ\d{5})/.exec(project.projectCode || "")?.[1] ||
              projectId;
            const treeCode = data.qrTreeCode || `${projectPrefix}_TRE${String(treeSequence).padStart(7, "0")}`;
            const root = {
              ...data,
              treeCode,
              ...(data.qrTreeCode ? { qrAttachedCode: data.qrTreeCode, qrAttachedAt: createdAt } : {}),
              monitoringVersion: 2,
              orgId: project.orgId,
              departmentId: project.departmentId || null,
              projectId,
              createdByUid: context.uid,
              createdAt,
              updatedAt: createdAt,
              storagePath: paths[0],
              contextStoragePath: paths[1] || null,
              fingerprint,
              perceptualHash: photos[0].perceptualHash,
              verificationStatus: "submitted",
              latestReviewStatus: "pending",
              evidenceState:
                data.kind === "seed_spot"
                  ? "awaiting_germination"
                  : "awaiting_review",
              latestObservationAt: data.capturedAt,
              validationRemarks,
              observationCount: 1,
              nextCheckDueAt: dueAt(data.capturedAt, data.intervalDays),
              growthReminderDueAt: addUtcMonths(data.capturedAt),
              growthReminderStatus: "scheduled",
              revision: 1,
              flags,
            };
            const obs = {
              ...data,
              observationType: "baseline",
              createdAt,
              createdByUid: context.uid,
              storagePath: paths[0],
              contextStoragePath: paths[1] || null,
              fingerprint,
              imageHashes: photos.map((p) => p.sha256),
              perceptualHash: photos[0].perceptualHash,
              flags,
              validationRemarks,
              reviewStatus: "pending",
              revision: 1,
              aiAssessment: { status: "not_configured" },
            };
            if (qrBinding) tx.create(qrBinding, { plantingId: ref.id, treeCode, createdAt });
            tx.create(ref, root);
            tx.create(obsRef, obs);
            tx.set(
              projectRef,
              { ...(qrBinding ? {} : { treeSequence }), piaTreeCarbonImpactDirty: true },
              { merge: true },
            );
            tx.create(locations.doc(pointId), {
              ...point,
              geohash: geohashForLocation([data.latitude, data.longitude]),
              createdAt,
            });
            saveHashes(tx, photos, projectId, ref.id, "baseline");
            if (session.ref)
              tx.update(session.ref, {
                used: true,
                usedAt: createdAt,
                recordId: ref.id,
              });
            audit(tx, context, projectId, ref.id, "planting.created", {
              kind: data.kind,
              flags,
            });
            return { id: ref.id, created: true, saved: true, flags };
          }),
        ref,
      );
      if (result.created)
        result.aiAssessment = await saveAssessment(
          projectId,
          ref.id,
          "baseline",
          assessment,
        );
      return result;
    },
    async deleteTree(context, projectId, treeId, confirmation) {
      // Only organisation/partner admins and platform admins may permanently delete.
      if (!context.canWrite || !context.roles.some(role =>
        ["puviyan_admin", "org_admin", "partner_admin"].includes(role)))
        fail(403, "Only an administrator can delete a tree record.");
      if (confirmation !== "PERMANENTLY_DELETE")
        fail(400, "Confirm permanent deletion.");
      const projectRef = projects.doc(id(projectId));
      const treeRef = projectRef.collection("trees").doc(id(treeId));
      const jobRef = db.collection("partnerPlantingDeletions").doc(`${projectId}_${treeId}`);
      await db.runTransaction(async tx => {
        const project = await tx.get(projectRef);
        await assertPlantingProject(context, projectRef, project, true, tx);
        if (project.data().scope !== "plant_trees") fail(400, "Choose a Plant Trees project.");
        const [tree, job] = await Promise.all([tx.get(treeRef), tx.get(jobRef)]);
        if (job.exists && job.data().status === "deleted") return;
        if (!tree.exists && !job.exists) fail(404, "Planting not found.");
        if (tree.exists) tx.update(treeRef, { deleting: true });
        if (!job.exists) tx.create(jobRef, {
          projectId, treeId, actorUid: context.uid, status: "deleting", createdAt: stamp(),
        });
        tx.set(projectRef, { piaTreeCarbonImpactDirty: true }, { merge: true });
      });
      // Retire printed tags and remove location lookup. Evidence files may be
      // referenced by retake projects, so keep them for those records and audit.
      const bindings = await projectRef.collection("treeQrBindings").where("plantingId", "==", treeId).get();
      const batch = db.batch();
      for (const binding of bindings.docs) batch.set(binding.ref, {
        status: "retired", retiredAt: stamp(), retirementReason: "tree_deleted",
      }, { merge: true });
      batch.delete(locations.doc(locationId(projectId, treeId)));
      await batch.commit();
      await db.recursiveDelete(treeRef);
      await db.runTransaction(async tx => {
        const job = await tx.get(jobRef);
        if (job.data()?.status === "deleted") return;
        tx.set(jobRef, { status: "deleted", deletedAt: stamp() }, { merge: true });
        tx.set(projectRef, { piaTreeCarbonImpactDirty: true }, { merge: true });
        audit(tx, context, projectId, treeId, "planting.deleted", { permanent: true });
      });
      return { success: true };
    },
    async detail(context, projectId, treeId) {
      const projectRef = projects.doc(id(projectId)),
        p = await projectRef.get();
      await assertPlantingProject(context, projectRef, p);
      const ref = projectRef.collection("trees").doc(id(treeId)),
        tree = await ref.get();
      if (!tree.exists) fail(404, "Planting not found.");
      const docs = await ref.collection("observations").limit(500).get();
      const observations = await Promise.all(
        docs.docs.map(async (d) => ({
          id: d.id,
          ...(await sign(d.data())),
          canReview:
            canReview(context) && d.data().createdByUid !== context.uid,
        })),
      );
      if (!observations.length && !tree.data().retakeSource)
        observations.push({
          id: "legacy-baseline",
          ...(await sign(tree.data())),
          observationType: "baseline",
          reviewStatus: "legacy_unreviewed",
          canReview: false,
        });
      const referenceDocs = tree.data().retakeSource
        ? await ref.collection("referenceObservations").limit(500).get() : null;
      const referenceObservations = referenceDocs
        ? await Promise.all(referenceDocs.docs.map(async d => ({id:d.id, ...(await sign(d.data()))}))) : [];
      observations.sort((a, b) =>
        String(a.capturedAt).localeCompare(String(b.capturedAt)),
      );
      const measured = observations.filter(
        (o) =>
          o.reviewStatus === "approved" &&
          o.heightCm != null &&
          ["ruler", "tape"].includes(o.measurementMethod) &&
          o.scaleReferenceVisible,
      );
      const growth =
        measured.length >= 2
          ? {
              heightChangeCm: measured.at(-1).heightCm - measured[0].heightCm,
              from: measured[0].capturedAt,
              to: measured.at(-1).capturedAt,
              basis: "reviewed_user_measurements",
            }
          : null;
      const impact = carbonImpact
        ? await carbonImpact.calculateProject(projectId, p.data(), [{ id: tree.id, ...tree.data() }])
        : null;
      return {
        planting: { id: tree.id, ...(await sign(tree.data())), carbonImpact: impact?.plantings[tree.id] || null },
        observations,
        referenceObservations,
        growth,
        overdue:
          Date.parse(
            tree.data().nextCheckDueAt || dueAt(tree.data().capturedAt, 30),
          ) < now().getTime(),
        canEditTree:
          context.canWrite &&
          (tree.data().createdByUid === context.uid || canReview(context)) &&
          (!context.collaborations?.[p.data().orgId] ||
            (context.providerCanWrite && context.collaborations[p.data().orgId] === "write")),
        canObserve:
          context.canWrite &&
          (!context.collaborations?.[p.data().orgId] ||
            (context.providerCanWrite &&
              context.collaborations[p.data().orgId] === "write")),
        canReview:
          canReview(context) &&
          (!context.collaborations?.[p.data().orgId] ||
            (context.providerCanWrite &&
              context.collaborations[p.data().orgId] === "write")),
        aiConfigured:
          process.env.PLANTING_AI_ENABLED === "true" &&
          !!process.env.GEMINI_API_KEY,
      };
    },
    async observe(context, projectId, treeId, input, primary, contextPhoto) {
      const projectRef = projects.doc(id(projectId)),
        ref = projectRef.collection("trees").doc(id(treeId)),
        initial = await ref.get();
      if (!initial.exists) fail(404, "Planting not found.");
      if (initial.data().deleting) fail(409, "This tree is being deleted.");
      if (input.replaceTreePhotos === true && initial.data().createdByUid !== context.uid && !canReview(context))
        fail(403, "Only the recorder or an organisation reviewer can replace tree photos.");
      const data = captureMetadata(input, {
          tree: initial.data(),
          now: now().getTime(),
        }),
        obsRef = ref.collection("observations").doc(data.recordId),
        photos = [
          await inspectPhoto(primary),
          ...(contextPhoto ? [await inspectPhoto(contextPhoto)] : []),
        ];
      const fingerprint = sha(
        JSON.stringify(data) + (input.replaceTreePhotos === true ? ":replace_tree_photos:" : "") + photos.map((p) => p.sha256).join(":"),
      );
      const p = await projectRef.get();
      await assertPlantingProject(context, projectRef, p, true);
      if (data.photoEvidenceMode === "whole_and_leaf_v1" && !contextPhoto)
        fail(400, "A leaf detail photo is required.");
      if (input.replaceTreePhotos === true && initial.data().kind !== "seed_spot" &&
          (data.photoEvidenceMode !== "whole_and_leaf_v1" || !contextPhoto))
        fail(400, "Whole plant and leaf photos are required for a tree photo retake.");
      const assessmentBaseline = {
        kind: initial.data().kind || "tree",
        stage: data.stage,
        species: initial.data().species,
        previousStoragePath: initial.data().storagePath || initial.data().referenceStoragePath,
        selectedTargetPoint: data.selectedTargetPoint || null,
        photoEvidenceMode: data.photoEvidenceMode || null,
        leafTargetPoint: data.leafTargetPoint || null,
      };
      const assessment = await requestAssessment(
        projectId,
        ref.id,
        obsRef.id,
        photos,
        assessmentBaseline,
      );
      rejectUnclearPlantPhoto(assessment);
      const latestFamily = assessment?.familySuggestions?.[0];
      const registeredFamily = initial.data().plantFamily;
      if (latestFamily && registeredFamily) {
        const familyMatches = latestFamily === registeredFamily;
        assessment.plantIdentityMatch =
          familyMatches && distance(data, initial.data()) <= 25;
        if (!familyMatches) {
          assessment.flags = [
            ...new Set([...(assessment.flags || []), "plant_family_mismatch"]),
          ];
        }
      }
      const result = await storePhotos(
        p.data(),
        projectId,
        ref.id,
        obsRef.id,
        photos,
        async (paths) =>
          db.runTransaction(async (tx) => {
            const { project } = await actor(tx, context, projectRef, true);
            const boundaryStatus = projectBoundaryStatus(project, data);
            if (boundaryStatus === "outside" && data.locationPolicyVersion === 1 && !data.boundaryOverride)
              fail(409, "This tree is outside the project boundary.");
            const [current, existing] = await Promise.all([
              tx.get(ref),
              tx.get(obsRef),
            ]);
            if (!current.exists) fail(404, "Planting not found.");
            if (current.data().deleting) fail(409, "This tree is being deleted.");
            if (existing.exists) {
              if (
                existing.data().createdByUid !== context.uid ||
                existing.data().fingerprint !== fingerprint
              )
                fail(
                  409,
                  "This observation ID already has different evidence.",
                );
              return { id: obsRef.id, created: false, saved: true };
            }
            const session = await validSession(
                tx,
                context,
                projectId,
                data,
                ref.id,
              ),
              tree = current.data();
            if (input.replaceTreePhotos === true &&
                tree.createdByUid !== context.uid && !canReview(context))
              fail(403, "Only the recorder or an organisation reviewer can replace tree photos.");
            if (
              Date.parse(data.capturedAt) <=
              Date.parse(tree.latestObservationAt || tree.capturedAt)
            )
              fail(
                409,
                "A growth observation must be newer than the existing photos.",
              );
            const displacement = distance(data, tree);
            await checkedPhotoHashes(tx, photos);
            const flags = [];
            const validationRemarks = [...data.validationRemarks];
            if (data.accuracyMeters > 20) flags.push("gps_accuracy_over_20m");
            if (data.locationSource === "map_corrected")
              flags.push("phone_gps_unavailable_project_pin_used");
            if (
              data.vegetationCoveragePercent != null &&
              data.vegetationCoveragePercent < 80
            )
              flags.push("low_vegetation_coverage");
            if (boundaryStatus === "outside") {
              flags.push("outside_project_boundary");
              validationRemarks.push("location_outside_project_boundary");
            } else if (boundaryStatus === "unavailable") {
              flags.push("project_boundary_unavailable");
              validationRemarks.push("project_boundary_unavailable");
            }
            if (assessment?.visiblePlant === false) {
              flags.push("ai_plant_not_confirmed");
              validationRemarks.push("ai_did_not_confirm_plant");
            }
            if (assessment?.status !== "completed") {
              flags.push("ai_validation_unavailable");
              validationRemarks.push("ai_validation_unavailable");
            }
            const plantedCount =
              tree.kind === "seed_spot" ? Number(tree.seedCount || 0) : 1;
            if (
              data.survivingCount != null &&
              data.survivingCount > plantedCount
            )
              flags.push("surviving_count_exceeds_planted");
            if (data.photoSource !== "camera")
              flags.push("gallery_capture_unverified");
            if (data.vegetationCoverageOverride)
              flags.push("low_vegetation_coverage_override");
            if (displacement > 25) flags.push("location_displacement_over_25m");
            if (displacement > 5 || data.accuracyMeters > 5)
              flags.push("location_match_uncertain");
            if (similar(photos[0].perceptualHash, tree.perceptualHash))
              flags.push("visually_similar_previous_photo");
            if (data.heightCm != null && data.measurementMethod === "estimated")
              flags.push("height_is_estimated");
            const createdAt = stamp();
            tx.create(obsRef, {
              ...data,
              observationType: input.replaceTreePhotos === true ? "photo_retake" : "follow_up",
              ...(input.replaceTreePhotos === true ? {
                replacedPhotoEvidence: {
                  storagePath: tree.storagePath || null,
                  contextStoragePath: tree.contextStoragePath || null,
                  capturedAt: tree.capturedAt || null,
                },
              } : {}),
              createdByUid: context.uid,
              createdAt,
              storagePath: paths[0],
              contextStoragePath: paths[1] || null,
              fingerprint,
              imageHashes: photos.map((p) => p.sha256),
              perceptualHash: photos[0].perceptualHash,
              flags,
              validationRemarks,
              reviewStatus: "pending",
              revision: 1,
              aiAssessment: { status: "not_configured" },
            });
            tx.update(ref, {
              ...(input.replaceTreePhotos === true ? {
                storagePath: paths[0], contextStoragePath: paths[1] || null,
                perceptualHash: photos[0].perceptualHash,
                photoEvidenceMode: data.photoEvidenceMode || null,
                photoRetakenAt: data.capturedAt, photoRetakenByUid: context.uid,
                ...(tree.retakeSource ? { retakeStatus: "captured" } : {}),
              } : {}),
              ...(tree.retakeSource && !tree.storagePath ? {
                storagePath: paths[0], contextStoragePath: paths[1] || null,
                perceptualHash: photos[0].perceptualHash, capturedAt: data.capturedAt,
                retakeStatus: "captured",
              } : {}),
              ...(input.replaceTreePhotos === true ? {} : {
              flags: [...new Set([...(tree.flags || []).filter(f => !["outside_project_boundary", "gps_accuracy_over_20m"].includes(f)),
                ...flags.filter(f => ["outside_project_boundary", "gps_accuracy_over_20m"].includes(f))])],
              validationRemarks: [...new Set([...(tree.validationRemarks || []).filter(f => !["location_outside_project_boundary", "gps_accuracy_over_20m"].includes(f)),
                ...validationRemarks.filter(f => ["location_outside_project_boundary", "gps_accuracy_over_20m"].includes(f))])],
              latestObservationAt: data.capturedAt,
              latestReviewStatus: "pending",
              growthReminderDueAt: addUtcMonths(data.capturedAt),
              growthReminderStatus: "scheduled",
              growthReminderSentAt: null,
              }),
              updatedAt: createdAt,
              observationCount: (tree.observationCount || 1) + 1,
              revision: (tree.revision || 1) + 1,
            });
            saveHashes(tx, photos, projectId, ref.id, obsRef.id);
            tx.update(session.ref, {
              used: true,
              usedAt: createdAt,
              recordId: obsRef.id,
            });
            audit(tx, context, projectId, obsRef.id,
              input.replaceTreePhotos === true ? "planting.photos.retaken" : "observation.created", {
              treeId: ref.id,
              flags,
            });
            return { id: obsRef.id, created: true, saved: true, flags };
          }),
        obsRef,
      );
      if (result.created)
        result.aiAssessment = await saveAssessment(
          projectId,
          ref.id,
          obsRef.id,
          assessment,
        );
      return result;
    },
    async review(context, projectId, treeId, obsId, body) {
      if (!["approved", "rejected", "more_evidence"].includes(body.decision))
        fail(400, "Choose approve, reject or request more evidence.");
      if (!Number.isInteger(body.version) || body.version < 1)
        fail(400, "An observation version is required.");
      const note = body.note ? text(body.note, "Review note", 1500) : "";
      const projectRef = projects.doc(id(projectId)),
        ref = projectRef.collection("trees").doc(id(treeId)),
        obsRef = ref.collection("observations").doc(id(obsId));
      return db.runTransaction(async (tx) => {
        await actor(tx, context, projectRef, true, true);
        const [tree, obs] = await Promise.all([tx.get(ref), tx.get(obsRef)]);
        if (!tree.exists || !obs.exists) fail(404, "Observation not found.");
        if (tree.data().deleting) fail(409, "This tree is being deleted.");
        const old = obs.data();
        if (old.createdByUid === context.uid)
          fail(403, "Another organisation reviewer must assess your evidence.");
        if (old.revision !== body.version)
          fail(409, "This observation changed. Refresh before reviewing.");
        if (old.reviewStatus !== "pending")
          fail(409, "This observation has already been reviewed.");
        if (
          (body.decision !== "approved" ||
            old.flags?.length ||
            old.aiAssessment?.flags?.length) &&
          !note
        )
          fail(
            400,
            "Add a note explaining the review decision and any flagged evidence.",
          );
        const reviewedAt = stamp();
        const manualOverrideReason =
          body.decision === "approved" &&
          old.flags?.includes("same_location_same_family")
            ? "same_location_same_family"
            : null;
        tx.update(obsRef, {
          reviewStatus: body.decision,
          reviewNote: note,
          reviewedBy: context.uid,
          reviewedAt,
          ...(manualOverrideReason
            ? {
                manualOverrideReason,
                manualOverrideAt: reviewedAt,
                manualOverrideByUid: context.uid,
              }
            : {}),
          revision: old.revision + 1,
        });
        if (old.observationType === "photo_retake") {
          tx.create(obsRef.collection("reviews").doc(), {
            decision: body.decision, note, reviewedBy: context.uid, reviewedAt, manualOverrideReason,
          });
          audit(tx, context, projectId, obsId, "observation.reviewed", {
            treeId, decision: body.decision, note, manualOverrideReason,
          });
          return { success: true, reviewStatus: body.decision };
        }
        tx.update(ref, {
          updatedAt: reviewedAt,
          latestReviewStatus: body.decision,
          ...(manualOverrideReason
            ? {
                manualOverride: {
                  reason: manualOverrideReason,
                  reviewedAt,
                  reviewedByUid: context.uid,
                  note,
                },
              }
            : {}),
        });
        if (body.decision === "approved") {
          const terminal = ["dead", "missing", "harvested", "removed"].includes(
            old.stage,
          );
          const previousSurvivalAt = tree.data().latestVerifiedSurvivalAt;
          if (
            (terminal || old.survivingCount != null) &&
            (!previousSurvivalAt ||
              Date.parse(old.capturedAt) >= Date.parse(previousSurvivalAt))
          ) {
            tx.update(ref, {
              latestVerifiedStage: old.stage,
              latestVerifiedSurvivalAt: old.capturedAt,
              latestVerifiedSurvivalObservationId: obsId,
              latestVerifiedSurvivalReviewedAt: reviewedAt,
              latestVerifiedSurvivalReviewedByUid: context.uid,
              latestVerifiedSurvivingCount: terminal
                ? 0
                : (old.survivingCount ?? null),
            });
          }
          tx.set(
            projectRef,
            { piaTreeCarbonImpactDirty: true },
            { merge: true },
          );
        }
        const last = tree.data().lastApprovedObservationAt;
        if (
          body.decision === "approved" &&
          (!last || Date.parse(old.capturedAt) > Date.parse(last))
        ) {
          const evidenceState =
            tree.data().kind === "seed_spot" &&
            ["sown", "not_germinated"].includes(old.stage)
              ? "awaiting_germination"
              : old.observationType === "baseline"
                ? "planting_evidence_reviewed"
                : "growth_evidence_reviewed";
          tx.update(ref, {
            lastApprovedObservationAt: old.capturedAt,
            reviewedStage: old.stage,
            evidenceState,
            verificationStatus:
              old.observationType === "baseline"
                ? "verified"
                : "growth_verified",
            nextCheckDueAt: dueAt(
              old.capturedAt,
              tree.data().intervalDays || 30,
            ),
            revision: (tree.data().revision || 1) + 1,
          });
        }
        tx.create(obsRef.collection("reviews").doc(), {
          decision: body.decision,
          note,
          reviewedBy: context.uid,
          reviewedAt,
          manualOverrideReason,
        });
        audit(tx, context, projectId, obsId, "observation.reviewed", {
          treeId,
          decision: body.decision,
          note,
          manualOverrideReason,
        });
        return { success: true, reviewStatus: body.decision };
      });
    },
    async attachQr(context, projectId, treeId, body = {}) {
      const projectRef = projects.doc(id(projectId));
      const treeRef = projectRef.collection("trees").doc(id(treeId));
      const code = body.treeCode;
      return db.runTransaction(async tx => {
        const { project } = await actor(tx, context, projectRef, true);
        const treeDoc = await tx.get(treeRef);
        if (!treeDoc.exists) fail(404, "Planting not found.");
        if (treeDoc.data().deleting) fail(409, "This tree is being deleted.");
        const tree = treeDoc.data();
        if (tree.kind === "seed_spot") fail(400, "Tree tags require an individual tree.");
        const activeTag = treeQr.activeTag(tree);
        if (activeTag === code) return { success: true };
        if (activeTag && body.replace !== true)
          fail(409, "Confirm replacement of the current QR tag.");
        const binding = await treeQr.checkClaim(tx, projectRef, project, code);
        const previous = activeTag || tree.treeCode;
        const previousRef = previous ? projectRef.collection("treeQrBindings").doc(previous) : null;
        if (previousRef) await tx.get(previousRef);
        const timestamp = stamp();
        if (previousRef) tx.set(previousRef, { plantingId: treeId, status: "retired", retiredAt: timestamp }, { merge: true });
        tx.create(binding, { plantingId: treeId, treeCode: code, status: "active", createdAt: timestamp });
        tx.update(treeRef, { qrAttachedCode: code, legacyQrCodes: [], qrAttachedAt: timestamp, revision: (tree.revision || 1) + 1 });
        audit(tx, context, projectId, treeId, "planting.qr.attached", { treeCode: code, previousCode: previous || null });
        return { success: true };
      });
    },
    async schedule(context, projectId, treeId, body) {
      number(body.intervalDays, "monitoring interval", 1, 365);
      if (
        !Number.isInteger(body.intervalDays) ||
        !Number.isInteger(body.version)
      )
        fail(400, "Use whole days and a current version.");
      const projectRef = projects.doc(id(projectId)),
        ref = projectRef.collection("trees").doc(id(treeId));
      return db.runTransaction(async (tx) => {
        await actor(tx, context, projectRef, true);
        const doc = await tx.get(ref);
        if (!doc.exists) fail(404, "Planting not found.");
        const d = doc.data();
        if (d.deleting) fail(409, "This tree is being deleted.");
        if (d.createdByUid !== context.uid && !canReview(context))
          fail(
            403,
            "Only the recorder or an organisation reviewer can change the schedule.",
          );
        if ((d.revision || 1) !== body.version)
          fail(409, "This planting changed. Refresh first.");
        tx.update(ref, {
          intervalDays: body.intervalDays,
          nextCheckDueAt: dueAt(
            d.lastApprovedObservationAt || d.capturedAt,
            body.intervalDays,
          ),
          revision: (d.revision || 1) + 1,
        });
        audit(tx, context, projectId, treeId, "planting.schedule.updated", {
          intervalDays: body.intervalDays,
        });
        return { success: true };
      });
    },
    async confirmSpecies(context, projectId, treeId, body = {}) {
      const suggestion = text(
        body.speciesSuggestion,
        "Species suggestion",
        150,
      );
      const projectRef = projects.doc(id(projectId));
      const ref = projectRef.collection("trees").doc(id(treeId));
      return db.runTransaction(async (tx) => {
        await actor(tx, context, projectRef, true);
        const doc = await tx.get(ref);
        if (!doc.exists) fail(404, "Planting not found.");
        const tree = doc.data();
        if (tree.deleting) fail(409, "This tree is being deleted.");
        if (tree.createdByUid !== context.uid && !canReview(context))
          fail(
            403,
            "Only the recorder or an organisation reviewer can confirm species.",
          );
        const species = suggestion.replace(/\s+\(\d+%\)$/, "");
        const suggestions = tree.aiAssessment?.speciesSuggestions || [];
        const source = suggestions.includes(suggestion)
          ? "ai_highest_match"
          : "manual_override";
        tx.update(ref, {
          species,
          speciesSource: source,
          speciesConfirmedAt: stamp(),
          speciesConfirmedByUid: context.uid,
          revision: (tree.revision || 1) + 1,
        });
        tx.set(projectRef, { piaTreeCarbonImpactDirty: true }, { merge: true });
        audit(tx, context, projectId, treeId, "planting.species.confirmed", {
          species,
          source,
        });
        return { success: true, species };
      });
    },
    async nearby(context, projectId, query) {
      const projectRef = projects.doc(id(projectId)), p = await projectRef.get();
      await assertPlantingProject(context, projectRef, p);
      const point = {
          latitude: number(Number(query.latitude), "latitude", -90, 90),
          longitude: number(Number(query.longitude), "longitude", -180, 180),
        },
        radius = number(
          Number(query.radiusMeters || 100),
          "search radius",
          1,
          1000,
        );
      const bounds = geohashQueryBounds(
          [point.latitude, point.longitude],
          radius,
        ),
        docs = await Promise.all(
          bounds.map(([start, end]) =>
            locations
              .orderBy("geohash")
              .startAt(start)
              .endAt(end)
              .limit(501)
              .get(),
          ),
        );
      if (docs.some((s) => s.docs.length > 500))
        fail(422, "Too many locations in this area. Narrow the search radius.");
      const unique = new Map();
      for (const s of docs)
        for (const d of s.docs) {
          const value = d.data();
          if (
            value.projectId === projectId &&
            value.orgId === p.data().orgId &&
            distance(point, value) <= radius
          )
            unique.set(value.treeId, {
              id: value.treeId,
              distanceMeters: Math.round(distance(point, value)),
              latitude: value.latitude,
              longitude: value.longitude,
            });
        }
      return {
        plantings: [...unique.values()].sort(
          (a, b) => a.distanceMeters - b.distanceMeters,
        ),
        radiusMeters: radius,
      };
    },
    async remote(context, projectId, body, photo) {
      const projectRef = projects.doc(id(projectId));
      id(body.recordId);
      if (!["satellite", "drone", "fixed_camera"].includes(body.source))
        fail(400, "Choose satellite, drone or fixed-camera imagery.");
      const capturedAt = validDate(body.capturedAt, "Source capture time");
      if (Date.parse(capturedAt) > now().getTime() + 5 * 60000)
        fail(400, "Source images cannot be dated in the future.");
      const p = await projectRef.get();
      await assertPlantingProject(context, projectRef, p, true);
      const project = p.data();
      let bbox = body.bbox;
      if (bbox == null && body.source === "drone") {
        const boundary = project.boundary;
        const vertices = Array.isArray(boundary?.vertices)
          ? boundary.vertices
          : [];
        if (vertices.length > 0) {
          const latitudes = vertices.map((point) => point.latitude);
          const longitudes = vertices.map((point) => point.longitude);
          bbox = [
            Math.min(...longitudes),
            Math.min(...latitudes),
            Math.max(...longitudes),
            Math.max(...latitudes),
          ];
        } else if (boundary?.center && Number.isFinite(boundary.radiusMeters)) {
          const latitude = boundary.center.latitude;
          const longitude = boundary.center.longitude;
          const latDelta = boundary.radiusMeters / 111320;
          const lngDelta =
            boundary.radiusMeters /
            (111320 *
              Math.max(0.01, Math.abs(Math.cos((latitude * Math.PI) / 180))));
          bbox = [
            longitude - lngDelta,
            latitude - latDelta,
            longitude + lngDelta,
            latitude + latDelta,
          ];
        }
      }
      if (!Array.isArray(bbox) || bbox.length !== 4)
        fail(400, "Supply a geographic footprint [west, south, east, north].");
      number(bbox[0], "west longitude", -180, 180);
      number(bbox[2], "east longitude", -180, 180);
      number(bbox[1], "south latitude", -90, 90);
      number(bbox[3], "north latitude", -90, 90);
      if (bbox[0] === bbox[2] || bbox[1] >= bbox[3])
        fail(400, "Use a valid image footprint.");
      const resolutionMeters =
        body.resolutionMeters == null
          ? null
          : number(body.resolutionMeters, "image resolution", 0.001, 1000);
      if (body.source === "satellite" && resolutionMeters == null)
        fail(400, "Satellite imagery must include its source resolution.");
      const sourceName = text(
          body.sourceName,
          "Image provider or camera name",
          150,
        ),
        notes = body.notes ? text(body.notes, "Notes", 1500) : "",
        caption = body.caption ? text(body.caption, "Caption", 500) : "",
        stage = body.stage ?? body.verificationStage ?? null;
      if (
        stage != null &&
        (body.source !== "drone" ||
          !["baseline", "progress", "after_work"].includes(stage))
      )
        fail(
          400,
          "Choose Baseline, Progress or After work for the drone survey stage.",
        );
      const inspected = await inspectPhoto(photo),
        ref = projectRef.collection("remoteEvidence").doc(body.recordId);
      const fingerprint = sha(
        JSON.stringify({
          source: body.source,
          capturedAt,
          bbox,
          resolutionMeters,
          sourceName,
          notes,
          caption,
          stage,
        }) + inspected.sha256,
      );
      return storePhotos(
        project,
        projectId,
        "remote",
        ref.id,
        [inspected],
        async (paths) =>
          db.runTransaction(async (tx) => {
            await actor(tx, context, projectRef, true);
            const old = await tx.get(ref);
            if (old.exists) {
              if (
                old.data().createdByUid !== context.uid ||
                old.data().fingerprint !== fingerprint
              )
                fail(409, "This remote record has different evidence.");
              return { id: ref.id, created: false, saved: true };
            }
            await checkedPhotoHashes(tx, [inspected]);
            tx.create(ref, {
              source: body.source,
              sourceName,
              ...(stage ? { stage } : {}),
              capturedAt,
              bbox,
              resolutionMeters,
              notes,
              caption,
              storagePath: paths[0],
              fingerprint,
              createdByUid: context.uid,
              createdAt: stamp(),
              evidenceLevel: "site_context_only",
              provenance: "uploader_reported",
              reviewStatus: "not_individual_plant_verification",
            });
            saveHashes(tx, [inspected], projectId, "remote", ref.id);
            audit(tx, context, projectId, ref.id, "remote.imagery.uploaded", {
              source: body.source,
            });
            return { id: ref.id, created: true, saved: true };
          }),
        ref,
      );
    },
    async remoteList(context, projectId) {
      const projectRef = projects.doc(id(projectId)),
        p = await projectRef.get();
      await assertPlantingProject(context, projectRef, p);
      const docs = await projectRef
        .collection("remoteEvidence")
        .limit(500)
        .get();
      return {
        imagery: await Promise.all(
          docs.docs.map(async (d) => ({ id: d.id, ...(await sign(d.data())) })),
        ),
        note: "Site imagery provides context; it does not verify individual seed or sapling growth.",
      };
    },
  };
}
module.exports = { createPlantingMonitoring };
