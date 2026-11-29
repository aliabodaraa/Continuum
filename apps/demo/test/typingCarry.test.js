// The typing carried between the pages of a tab (2026-11-29, Continuum's lib/typingCarry.js) through this app's backend:
// the page's sealed token goes on to Continuum with the typing check, which this route builds field by field, and the
// answer's new token comes back to the page; a sign-out ends the carry at Continuum. The whole app runs against a stub of
// Continuum's tenant API (services/continuumApi.js) and a throwaway SQLite database. node --test apps/demo/test/*.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "demo-carry-"));
process.env.DB_PATH = path.join(DIR, "demo.db");
process.env.PORT = "0";

const TOKEN_IN = "kc1.eyJ2IjoxLCJ3IjoyMCwibiI6MzIwfQ.sealed", TOKEN_OUT = "kc1.eyJ2IjoxLCJ3IjoyMCwibiI6MzMxfQ.next";
const calls = [];
const apiPath = require.resolve("../services/continuumApi");
require.cache[apiPath] = { id: apiPath, filename: apiPath, loaded: true, exports: {
  request: async (method, p, userId, body) => {
    calls.push({ p, userId, body });
    const ok = (data) => ({ status: 200, ok: true, data });
    if (p === "/passkey/status") return ok({ hasPasskey: true });
    if (p === "/onboarding") return ok({ trained: true, keystrokeTraining: false, mouseEnrolled: true });
    if (p === "/keystroke/status") return ok({ trained: true });
    if (p === "/keystroke/check") return ok({ ok: true, checked: true, warmup: false, isSuspicious: false,
      typingCarry: { status: body && body.typingCarry && body.typingCarry.token ? "used" : "none", token: TOKEN_OUT } });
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
    return { status: r.status, json };
  };
}
const lastCheck = () => calls.filter((c) => c.p === "/keystroke/check").slice(-1)[0];

test("the typing check passes the page's carry on to Continuum and its new one back to the page", async () => {
  const b = browser();
  assert.equal((await b("POST", "/api/auth/login", { username: "alice", password: "pw" })).status, 200);
  const r = await b("POST", "/api/text/check", { textLength: 11, keystrokeEvents: [], typingCarry: { token: TOKEN_IN } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(lastCheck().body.typingCarry, { token: TOKEN_IN });
  assert.deepEqual(r.json.typingCarry, { status: "used", token: TOKEN_OUT });
  // a page that takes part but has no token yet asks for one; whatever else the page writes there does not go on
  await b("POST", "/api/text/check", { textLength: 11, keystrokeEvents: [], typingCarry: { token: 42, extra: "x" } });
  assert.deepEqual(lastCheck().body.typingCarry, { token: null });
  // a page that does not take part (an older SDK) sends nothing of it
  await b("POST", "/api/text/check", { textLength: 11, keystrokeEvents: [] });
  assert.equal(lastCheck().body.typingCarry, undefined);
});

test("a sign-out ends the carry at Continuum, for the user who signs out", async () => {
  const b = browser();
  assert.equal((await b("POST", "/api/auth/login", { username: "alice", password: "pw" })).status, 200);
  const n = calls.filter((c) => c.p === "/keystroke/carry/end").length;
  assert.equal((await b("POST", "/api/auth/logout")).status, 200);
  const ends = calls.filter((c) => c.p === "/keystroke/carry/end");
  assert.equal(ends.length, n + 1);
  assert.equal(Number(ends[ends.length - 1].userId), 1);
  assert.equal((await b("POST", "/api/auth/logout")).status, 200, "signed out already: nothing to end");
  assert.equal(calls.filter((c) => c.p === "/keystroke/carry/end").length, n + 1);
});
