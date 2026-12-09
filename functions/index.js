const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const { onSchedule } = require("firebase-functions/v2/scheduler");

initializeApp();
const db = getFirestore();
const REGION = "asia-south1";
const ENFORCE_APP_CHECK = process.env.ENFORCE_APP_CHECK === "true";
const TERMINAL = new Set(["COMPLETED", "CANCELLED", "EXPIRED"]);
const TRANSITIONS = {
  ACCEPTED: ["WORKER_ON_THE_WAY"],
  WORKER_ON_THE_WAY: ["ARRIVED"],
  ARRIVED: ["IN_PROGRESS"],
  IN_PROGRESS: ["COMPLETED"]
};

function requireAuth(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Please sign in to continue.");
  return request.auth.uid;
}
function requireAdmin(request) {
  const uid = requireAuth(request);
  if (request.auth.token.admin !== true) throw new HttpsError("permission-denied", "Administrator access is required.");
  return uid;
}
function validId(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,150}$/.test(value)) {
    throw new HttpsError("invalid-argument", "A valid " + label + " is required.");
  }
  return value;
}
function distanceKm(aLat, aLng, bLat, bLng) {
  const rad = (n) => n * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

async function isServiceEnabled(serviceId) {
  const settings = await db.collection("settings").doc("serviceCatalogue").get();
  return !(settings.exists && (settings.data().disabledServiceIds || []).includes(serviceId));
}

function isWithinServiceArea(order, worker) {
  const hasCustomerLocation = Number.isFinite(order.latitude) && Number.isFinite(order.longitude);
  const hasWorkerLocation = Number.isFinite(worker.latitude) && Number.isFinite(worker.longitude);
  const radius = Math.min(Math.max(Number(worker.serviceRadiusKm || 25), 1), 100);
  if (hasCustomerLocation && hasWorkerLocation) {
    return distanceKm(order.latitude, order.longitude, worker.latitude, worker.longitude) <= radius;
  }
  const customerArea = String(order.area || "").toLowerCase().trim();
  const areas = Array.isArray(worker.serviceAreas) ? worker.serviceAreas : [];
  if (!customerArea || !areas.length) return false;
  return areas.some((area) => {
    const normalized = String(area || "").toLowerCase().trim();
    return normalized && (customerArea.includes(normalized) || normalized.includes(customerArea));
  });
}

async function populateWorkerInbox(workerId, worker) {
  const serviceIds = (worker.serviceIds || []).slice(0, 10);
  let batch = db.batch();
  let writes = 0;
  for (const serviceId of serviceIds) {
    if (!(await isServiceEnabled(serviceId))) continue;
    const pendingQuery = db.collection("orders")
      .where("status", "==", "SEARCHING")
      .where("serviceId", "==", serviceId);
    let cursor = null;
    while (true) {
      let pageQuery = pendingQuery.limit(400);
      if (cursor) pageQuery = pageQuery.startAfter(cursor);
      const page = await pageQuery.get();
      if (page.empty) break;
      for (const orderDoc of page.docs) {
        const order = orderDoc.data();
        if ((order.excludedWorkerIds || []).includes(workerId)) continue;
        if (!isWithinServiceArea(order, worker)) continue;
        const inboxRef = db.collection("workerInbox").doc(workerId).collection("orders").doc(orderDoc.id);
        batch.set(inboxRef, {
          orderId: orderDoc.id, serviceId, service: order.service,
          area: order.area || "", description: order.description || "",
          createdAt: FieldValue.serverTimestamp(), searchVersion: Number(order.searchVersion || 1)
        });
        writes++;
        if (writes === 450) {
          await batch.commit();
          batch = db.batch();
          writes = 0;
        }
      }
      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
  }
  if (writes) await batch.commit();
}

async function clearWorkerInbox(orderId) {
  const pending = await db.collectionGroup("orders").where("orderId", "==", orderId).get();
  for (let i = 0; i < pending.docs.length; i += 450) {
    const batch = db.batch();
    pending.docs.slice(i, i + 450).forEach((item) => batch.delete(item.ref));
    await batch.commit();
  }
}

exports.acceptServiceRequest = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  const workerId = requireAuth(request);
  const orderId = validId(request.data?.orderId, "order ID");
  const orderRef = db.collection("orders").doc(orderId);
  const workerRef = db.collection("workers").doc(workerId);
  const inboxRef = db.collection("workerInbox").doc(workerId).collection("orders").doc(orderId);
  const settingsRef = db.collection("settings").doc("serviceCatalogue");
  const result = await db.runTransaction(async (tx) => {
    const [orderSnap, workerSnap, inboxSnap, settingsSnap] = await Promise.all([
      tx.get(orderRef), tx.get(workerRef), tx.get(inboxRef), tx.get(settingsRef)
    ]);
    if (!orderSnap.exists) throw new HttpsError("not-found", "This service request no longer exists.");
    if (!workerSnap.exists) throw new HttpsError("failed-precondition", "Complete your professional profile first.");
    const order = orderSnap.data(), worker = workerSnap.data();
    if (order.status !== "SEARCHING" || order.workerId) {
      return { accepted: false, reason: "ALREADY_ASSIGNED", message: "Another professional has already accepted this request." };
    }
    if (!inboxSnap.exists) throw new HttpsError("permission-denied", "This request is not in your current professional inbox.");
    const disabledIds = settingsSnap.exists && Array.isArray(settingsSnap.data().disabledServiceIds)
      ? settingsSnap.data().disabledServiceIds : [];
    if (disabledIds.includes(order.serviceId)) throw new HttpsError("failed-precondition", "This service is temporarily unavailable.");
    if ((order.excludedWorkerIds || []).includes(workerId)) {
      throw new HttpsError("permission-denied", "You have already rejected or released this request.");
    }
    if (worker.status !== "APPROVED" || worker.isActive !== true || worker.isAvailable !== true) {
      throw new HttpsError("permission-denied", "Your professional account is not approved and available.");
    }
    if (!(worker.serviceIds || []).includes(order.serviceId)) {
      throw new HttpsError("permission-denied", "This request is outside your selected services.");
    }
    if (!isWithinServiceArea(order, worker)) {
      throw new HttpsError("permission-denied", "This request is outside your configured service area.");
    }
    const activeJobs = await tx.get(db.collection("orders").where("workerId", "==", workerId).where("status", "in", ["ACCEPTED", "WORKER_ON_THE_WAY", "ARRIVED", "IN_PROGRESS"]).limit(1));
    if (!activeJobs.empty) throw new HttpsError("failed-precondition", "Complete or release your current job before accepting another request.");
    tx.update(orderRef, {
      workerId, workerName: worker.name || "Approved professional",
      workerPhone: worker.phone || "", workerPhoto: worker.photoURL || "",
      workerRating: Number(worker.ratingAverage || 0),
      status: "ACCEPTED", acceptedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      assignmentHistory: FieldValue.arrayUnion({ workerId, action: "ACCEPTED", at: Timestamp.now() })
    });
    tx.update(workerRef, { isAvailable: false, updatedAt: FieldValue.serverTimestamp() });
    tx.delete(db.collection("workerInbox").doc(workerId).collection("orders").doc(orderId));
    return { accepted: true, message: "Request accepted. Customer details are now available." };
  });
  if (result.accepted) await clearWorkerInbox(orderId);
  return result;
});

