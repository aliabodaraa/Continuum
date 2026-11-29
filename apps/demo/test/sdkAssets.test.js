// The SDK's own scripts are served before the sign-in gate (2026-11-29): the gate asks Continuum for the user's
// onboarding on every request, and each page's panel waited for that round trip once more. The pages stay behind it.
// The whole app runs against a stub of Continuum's tenant API and a throwaway SQLite database, with a throwaway
// sdk-assets folder in place of the one the image is built with.
//   1. guard.js, the SDK's /js/ scripts and its WebAuthn library: served at once, signed in or not, and no question is
//      put to Continuum for them
//   2. the pages and sdk/study.html still go through the gate
// node --test apps/demo/test/*.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "demo-sdk-assets-"));
process.env.DB_PATH = path.join(DIR, "demo.db");
process.env.PORT = "0";
delete process.env.ONBOARDING_MODE;

// the image's sdk-assets folder (the sdk/ package), here a stand-in when the working copy has none (it may have an
// empty folder of that name)
const ASSETS = path.join(__dirname, "..", "sdk-assets");
const made = !fs.existsSync(path.join(ASSETS, "guard.js"));
if (made) {
  fs.mkdirSync(path.join(ASSETS, "js"), { recursive: true });
  fs.mkdirSync(path.join(ASSETS, "vendor", "simplewebauthn"), { recursive: true });
  fs.writeFileSync(path.join(ASSETS, "guard.js"), "/* guard */");
  fs.writeFileSync(path.join(ASSETS, "js", "mouse-features.js"), "/* mouse */");
  fs.writeFileSync(path.join(ASSETS, "vendor", "simplewebauthn", "index.umd.min.js"), "/* webauthn */");
  fs.writeFileSync(path.join(ASSETS, "study.html"), "<!doctype html><title>study</title>");
}

const calls = [];
const apiPath = require.resolve("../services/continuumApi");
require.cache[apiPath] = { id: apiPath, filename: apiPath, loaded: true, exports: {
  request: async (method, p) => {
    calls.push(p);
    const ok = (data) => ({ status: 200, ok: true, data });
    if (p === "/passkey/status") return ok({ hasPasskey: true });
    if (p === "/onboarding") return ok({ trained: true, keystrokeTraining: false, mouseEnrolled: true, mousePhase: "enrolled" });
    return ok({ ok: true });
  },
} };
const idPath = require.resolve("../services/continuumId");
require.cache[idPath] = { id: idPath, filename: idPath, loaded: true, exports: {
  resolveContinuumId: async () => null, attachContinuumId: (req, res, next) => next() } };

const express = require("express");
let server;
const listen = express.application.listen;
express.application.listen = function (...args) { server = listen.apply(this, args); return server; };
const bcryptjs = require("bcryptjs");
const db = require("../db/init");
require("../app");
const base = () => `http://127.0.0.1:${server.address().port}`;

db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'alice', ?)").run(bcryptjs.hashSync("pw", 4));

test.before(() => new Promise((r) => (server.listening ? r() : server.once("listening", r))));
test.after(() => {
  server.closeAllConnections(); server.close();
  try { db.close(); fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) { /* a lock on Windows */ }
  if (made) {
    for (const p of ["guard.js", "study.html", path.join("js", "mouse-features.js"), "vendor"]) {
      try { fs.rmSync(path.join(ASSETS, p), { recursive: true, force: true }); } catch (e) { /* the system cleans it */ }
    }
  }
});

function browser() {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base() + p, { method, redirect: "manual", headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    const text = await r.text();
    return { status: r.status, text, type: r.headers.get("content-type") || "", location: r.headers.get("location") };
  };
}

test("the SDK's scripts are served before the gate, signed in or not, with no question put to Continuum", async () => {
  const anon = browser();
  for (const p of ["/guard.js", "/guard.js?v=21", "/js/mouse-features.js", "/vendor/simplewebauthn/index.umd.min.js"]) {
    const r = await anon("GET", p);
    assert.equal(r.status, 200, p);
    assert.match(r.type, /javascript/, p);
  }
  const b = browser();
  assert.equal((await b("POST", "/api/auth/login", { username: "alice", password: "pw" })).status, 200);
  const before = calls.length;
  for (const p of ["/guard.js?v=21", "/js/mouse-features.js", "/vendor/simplewebauthn/index.umd.min.js"]) assert.equal((await b("GET", p)).status, 200, p);
  assert.equal(calls.length, before, `asked ${calls.slice(before).join(", ")}`);
  // a page still asks the gate (the onboarding), as before
  assert.equal((await b("GET", "/dashboard.html")).status, 200);
  assert.ok(calls.slice(before).includes("/onboarding"), "the page went through the gate");
});

test("the pages and the study page stay behind the gate", async () => {
  const anon = browser();
  for (const p of ["/dashboard.html", "/study.html"]) {
    const r = await anon("GET", p);
    assert.equal(r.status, 302, p);
    assert.equal(r.location, "/login.html", p);
  }
  // a script name that is not the SDK's falls through to the app's own files, behind the gate as before
  assert.notEqual((await anon("GET", "/js/mouse-ca.js")).status, 500);
});
