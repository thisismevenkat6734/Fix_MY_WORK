"use strict";

const assert = require("node:assert/strict");
const { initializeApp, getApps } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const PROJECT = process.env.GCLOUD_PROJECT || "demo-fix-my-work";
const AUTH_URL = "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1";
const FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT}/asia-south1`;
const PASSWORD = "Test-only-Password-123!";
const app = getApps()[0] || initializeApp({ projectId: PROJECT });
const auth = getAuth(app);
const db = getFirestore(app);

async function jsonRequest(url, body, token) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {})
    },
    body: JSON.stringify(body)
  });
  const payload = await response.json();
  if (!response.ok) {
    const message = payload.error?.message || payload.error?.status || response.statusText;
    throw new Error(`${response.status} ${message}`);
  }
  return payload;
}

async function createSignedInUser(email) {
  const created = await jsonRequest(
    `${AUTH_URL}/accounts:signUp?key=fake-api-key`,
    { email, password: PASSWORD, returnSecureToken: true }
  );
  return { uid: created.localId, token: created.idToken };
}

async function refreshToken(email) {
  const signedIn = await jsonRequest(
    `${AUTH_URL}/accounts:signInWithPassword?key=fake-api-key`,
    { email, password: PASSWORD, returnSecureToken: true }
  );
  return signedIn.idToken;
}

async function callFunction(name, data, token) {
  const payload = await jsonRequest(`${FUNCTIONS_URL}/${name}`, { data }, token);
  return payload.result ?? payload.data;
}

async function waitFor(check, label, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ": " + lastError.message : ""}`);
}

function orderData(customerId) {
  return {
    customerId,
    customerName: "E2E Customer",
    customerPhone: "9876543210",
    serviceId: "electrical",
    service: "Electrical",
    description: "End-to-end test service request for a wall socket.",
    address: "12 Test Street, Guntur",
    area: "Guntur",
    latitude: null,
    longitude: null,
    photos: [],
    status: "SEARCHING",
    workerId: null,
    workerName: null,
    workerPhone: null,
    workerPhoto: null,
    workerRating: null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    acceptedAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    cancellationReason: null,
    searchVersion: 1,
    excludedWorkerIds: []
  };
}