exports.rejectServiceRequest = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  const workerId = requireAuth(request);
  const orderId = validId(request.data?.orderId, "order ID");
  const orderRef = db.collection("orders").doc(orderId);
  const workerRef = db.collection("workers").doc(workerId);
  const inboxRef = db.collection("workerInbox").doc(workerId).collection("orders").doc(orderId);
  await db.runTransaction(async (tx) => {
    const [workerSnap, orderSnap, inboxSnap] = await Promise.all([
      tx.get(workerRef), tx.get(orderRef), tx.get(inboxRef)
    ]);
    if (!workerSnap.exists || workerSnap.data().status !== "APPROVED" ||
        workerSnap.data().isActive !== true || workerSnap.data().isAvailable !== true) {
      throw new HttpsError("permission-denied", "Only available approved professionals can reject a request.");
    }
    if (!inboxSnap.exists) throw new HttpsError("not-found", "This request is no longer in your inbox.");
    if (orderSnap.exists && orderSnap.data().status === "SEARCHING" && !orderSnap.data().workerId) {
      tx.update(orderRef, { excludedWorkerIds: FieldValue.arrayUnion(workerId), updatedAt: FieldValue.serverTimestamp() });
    }
    tx.delete(inboxRef);
  });
  return { success: true };
});

exports.updateServiceStatus = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  const workerId = requireAuth(request);
  const orderId = validId(request.data?.orderId, "order ID");
  const nextStatus = request.data?.status;
  const completionPhotoPath = request.data?.completionPhotoPath || null;
  if (!Object.prototype.hasOwnProperty.call(TRANSITIONS, nextStatus) && nextStatus !== "COMPLETED") {
    throw new HttpsError("invalid-argument", "Unsupported service status.");
  }
  if (completionPhotoPath && (nextStatus !== "COMPLETED" ||
      typeof completionPhotoPath !== "string" ||
      !new RegExp("^completion-photos/" + workerId + "/" + orderId + "/[A-Za-z0-9._-]{1,180}$").test(completionPhotoPath))) {
    throw new HttpsError("invalid-argument", "Invalid completion photo reference.");
  }
  if (completionPhotoPath) {
    const [exists] = await getStorage().bucket().file(completionPhotoPath).exists();
    if (!exists) throw new HttpsError("not-found", "The completion photo upload was not found.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const workerRef = db.collection("workers").doc(workerId);
  const result = await db.runTransaction(async (tx) => {
    const [snap, workerSnap] = await Promise.all([tx.get(orderRef), tx.get(workerRef)]);
    if (!snap.exists) throw new HttpsError("not-found", "Service request not found.");
    if (!workerSnap.exists || workerSnap.data().status !== "APPROVED" || workerSnap.data().isActive !== true) {
      throw new HttpsError("permission-denied", "Only active, approved professionals can update an assigned request.");
    }
    const order = snap.data();
    if (order.workerId !== workerId) throw new HttpsError("permission-denied", "This request is not assigned to you.");
    if (!(TRANSITIONS[order.status] || []).includes(nextStatus)) {
      throw new HttpsError("failed-precondition", "This status change is not allowed.");
    }
    const updates = { status: nextStatus, updatedAt: FieldValue.serverTimestamp() };
    const stamp = { WORKER_ON_THE_WAY: "onTheWayAt", ARRIVED: "arrivedAt", IN_PROGRESS: "startedAt", COMPLETED: "completedAt" }[nextStatus];
    updates[stamp] = FieldValue.serverTimestamp();
    if (nextStatus === "COMPLETED" && completionPhotoPath) updates.completionPhotoPath = completionPhotoPath;
    tx.update(orderRef, updates);
    if (nextStatus === "COMPLETED") {
      tx.update(workerRef, { isAvailable: false, completedJobs: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });
    }
    return { success: true, status: nextStatus };
  });
  if (nextStatus === "COMPLETED") {
    const inbox = await db.collection("workerInbox").doc(workerId).collection("orders").get();
    for (let i = 0; i < inbox.docs.length; i += 450) {
      const batch = db.batch();
      inbox.docs.slice(i, i + 450).forEach(item => batch.delete(item.ref));
      await batch.commit();
    }
  }
  return result;
});

