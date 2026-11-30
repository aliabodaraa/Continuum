// The mouse enrolment gate (app.js) since half of an enrolment is no longer the pad (2026-11-27). Until then the app held
// a new user on the dashboard until the mouse model existed. From 27 Nov the model was built from four pad samples and
// four samples of the user's ordinary use of the app, which Continuum collected from the checks while he used its pages:
// the gate had to hold only while the pad's samples were missing, or the user could never give the other half. Since
// 2026-11-29 that half is a work session of four short tasks right after the pad, in the SDK's window on the dashboard
// (mousePhase "work"), so the gate holds through it too; with Continuum's MOUSE_ENROL_FROM=use the phase is "use" again.
// The whole app runs against a stub of Continuum's tenant API (services/continuumApi.js) and a throwaway SQLite database.
//   1. while the pad's samples or the work session's are missing: the other pages go to the dashboard, an action is
//      refused, and the samples go through, the work session's with their word
//   2. once they are on file ("use", "confirm"): the pages open and the actions go through
//   3. the end of the enrolment (the second half's samples wait) needs the passkey, and its step-up token goes to
//      Continuum, as at the end of a top-up
//   4. a Continuum that says only mouseEnrolled is read as before
// node --test apps/demo/test/*.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "demo-mouse-gate-"));
process.env.DB_PATH = path.join(DIR, "demo.db");
process.env.PORT = "0";
delete process.env.ONBOARDING_MODE;

const calls = [], continuum = { verifies: 0, onboarding: {} };
const sent = (p) => calls.filter((c) => c.p === p);
const apiPath = require.resolve("../services/continuumApi");
require.cache[apiPath] = { id: apiPath, filename: apiPath, loaded: true, exports: {
  request: async (method, p, userId, body) => {
    calls.push({ p, userId, body: body || {} });
    const ok = (data) => ({ status: 200, ok: true, data });
    if (p === "/passkey/status") return ok({ hasPasskey: true });
    if (p === "/onboarding") return ok({ trained: true, keystrokeTraining: false, ...continuum.onboarding });
    if (p === "/keystroke/status") return ok({ trained: true });
    if (p === "/passkey/auth/complete") { continuum.verifies++; return ok({ verified: true, stepUpToken: "step-" + continuum.verifies }); }
    if (p === "/mouse/enroll") return { status: 202, ok: true, data: { ok: true, trained: false, phase: "pad" } };
    if (p === "/mouse/topup/confirm") {
      if (!body || body.stepUpToken !== "step-" + continuum.verifies) return { status: 403, ok: false, data: { error: "passkey_required" } };
      return { status: 202, ok: true, data: { ok: true, trained: false, training: true } };
    }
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
});

function browser() {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base() + p, { method, redirect: "manual", headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* a page */ }
    return { status: r.status, json, location: r.headers.get("location") };
  };
}
const signIn = async (b) => assert.equal((await b("POST", "/api/auth/login", { username: "alice", password: "pw" })).status, 200);
const passkey = (b) => b("POST", "/api/webauthn/auth/complete", { userId: 1, challengeId: "c", assertion: { id: "x" } });

test("while the pad's samples are missing the app holds the user on the dashboard, and the pad's samples go through", async () => {
  continuum.onboarding = { mouseEnrolled: false, mousePhase: "pad" };
  const b = browser();
  await signIn(b);
  const page = await b("GET", "/lab.html");
  assert.equal(page.status, 302);
  assert.equal(page.location, "/dashboard.html");
  assert.equal((await b("GET", "/dashboard.html")).status, 200);
  const action = await b("POST", "/api/mouse/topup/confirm", {});
  assert.equal(action.status, 423, JSON.stringify(action.json));
  assert.equal(action.json.mouseEnrollmentRequired, true);
  assert.equal((await b("POST", "/api/mouse/enroll", { windows: "pad" })).status, 202);
  assert.deepEqual(sent("/mouse/enroll").slice(-1)[0].body, { windows: "pad" }, "a pad sample goes as it always did");
});

test("through the work session too (2026-11-29): the app holds the user on the dashboard, and its samples go on with their word", async () => {
  continuum.onboarding = { mouseEnrolled: false, mousePhase: "work", mouseUse: { added: 1, needed: 4 } };
  const b = browser();
  await signIn(b);
  const page = await b("GET", "/lab.html");
  assert.equal(page.status, 302, "the work session is part of the enrolment");
  assert.equal(page.location, "/dashboard.html");
  assert.equal((await b("GET", "/dashboard.html")).status, 200);
  const action = await b("POST", "/api/mouse/topup/confirm", {});
  assert.equal(action.status, 423, JSON.stringify(action.json));
  assert.equal(action.json.mouseEnrollmentRequired, true);
  const r = await b("POST", "/api/mouse/enroll", { windows: "task", source: "work", topUp: true, topUpToken: "from-the-page", userId: 99 });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.deepEqual(sent("/mouse/enroll").slice(-1)[0].body, { windows: "task", source: "work" }, "the word goes on, nothing else of the page's body");
  await b("POST", "/api/mouse/enroll", { windows: "other", source: "something else" });
  assert.deepEqual(sent("/mouse/enroll").slice(-1)[0].body, { windows: "other" }, "another word is not passed on: a pad sample");
  // the checks and the status the SDK reads meanwhile go through the gate
  assert.notEqual((await b("POST", "/api/mouse/check", { windows: [] })).status, 423);
  assert.notEqual((await b("GET", "/api/mouse/status")).status, 423);
});

test("once they are on file the pages open: the rest of the enrolment is the user's ordinary use of them", async () => {
  for (const phase of ["use", "confirm", "training", "enrolled"]) {
    continuum.onboarding = { mouseEnrolled: phase === "enrolled", mousePhase: phase };
    const b = browser();
    await signIn(b);
    assert.equal((await b("GET", "/lab.html")).status, 200, `phase ${phase}`);
    assert.notEqual((await b("POST", "/api/mouse/topup/confirm", {})).status, 423, `phase ${phase}: the action is not held by the mouse gate`);
  }
});

test("the end of the enrolment needs the passkey, and its step-up token goes to Continuum", async () => {
  continuum.onboarding = { mouseEnrolled: false, mousePhase: "confirm" };
  const b = browser();
  await signIn(b);
  const before = sent("/mouse/topup/confirm").length;
  const bare = await b("POST", "/api/mouse/topup/confirm", {});
  assert.equal(bare.status, 401, JSON.stringify(bare.json));
  assert.equal(bare.json.passkeyRequired, true);
  assert.equal(sent("/mouse/topup/confirm").length, before, "Continuum was not asked");
  assert.equal((await passkey(b)).status, 200);
  const done = await b("POST", "/api/mouse/topup/confirm", {});
  assert.equal(done.status, 202, JSON.stringify(done.json));
  assert.equal(done.json.training, true);
  assert.equal(sent("/mouse/topup/confirm")[before].body.stepUpToken, "step-" + continuum.verifies);
  assert.equal((await b("POST", "/api/mouse/topup/confirm", {})).status, 401, "one passkey confirms once");
});

test("a Continuum that says only mouseEnrolled is read as before", async () => {
  continuum.onboarding = { mouseEnrolled: false };
  const b = browser();
  await signIn(b);
  assert.equal((await b("GET", "/lab.html")).status, 302);
  continuum.onboarding = { mouseEnrolled: true };
  const c = browser();
  await signIn(c);
  assert.equal((await c("GET", "/lab.html")).status, 200);
});
