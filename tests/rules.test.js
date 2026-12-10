import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import { doc, setDoc, addDoc, collection, getDoc, updateDoc, serverTimestamp } from "firebase/firestore";
import { ref, uploadBytes, getBytes } from "firebase/storage";

const projectId = "demo-fix-my-work";
let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId,
    firestore: {
      host: "127.0.0.1",
      port: 8080,
      rules: readFileSync(resolve("firestore.rules"), "utf8")
    },
    storage: {
      host: "127.0.0.1",
      port: 9199,
      rules: readFileSync(resolve("storage.rules"), "utf8")
    }
  });
});

after(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.clearStorage();
});

function customerProfile(uid, email = uid + "@example.test") {
  return {
    uid,
    name: "Test Customer",
    email,
    phone: "9876543210",
    role: "customer",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
}

function serviceOrder(customerId) {
  return {
    customerId,
    customerName: "Test Customer",
    customerPhone: "9876543210",
    serviceId: "electrical",
    service: "Electrical",
    description: "A wall socket has stopped working.",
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
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    acceptedAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    cancellationReason: null,
    searchVersion: 1
  };
}

test("customer can create their own profile but cannot assign an elevated role", async () => {
  const db = env.authenticatedContext("customer-a", { email: "customer-a@example.test" }).firestore();
  await assertSucceeds(setDoc(doc(db, "customers", "customer-a"), customerProfile("customer-a")));
  await assertFails(setDoc(doc(db, "customers", "customer-b"), customerProfile("customer-b")));
  await assertFails(setDoc(doc(db, "customers", "customer-a"), {
    ...customerProfile("customer-a"),
    role: "admin"
  }));
});

test("customer can create and read their own unassigned service request only", async () => {
  const customerDb = env.authenticatedContext("customer-a", { email: "customer-a@example.test" }).firestore();
  const otherDb = env.authenticatedContext("customer-b", { email: "customer-b@example.test" }).firestore();
  const orderRef = await assertSucceeds(addDoc(collection(customerDb, "orders"), serviceOrder("customer-a")));
  await assertSucceeds(getDoc(orderRef));
  await assertFails(getDoc(doc(otherDb, "orders", orderRef.id)));
  await assertFails(addDoc(collection(customerDb, "orders"), {
    ...serviceOrder("customer-a"),
    workerId: "worker-12345678",
    workerName: "Fake assignment"
  }));
});

test("workers cannot self-approve or write their private inbox", async () => {
  const workerDb = env.authenticatedContext("worker-12345678", { email: "worker@example.test" }).firestore();
  const profile = {
    uid: "worker-12345678",
    role: "worker",
    name: "Test Professional",
    email: "worker@example.test",
    phone: "9876543210",
    photoURL: "",
    serviceIds: ["electrical"],
    serviceAreas: ["Guntur"],
    serviceRadiusKm: 25,
    latitude: null,
    longitude: null,
    status: "APPROVED",
    isActive: true,
    isAvailable: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };
  await assertFails(setDoc(doc(workerDb, "workers", "worker-12345678"), profile));
  await assertFails(setDoc(doc(workerDb, "workerInbox", "worker-12345678", "orders", "order-12345678"), {
    orderId: "order-12345678"
  }));
});

test("customer can upload an image only under their own existing order", async () => {
  const customerDb = env.authenticatedContext("customer-a", { email: "customer-a@example.test" }).firestore();
  const customerStorage = env.authenticatedContext("customer-a", { email: "customer-a@example.test" }).storage();
  const otherStorage = env.authenticatedContext("customer-b", { email: "customer-b@example.test" }).storage();
  const orderRef = await assertSucceeds(addDoc(collection(customerDb, "orders"), serviceOrder("customer-a")));
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const ownPath = "order-photos/customer-a/" + orderRef.id + "/photo.png";
  await assertSucceeds(uploadBytes(ref(customerStorage, ownPath), bytes, { contentType: "image/png" }));
  await assertFails(uploadBytes(ref(otherStorage, ownPath), bytes, { contentType: "image/png" }));
  await assertFails(uploadBytes(ref(customerStorage, "order-photos/customer-a/missing-order/photo.png"), bytes, { contentType: "image/png" }));
  await assertSucceeds(updateDoc(orderRef, {
    photos: ["order-photos/customer-a/" + orderRef.id + "/photo.png"],
    updatedAt: serverTimestamp()
  }));
  await assertFails(updateDoc(orderRef, {
    photos: ["https://firebasestorage.googleapis.com/v0/b/example/o/private.png?alt=media&token=secret"],
    updatedAt: serverTimestamp()
  }));

  await env.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc("orders/" + orderRef.id).update({ status: "ACCEPTED" });
  });
  await assertSucceeds(uploadBytes(
    ref(customerStorage, "order-photos/customer-a/" + orderRef.id + "/after-accept.png"),
    bytes,
    { contentType: "image/png" }
  ));

  await env.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc("orders/" + orderRef.id).update({ status: "CANCELLED" });
  });
  await assertFails(uploadBytes(
    ref(customerStorage, "order-photos/customer-a/" + orderRef.id + "/after-cancel.png"),
    bytes,
    { contentType: "image/png" }
  ));
});

test("completion photos require the assigned approved professional and an IN_PROGRESS job", async () => {
  const workerId = "worker-12345678";
  const customerId = "customer-a";
  const orderId = "order-12345678";
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "workers", workerId), {
      uid: workerId,
      status: "APPROVED",
      isActive: true
    });
    await setDoc(doc(db, "orders", orderId), {
      customerId,
      workerId,
      status: "IN_PROGRESS"
    });
  });
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const workerStorage = env.authenticatedContext(workerId).storage();
  const otherStorage = env.authenticatedContext("worker-87654321").storage();
  const path = "completion-photos/" + workerId + "/" + orderId + "/complete.png";
  await assertSucceeds(uploadBytes(ref(workerStorage, path), bytes, { contentType: "image/png" }));
  await assertFails(uploadBytes(ref(otherStorage, path), bytes, { contentType: "image/png" }));
});


test("assigned professionals lose customer photo access when the request is cancelled", async () => {
  const customerId = "customer-a";
  const workerId = "worker-12345678";
  const customerDb = env.authenticatedContext(customerId, { email: customerId + "@example.test" }).firestore();
  const customerStorage = env.authenticatedContext(customerId, { email: customerId + "@example.test" }).storage();
  const workerStorage = env.authenticatedContext(workerId).storage();
  const orderRef = await assertSucceeds(addDoc(collection(customerDb, "orders"), serviceOrder(customerId)));
  const photoRef = ref(customerStorage, "order-photos/" + customerId + "/" + orderRef.id + "/private.png");
  const bytes = new Uint8Array([137, 80, 78, 71]);
  await assertSucceeds(uploadBytes(photoRef, bytes, { contentType: "image/png" }));

  await env.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc("orders/" + orderRef.id).update({
      workerId,
      status: "ACCEPTED"
    });
  });
  await assertSucceeds(getBytes(ref(workerStorage, "order-photos/" + customerId + "/" + orderRef.id + "/private.png")));

  await env.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc("orders/" + orderRef.id).update({ status: "CANCELLED" });
  });
  await assertFails(getBytes(ref(workerStorage, "order-photos/" + customerId + "/" + orderRef.id + "/private.png")));
  await assertSucceeds(getBytes(ref(customerStorage, "order-photos/" + customerId + "/" + orderRef.id + "/private.png")));
});