exports.cancelServiceRequest = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  const uid = requireAuth(request);
  const orderId = validId(request.data?.orderId, "order ID");
  const reason = String(request.data?.reason || "Cancelled by customer").trim().slice(0, 300);
  const orderRef = db.collection("orders").doc(orderId);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) throw new HttpsError("not-found", "Service request not found.");
    const order = snap.data();
    if (order.customerId !== uid) throw new HttpsError("permission-denied", "You cannot cancel another customer's request.");
    if (!["SEARCHING", "ACCEPTED"].includes(order.status)) {
      throw new HttpsError("failed-precondition", "This request can no longer be cancelled online. Contact support for help.");
    }

    let workerSnap = null;
    let otherActiveJobs = null;
    if (order.workerId) {
      const workerRef = db.collection("workers").doc(order.workerId);
      workerSnap = await tx.get(workerRef);
      otherActiveJobs = await tx.get(
        db.collection("orders")
          .where("workerId", "==", order.workerId)
          .where("status", "in", ["ACCEPTED", "WORKER_ON_THE_WAY", "ARRIVED", "IN_PROGRESS"])
          .limit(2)
      );
    }

    tx.update(orderRef, { status: "CANCELLED", cancelledAt: FieldValue.serverTimestamp(), cancellationReason: reason, updatedAt: FieldValue.serverTimestamp() });
    if (order.workerId && workerSnap?.exists) {
      const hasAnotherActiveJob = otherActiveJobs.docs.some((job) => job.id !== orderId);
      const worker = workerSnap.data();
      tx.update(db.collection("workers").doc(order.workerId), {
        isAvailable: worker.status === "APPROVED" && worker.isActive === true && !hasAnotherActiveJob,
        updatedAt: FieldValue.serverTimestamp()
      });
    }
    const workerAvailable = Boolean(order.workerId && workerSnap?.exists &&
      workerSnap.data().status === "APPROVED" && workerSnap.data().isActive === true &&
      !otherActiveJobs.docs.some((job) => job.id !== orderId));
    return { success: true, workerId: order.workerId || null, workerAvailable };
  });
  await clearWorkerInbox(orderId);
  if (result.workerAvailable && result.workerId) {
    const workerSnap = await db.collection("workers").doc(result.workerId).get();
    if (workerSnap.exists) await populateWorkerInbox(result.workerId, workerSnap.data());
  }
  return { success: result.success };
});

