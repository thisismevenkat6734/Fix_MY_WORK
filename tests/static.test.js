import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");
const parseStrings = (body) => [...body.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((match) => JSON.parse('"'+match[1]+'"'));
const serviceId = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

test("all frontend DOM id selectors point to existing elements", () => {
  for (const app of ["customer", "worker", "admin"]) {
    const html = read(app + "/index.html");
    const js = read(app + "/app.js");
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const referenced = new Set([...js.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
    const dynamic = new Set(["completionPhoto"]);
    const missing = [...referenced].filter((id) => !ids.has(id) && !dynamic.has(id));
    assert.deepEqual(missing, [], app + " has missing DOM IDs");
  }
});

test("frontend callable names are exported by Cloud Functions", () => {
  const backend = read("functions/index.js");
  const exported = new Set([...backend.matchAll(/exports\.([A-Za-z0-9_]+)\s*=/g)].map((m) => m[1]));
  const frontend = ["customer", "worker", "admin"].map((app) => read(app + "/app.js")).join("\n");
  const called = new Set([...frontend.matchAll(/(?:callable|call)\("([^"]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...called].filter((name) => !exported.has(name)), []);
});

test("customer and worker/admin service catalogues have identical IDs", () => {
  const customer = read("customer/app.js").match(/const SERVICES=\[(.*?)\];/s);
  const shared = read("shared/services.js").match(/export const SERVICES = \[(.*?)\];/s);
  assert.ok(customer, "customer service catalogue exists");
  assert.ok(shared, "shared service catalogue exists");
  const customerNames = parseStrings(customer[1]);
  const sharedNames = parseStrings(shared[1]);
  assert.deepEqual(customerNames, sharedNames);
  const ids = sharedNames.map(serviceId);
  assert.equal(new Set(ids).size, ids.length, "service IDs must be unique");
});

test("relative frontend module imports resolve to repository files", () => {
  for (const app of ["customer", "worker", "admin"]) {
    const source = read(app + "/app.js");
    const imports = [...source.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g)].map((m) => m[1]);
    for (const specifier of imports) {
      const target = resolve(root, app, specifier);
      assert.ok(existsSync(target), app + " import does not exist: " + specifier);
    }
  }
});

test("Firebase hosting rewrite destinations exist", () => {
  const config = JSON.parse(read("firebase.json"));
  for (const rewrite of config.hosting?.rewrites || []) {
    const destination = rewrite.destination.replace(/^\//, "");
    assert.ok(existsSync(resolve(root, destination)), "Missing hosting destination: " + destination);
  }
});

test("customer and worker PWA manifests reference existing icon assets and service workers", () => {
  for (const app of ["customer", "worker"]) {
    const manifest = JSON.parse(read(app + "/manifest.json"));
    assert.ok(manifest.icons?.length, app + " manifest must declare icons");
    for (const requiredSize of ["192x192", "512x512"]) {
      assert.ok(manifest.icons.some(icon => icon.sizes === requiredSize),
        app + " manifest must declare a " + requiredSize + " icon");
    }
    for (const icon of manifest.icons) {
      assert.ok(existsSync(resolve(root, app, icon.src)), "Missing " + app + " PWA icon: " + icon.src);
    }
    assert.ok(existsSync(resolve(root, app, "sw.js")), app + " service worker is missing");
    assert.match(read(app + "/index.html"), /rel="manifest"/, app + " HTML must link its manifest");
  }
});

test("customer and worker history views use bounded pagination", () => {
  const customer = read("customer/app.js");
  const customerHtml = read("customer/index.html");
  const worker = read("worker/app.js");
  assert.match(customer, /loadOlderOrders/);
  assert.match(customer, /orderBy\("createdAt","desc"\).*limit\(25\)/);
  assert.match(customerHtml, /id="loadMoreOrders"/);
  assert.match(worker, /loadOlderHistory/);
  assert.match(worker, /where\("status","==","COMPLETED"\).*orderBy\("createdAt","desc"\).*limit\(25\)/);
});


test("customer and worker service workers keep caches isolated and refresh online assets", () => {
  const customer = read("customer/sw.js");
  const worker = read("worker/sw.js");
  assert.match(customer, /fix-my-work-customer-/);
  assert.match(worker, /fix-my-work-worker-/);
  assert.ok(customer.includes("fetch(req)") && customer.includes("catch(()=>caches.match(req)"), "Customer shell must use network-first with cached fallback");
  assert.ok(worker.includes("fetch(request)") && worker.includes("catch(()=>caches.match(request)"), "Worker shell must use network-first with cached fallback");
  assert.doesNotMatch(customer, /keys\.filter\(k=>k!==CACHE\)/);
  assert.doesNotMatch(worker, /keys\.filter\(key=>key!==CACHE\)/);
});

test("order photos use protected Storage paths and authenticated reads", () => {
  const customer = read("customer/app.js");
  const worker = read("worker/app.js");
  const firestore = read("firestore.rules");
  const storage = read("storage.rules");
  assert.match(customer, /photoPaths\.push\(path\.fullPath\)/);
  assert.match(customer, /getBlob\(ref\(storage,o\.completionPhotoPath\)/);
  assert.match(worker, /getBlob\(ref\(storage,photoPath\)/);
  assert.match(firestore, /validOrderPhotoPath/);
  assert.match(storage, /order\(orderId\)\.workerId == request\.auth\.uid/);
  assert.match(storage, /IN_PROGRESS/);
});

test("admin pagination copy does not claim fixed record limits", () => {
  const html = read("admin/index.html");
  assert.doesNotMatch(html, /Showing up to (500|250) records/);
  for (const id of ["loadMoreWorkers", "loadMoreOrders", "loadMoreCustomers", "loadMoreTickets"]) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
});


test("customer and worker portals load Leaflet and expose working map containers", () => {
  const customerHtml = read("customer/index.html");
  const customer = read("customer/app.js");
  const workerHtml = read("worker/index.html");
  const worker = read("worker/app.js");
  assert.ok(customerHtml.includes("leaflet@1.9.4/dist/leaflet.css"));
  assert.ok(customerHtml.includes('id="serviceLocationMap"'));
  assert.ok(customer.includes("initServiceMap()"));
  assert.ok(customer.includes("setServicePoint(e.latlng.lat,e.latlng.lng"));
  assert.ok(customer.includes('state.serviceMarker.on("dragend"'));
  assert.ok(customer.includes("latitude:state.lat,longitude:state.lng"));
  assert.ok(workerHtml.includes("leaflet@1.9.4/dist/leaflet.css"));
  assert.ok(worker.includes('mapNode.id="activeJobMap"'));
  assert.ok(worker.includes("https://www.google.com/maps/dir/"));
});