async function main() {
  const suffix = Date.now().toString();
  const customerEmail = `e2e-customer-${suffix}@example.test`;
  const workerEmail = `e2e-worker-${suffix}@example.test`;
  const adminEmail = `e2e-admin-${suffix}@example.test`;
  const customer = await createSignedInUser(customerEmail);
  const worker = await createSignedInUser(workerEmail);
  const adminUser = await createSignedInUser(adminEmail);
  await auth.setCustomUserClaims(adminUser.uid, { admin: true });
  const adminToken = await refreshToken(adminEmail);

  await db.collection("workers").doc(worker.uid).set({
    uid: worker.uid,
    role: "worker",
    name: "E2E Approved Professional",
    email: workerEmail,
    phone: "9876543211",
    photoURL: "",
    serviceIds: ["electrical"],
    serviceAreas: ["Guntur"],
    serviceRadiusKm: 25,
    latitude: null,
    longitude: null,
    status: "APPROVED",
    isActive: true,
    isAvailable: true,
    ratingTotal: 0,
    ratingCount: 0,
    ratingAverage: 0,
    completedJobs: 0,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });

  const orderId = "e2e-order-" + suffix;
  await db.collection("orders").doc(orderId).set(orderData(customer.uid));
  const inboxRef = db.collection("workerInbox").doc(worker.uid).collection("orders").doc(orderId);
  await waitFor(async () => (await inboxRef.get()).exists, "new request in eligible worker inbox");

  const accepted = await callFunction("acceptServiceRequest", { orderId }, worker.token);
  assert.equal(accepted.accepted, true, "eligible professional should accept the request");
  let order = (await db.collection("orders").doc(orderId).get()).data();
  assert.equal(order.status, "ACCEPTED");
  assert.equal(order.workerId, worker.uid);
  assert.equal((await db.collection("workers").doc(worker.uid).get()).data().isAvailable, false);
  assert.equal((await inboxRef.get()).exists, false);

  for (const status of ["WORKER_ON_THE_WAY", "ARRIVED", "IN_PROGRESS", "COMPLETED"]) {
    await callFunction("updateServiceStatus", { orderId, status }, worker.token);
    order = (await db.collection("orders").doc(orderId).get()).data();
    assert.equal(order.status, status, `job should transition to ${status}`);
  }
  await waitFor(async () => (await db.collection("workers").doc(worker.uid).get()).data().completedJobs === 1, "completed job counter");

  const review = await callFunction("submitReview", {
    orderId,
    rating: 5,
    comment: "E2E test review"
  }, customer.token);
  assert.equal(review.success, true);
  const savedReview = await db.collection("reviews").doc(orderId).get();
  assert.equal(savedReview.data().rating, 5);
  assert.equal((await db.collection("workers").doc(worker.uid).get()).data().ratingAverage, 5);

  await callFunction("setWorkerAvailability", { available: true }, worker.token);
  assert.equal((await db.collection("workers").doc(worker.uid).get()).data().isAvailable, true);

  const secondOrderId = "e2e-cancel-" + suffix;
  await db.collection("orders").doc(secondOrderId).set(orderData(customer.uid));
  const secondInbox = db.collection("workerInbox").doc(worker.uid).collection("orders").doc(secondOrderId);
  await waitFor(async () => (await secondInbox.get()).exists, "second request in worker inbox");
  await callFunction("cancelServiceRequest", { orderId: secondOrderId, reason: "E2E cancellation" }, customer.token);
  await waitFor(async () => !(await secondInbox.get()).exists, "cancelled request removed from worker inbox");
  assert.equal((await db.collection("orders").doc(secondOrderId).get()).data().status, "CANCELLED");

  const acceptedCancelOrderId = "e2e-accepted-cancel-" + suffix;
  await db.collection("orders").doc(acceptedCancelOrderId).set(orderData(customer.uid));
  const acceptedCancelInbox = db.collection("workerInbox").doc(worker.uid).collection("orders").doc(acceptedCancelOrderId);
  await waitFor(async () => (await acceptedCancelInbox.get()).exists, "third request in worker inbox");
  const acceptedForCancellation = await callFunction("acceptServiceRequest", { orderId: acceptedCancelOrderId }, worker.token);
  assert.equal(acceptedForCancellation.accepted, true);
  assert.equal((await db.collection("workers").doc(worker.uid).get()).data().isAvailable, false);

  const waitingOrderId = "e2e-waiting-" + suffix;
  await db.collection("orders").doc(waitingOrderId).set(orderData(customer.uid));
  const waitingInbox = db.collection("workerInbox").doc(worker.uid).collection("orders").doc(waitingOrderId);
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal((await waitingInbox.get()).exists, false,
    "unavailable professional must not receive new requests");

  await callFunction("cancelServiceRequest", {
    orderId: acceptedCancelOrderId,
    reason: "Customer cancelled after acceptance"
  }, customer.token);
  await waitFor(async () => (await db.collection("workers").doc(worker.uid).get()).data().isAvailable === true,
    "professional availability restored after accepted booking cancellation");
  await waitFor(async () => (await waitingInbox.get()).exists,
    "existing pending request rematched to newly available professional");
  assert.equal((await db.collection("orders").doc(acceptedCancelOrderId).get()).data().status, "CANCELLED");
  assert.equal((await acceptedCancelInbox.get()).exists, false);

  const secondWorkerEmail = `e2e-worker-race-${suffix}@example.test`;
  const secondWorker = await createSignedInUser(secondWorkerEmail);
  await db.collection("workers").doc(secondWorker.uid).set({
    uid: secondWorker.uid,
    role: "worker",
    name: "E2E Race Professional",
    email: secondWorkerEmail,
    phone: "9876543212",
    photoURL: "",
    serviceIds: ["electrical"],
    serviceAreas: ["Guntur"],
    serviceRadiusKm: 25,
    latitude: null,
    longitude: null,
    status: "APPROVED",
    isActive: true,
    isAvailable: true,
    ratingTotal: 0,
    ratingCount: 0,
    ratingAverage: 0,
    completedJobs: 0,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });

  const raceOrderId = "e2e-race-" + suffix;
  await db.collection("orders").doc(raceOrderId).set(orderData(customer.uid));
  const firstRaceInbox = db.collection("workerInbox").doc(worker.uid).collection("orders").doc(raceOrderId);
  const secondRaceInbox = db.collection("workerInbox").doc(secondWorker.uid).collection("orders").doc(raceOrderId);
  await waitFor(async () => (await firstRaceInbox.get()).exists && (await secondRaceInbox.get()).exists,
    "same request delivered to both eligible professionals");
  const raceResults = await Promise.all([
    callFunction("acceptServiceRequest", { orderId: raceOrderId }, worker.token),
    callFunction("acceptServiceRequest", { orderId: raceOrderId }, secondWorker.token)
  ]);
  assert.equal(raceResults.filter(result => result.accepted === true).length, 1,
    "exactly one professional must win concurrent acceptance");
  const raceOrder = (await db.collection("orders").doc(raceOrderId).get()).data();
  assert.equal(raceOrder.status, "ACCEPTED");
  assert.ok([worker.uid, secondWorker.uid].includes(raceOrder.workerId));
  await waitFor(async () => !(await firstRaceInbox.get()).exists && !(await secondRaceInbox.get()).exists,
    "concurrent acceptance clears both professional inbox entries");

  const pendingWorkerId = "pending-" + suffix;
  await db.collection("workers").doc(pendingWorkerId).set({
    uid: pendingWorkerId,
    status: "PENDING",
    isActive: false,
    isAvailable: false,
    createdAt: FieldValue.serverTimestamp()
  });
  const verified = await callFunction("setWorkerVerification", {
    workerId: pendingWorkerId,
    status: "APPROVED"
  }, adminToken);
  assert.equal(verified.status, "APPROVED");
  const approvedProfile = (await db.collection("workers").doc(pendingWorkerId).get()).data();
  assert.equal(approvedProfile.isActive, true);
  assert.equal(approvedProfile.isAvailable, false);

  await assert.rejects(
    callFunction("setWorkerVerification", { workerId: pendingWorkerId, status: "SUSPENDED" }, customer.token),
    /403|PERMISSION_DENIED|Administrator access is required/i
  );

  console.log("PASS: request matching creates a private worker inbox entry");
  console.log("PASS: eligible worker accepts atomically and is marked unavailable");
  console.log("PASS: worker job lifecycle reaches COMPLETED in order");
  console.log("PASS: customer review updates review and worker rating");
  console.log("PASS: customer cancellation removes the pending worker inbox item");
  console.log("PASS: accepted booking cancellation restores availability and rematches existing pending requests");
  console.log("PASS: concurrent acceptance allows exactly one professional to win");
  console.log("PASS: admin approval updates worker access");
  console.log("PASS: non-admin cannot change worker verification");
}

main().catch(error => {
  console.error("E2E FAILURE:", error);
  process.exitCode = 1;
});