exports.cancelWorkerAssignment = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  const workerId = requireAuth(request);
  const orderId = validId(request.data?.orderId, "order ID");
  const reason = String(request.data?.reason || "Professional cancelled").trim().slice(0, 300);
  const orderRef = db.collection("orders").doc(orderId);
  const workerRef = db.collection("workers").doc(workerId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) throw new HttpsError("not-found", "Service request not found.");
    const order = snap.data();
    if (order.workerId !== workerId || !["ACCEPTED", "WORKER_ON_THE_WAY"].includes(order.status)) {
      throw new HttpsError("failed-precondition", "This assignment cannot be released now.");
    }
    tx.update(orderRef, {
      workerId: null, workerName: null, workerPhone: null, workerPhoto: null, workerRating: null,
      status: "SEARCHING", searchVersion: Number(order.searchVersion || 1) + 1,
      workerCancellationReason: reason, excludedWorkerIds: FieldValue.arrayUnion(workerId), updatedAt: FieldValue.serverTimestamp(),
      assignmentHistory: FieldValue.arrayUnion({ workerId, action: "RELEASED", reason, at: Timestamp.now() })
    });
    tx.update(workerRef, { isAvailable: true, updatedAt: FieldValue.serverTimestamp() });
    return { success: true, message: "Assignment released. The customer can be matched with another professional." };
  });
});

exports.setWorkerVerification = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  requireAdmin(request);
  const workerId = validId(request.data?.workerId, "worker ID");
  const status = request.data?.status;
  if (!["APPROVED", "REJECTED", "SUSPENDED"].includes(status)) throw new HttpsError("invalid-argument", "Invalid verification status.");
  const ref = db.collection("workers").doc(workerId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError("not-found", "Professional profile not found.");
    if (status !== "APPROVED") {
      const activeJobs = await tx.get(db.collection("orders").where("workerId", "==", workerId)
        .where("status", "in", ["ACCEPTED", "WORKER_ON_THE_WAY", "ARRIVED", "IN_PROGRESS"]).limit(1));
      if (!activeJobs.empty) {
        throw new HttpsError("failed-precondition", "Resolve the professional's active job before rejecting or suspending this account.");
      }
    }
    tx.update(ref, { status, isActive: status === "APPROVED", isAvailable: false, approvedAt: status === "APPROVED" ? FieldValue.serverTimestamp() : null, updatedAt: FieldValue.serverTimestamp() });
  });
  if (status !== "APPROVED") {
    const inbox = await db.collection("workerInbox").doc(workerId).collection("orders").get();
    for (let i = 0; i < inbox.docs.length; i += 450) {
      const batch = db.batch();
      inbox.docs.slice(i, i + 450).forEach(item => batch.delete(item.ref));
      await batch.commit();
    }
  }
  return { success: true, status };
});

