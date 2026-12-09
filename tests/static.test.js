import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(resolve(root, path), "utf8");
const parseStrings = (body) => [...body.matchAll(/"((?:\\\\.|[^"\\\\])*)"/g)].map((match) => JSON.parse('"'+match[1]+'"'));
const serviceId = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

test("all frontend DOM id selectors point to existing elements", () => {
  for (const app of ["customer", "worker", "admin"]) {
    const html = read(`${app}/index.html`);
    const js = read(`${app}/app.js`);
    const ids = new Set([...html.matchAll(/\\bid="([^"]+)"/g)].map((m) => m[1]));
    const referenced = new Set([...js.matchAll(/\\$\\("([^"]+)"\\)/g)].map((m) => m[1]));
    const dynamic = new Set(["completionPhoto"]);
    const missing = [...referenced].filter((id) => !ids.has(id) && !dynamic.has(id));
    assert.deepEqual(missing, [], `${app} has missing DOM IDs`);
  }
});

test("frontend callable names are exported by Cloud Functions", () => {
  const backend = read("functions/index.js");
  const exported = new Set([...backend.matchAll(/exports\\.([A-Za-z0-9_]+)\\s*=/g)].map((m) => m[1]));
  const frontend = ["customer", "worker", "admin"].map((app) => read(`${app}/app.js`)).join("\\n");
  const called = new Set([...frontend.matchAll(/(?:callable|call)\\("([^"]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...called].filter((name) => !exported.has(name)), []);
});

test("customer and worker/admin service catalogues have identical IDs", () => {
  const customer = read("customer/app.js").match(/const SERVICES=\\[(.*?)\\];/s);
  const shared = read("shared/services.js").match(/export const SERVICES = \\[(.*?)\\];/s);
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
    const source = read(`${app}/app.js`);
    const imports = [...source.matchAll(/from\\s+["'](\\.\\.?\\/[^"']+)["']/g)].map((m) => m[1]);
    for (const specifier of imports) {
      const target = resolve(root, app, specifier);
      assert.ok(existsSync(target), `${app} import does not exist: ${specifier}`);
    }
  }
});

test("Firebase hosting rewrite destinations exist", () => {
  const config = JSON.parse(read("firebase.json"));
  for (const rewrite of config.hosting?.rewrites || []) {
    const destination = rewrite.destination.replace(/^\\//, "");
    assert.ok(existsSync(resolve(root, destination)), `Missing hosting destination: ${destination}`);
  }
});

test("customer PWA manifest references existing icon assets", () => {
  const manifest = JSON.parse(read("customer/manifest.json"));
  assert.ok(manifest.icons?.length, "manifest must declare at least one icon");
  for (const icon of manifest.icons) {
    assert.ok(existsSync(resolve(root, "customer", icon.src)), `Missing PWA icon: ${icon.src}`);
  }
});