exports.setDisabledServices = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  requireAdmin(request);
  const disabledServiceIds = request.data?.disabledServiceIds;
  if (!Array.isArray(disabledServiceIds) || disabledServiceIds.length > 200 ||
      disabledServiceIds.some(id => typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))) {
    throw new HttpsError("invalid-argument", "A valid list of disabled service IDs is required.");
  }
  const disabled = [...new Set(disabledServiceIds)];
  await db.collection("settings").doc("serviceCatalogue").set({
    disabledServiceIds: disabled,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });

  let cancelledCount = 0;
  for (const serviceId of disabled) {
    const pendingQuery = db.collection("orders")
      .where("status", "==", "SEARCHING")
      .where("serviceId", "==", serviceId);
    let cursor = null;
    while (true) {
      let pageQuery = pendingQuery.limit(400);
      if (cursor) pageQuery = pageQuery.startAfter(cursor);
      const page = await pageQuery.get();
      if (page.empty) break;
      const batch = db.batch();
      for (const orderDoc of page.docs) {
        batch.update(orderDoc.ref, {
          status: "CANCELLED",
          cancellationReason: "This service is temporarily unavailable.",
          cancelledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
      }
      await batch.commit();
      for (const orderDoc of page.docs) await clearWorkerInbox(orderDoc.id);
      cancelledCount += page.size;
      cursor = page.docs[page.docs.length - 1];
      if (page.size < 400) break;
    }
  }
  return { success: true, disabledServiceCount: disabled.length, cancelledRequestCount: cancelledCount };
});

exports.setWorkerAvailability = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  const uid = requireAuth(request);
  const available = request.data?.available;
  if (typeof available !== "boolean") throw new HttpsError("invalid-argument", "Availability must be true or false.");
  const ref = db.collection("workers").doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data().status !== "APPROVED" || snap.data().isActive !== true) {
      throw new HttpsError("permission-denied", "Only approved professionals can change availability.");
    }
    if (available) {
      const active = await tx.get(db.collection("orders").where("workerId", "==", uid).where("status", "in", ["ACCEPTED", "WORKER_ON_THE_WAY", "ARRIVED", "IN_PROGRESS"]).limit(1));
      if (!active.empty) throw new HttpsError("failed-precondition", "Complete or release your active request before becoming available.");
    }
    tx.update(ref, { isAvailable: available, updatedAt: FieldValue.serverTimestamp() });
  });
  if (!available) {
    const inbox = await db.collection("workerInbox").doc(uid).collection("orders").get();
    for (let i = 0; i < inbox.docs.length; i += 450) {
      const cleanup = db.batch();
      inbox.docs.slice(i, i + 450).forEach(item => cleanup.delete(item.ref));
      await cleanup.commit();
    }
  }
  if (available) {
    const profileSnap = await ref.get();
    if (profileSnap.exists) await populateWorkerInbox(uid, profileSnap.data());
  }
  return { success: true, available };
});

exports.submitReview = onCall({ region: REGION, enforceAppCheck: ENFORCE_APP_CHECK }, async (request) => {
  const uid = requireAuth(request);
  const orderId = validId(request.data?.orderId, "order ID");
  const rating = Number(request.data?.rating);
  const comment = String(request.data?.comment || "").trim().slice(0, 1000);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpsError("invalid-argument", "Choose a rating from 1 to 5.");
  const orderRef = db.collection("orders").doc(orderId);
  const reviewRef = db.collection("reviews").doc(orderId);
  return db.runTransaction(async (tx) => {
    const [orderSnap, reviewSnap] = await Promise.all([tx.get(orderRef), tx.get(reviewRef)]);
    if (!orderSnap.exists) throw new HttpsError("not-found", "Completed request not found.");
    const order = orderSnap.data();
    if (order.customerId !== uid || order.status !== "COMPLETED" || !order.workerId) throw new HttpsError("permission-denied", "Only the customer of a completed request can review this professional.");
    if (reviewSnap.exists) throw new HttpsError("already-exists", "A review has already been submitted for this request.");
    const workerRef = db.collection("workers").doc(order.workerId);
    const workerSnap = await tx.get(workerRef);
    if (!workerSnap.exists) throw new HttpsError("not-found", "Professional profile not found.");
    const worker = workerSnap.data();
    const total = Number(worker.ratingTotal || 0) + rating;
    const count = Number(worker.ratingCount || 0) + 1;
    tx.create(reviewRef, { orderId, customerId: uid, workerId: order.workerId, rating, comment, createdAt: FieldValue.serverTimestamp() });
    tx.update(workerRef, { ratingTotal: total, ratingCount: count, ratingAverage: Math.round((total / count) * 10) / 10, updatedAt: FieldValue.serverTimestamp() });
    tx.update(orderRef, { reviewed: true, reviewedAt: FieldValue.serverTimestamp() });
    return { success: true };
  });
});

exports.onNewServiceRequest = onDocumentCreated({ document: "orders/{orderId}", region: REGION }, async (event) => {
  const snap = event.data;
  if (!snap) return;
  const order = snap.data();
  if (order.status !== "SEARCHING" || !order.serviceId) return;
  if (!(await isServiceEnabled(order.serviceId))) {
    await snap.ref.update({
      status: "CANCELLED",
      cancellationReason: "This service is temporarily unavailable.",
      cancelledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return;
  }
  const workerQuery = db.collection("workers")
    .where("status", "==", "APPROVED")
    .where("isActive", "==", true)
    .where("isAvailable", "==", true)
    .where("serviceIds", "array-contains", order.serviceId);
  let cursor = null, count = 0, batch = db.batch(), writes = 0;
  while (true) {
    let pageQuery = workerQuery.limit(400);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const page = await pageQuery.get();
    if (page.empty) break;
    for (const workerDoc of page.docs) {
      const worker = workerDoc.data();
      if ((order.excludedWorkerIds || []).includes(workerDoc.id)) continue;
      if (!isWithinServiceArea(order, worker)) continue;
      const inboxRef = db.collection("workerInbox").doc(workerDoc.id).collection("orders").doc(snap.id);
      batch.set(inboxRef, {
        orderId: snap.id, serviceId: order.serviceId, service: order.service,
        area: order.area || "", description: order.description || "",
        createdAt: FieldValue.serverTimestamp(), searchVersion: Number(order.searchVersion || 1)
      });
      count++; writes++;
      if (writes === 450) { await batch.commit(); batch = db.batch(); writes = 0; }
    }
    cursor = page.docs[page.docs.length - 1];
    if (page.size < 400) break;
  }
  if (writes) await batch.commit();
  await snap.ref.update({ notifiedWorkerCount: count, matchingUpdatedAt: FieldValue.serverTimestamp() });
});


exports.expireStaleRequests = onSchedule({ schedule: "every 15 minutes", timeZone: "Asia/Kolkata", region: REGION }, async () => {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const stale = await db.collection("orders")
    .where("status", "==", "SEARCHING")
    .where("createdAt", "<", cutoff)
    .limit(400).get();
  if (stale.empty) return;
  const batch = db.batch();
  stale.docs.forEach((item) => batch.update(item.ref, {
    status: "EXPIRED", expiredAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  }));
  await batch.commit();
  for (const item of stale.docs) await clearWorkerInbox(item.id);
});


exports.onServiceRequestReturnedToSearch = onDocumentUpdated({ document: "orders/{orderId}", region: REGION }, async (event) => {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  if (!before || !after || before.status === "SEARCHING" || after.status !== "SEARCHING") return;
  if (!after.serviceId) return;
  if (!(await isServiceEnabled(after.serviceId))) {
    await event.data.after.ref.update({
      status: "CANCELLED",
      cancellationReason: "This service is temporarily unavailable.",
      cancelledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return;
  }
  await clearWorkerInbox(event.params.orderId);
  const workerQuery = db.collection("workers")
    .where("status", "==", "APPROVED")
    .where("isActive", "==", true)
    .where("isAvailable", "==", true)
    .where("serviceIds", "array-contains", after.serviceId);
  let cursor = null, count = 0, batch = db.batch(), writes = 0;
  while (true) {
    let pageQuery = workerQuery.limit(400);
    if (cursor) pageQuery = pageQuery.startAfter(cursor);
    const page = await pageQuery.get();
    if (page.empty) break;
    for (const workerDoc of page.docs) {
      const worker = workerDoc.data();
      if ((after.excludedWorkerIds || []).includes(workerDoc.id)) continue;
      if (!isWithinServiceArea(after, worker)) continue;
      const inboxRef = db.collection("workerInbox").doc(workerDoc.id).collection("orders").doc(event.params.orderId);
      batch.set(inboxRef, { orderId: event.params.orderId, serviceId: after.serviceId, service: after.service, area: after.area || "", description: after.description || "", createdAt: FieldValue.serverTimestamp(), searchVersion: Number(after.searchVersion || 1) });
      count++; writes++;
      if (writes === 450) { await batch.commit(); batch = db.batch(); writes = 0; }
    }
    cursor = page.docs[page.docs.length - 1];
    if (page.size < 400) break;
  }
  if (writes) await batch.commit();
  await event.data.after.ref.update({ notifiedWorkerCount: count, matchingUpdatedAt: FieldValue.serverTimestamp() });
});
