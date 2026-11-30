// More samples for a trained profile (2026-11-25), through the real server (server.js) with synthetic data only: a stub
// for the gateway's key set, a stub model service that "trains" a mouse profile, and a throwaway SQLite database.
// The first enrolment stays in one session, and a profile from one sitting holds one pace; the user may add samples
// later, after the passkey. The gateway checks the passkey; this service only takes its word (typing: `topUp` on each
// sample; the mouse: the opening of its top-up, /v1/mouse/topup/open).
//   - typing: without that word a trained profile takes no sample (as since 5 Oct); three samples wait as pending ones,
//     the confirm route makes them training samples and queues the rebuild
//   - the mouse (2026-11-30): a top-up's samples are the work session's guided tasks, never ordinary use. Opened, it
//     takes for an hour four tasks of exactly 55 windows sent with `source: "work"`; they wait outside the profile, the
//     fourth too, and the confirm route (the gateway calls it after a second passkey, 2026-11-26) moves them in and
//     rebuilds the model from the newest eight, the four samples before them and the four tasks. Without an open top-up a
//     trained profile takes no sample, the gateway's word or not, and a pad sample is never a top-up sample. The checks
//     give it nothing; their answers and the status say how far it is (`topUp`, mode "work")
//   - nothing is confirmed before the top-up has its samples, for a locked account, or for a user with no profile; a
//     top-up that has its samples takes no more
//   - a top-up is one sitting: a sample that has waited longer than it is dropped and never reaches a model (the mouse:
//     an hour), the hour closes the mouse's top-up, a lock drops the mouse samples that wait, and a new opening or a
//     reset drops them too
//   - a top-up sample passes the same checks as an enrolment sample (the mouse: as a task of the work session)
// The mouse profiles here are enrolled as deployed: four pad samples, four tasks of the work session, the confirmation.
// The same tests run on PostgreSQL, the backend of the live system, when TEST_DATABASE_URL names a throwaway server
// (scripts/ci-local.sh starts one), and on a SQLite file otherwise.
// node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ca-top-up-"));
const DB_PATH = path.join(DIR, "server.db");
process.env.DB_PATH = DB_PATH;
const PG = require("./pg");
const ON_PG = !!PG.BASE;
process.env.STORAGE = ON_PG ? "postgres" : "sqlite";
let PG_URL = "";
const db = require("../db");
const mouse = require("../lib/mouse");
const Database = require("better-sqlite3");

// ---- the gateway's key set and its assertions (RS256, as lib/identityAssertion.js verifies them)
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
const b64u = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
function assertion(sub) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u({ alg: "RS256", typ: "JWT", kid: "test-key" });
  const p = b64u({ iss: "gateway", aud: "ca-service", iat: now, exp: now + 300, tenant_id: "t-test", sub });
  return `${h}.${p}.${crypto.createSign("RSA-SHA256").update(`${h}.${p}`).sign(privateKey).toString("base64url")}`;
}

// ---- the model service: a mouse training returns a profile at once and records the windows it was given
const trained = [];
const stub = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && req.url === "/jwks.json") return res.end(JSON.stringify({ keys: [JWK] }));
  if (req.method === "POST" && req.url === "/api/user/train") {
    let body = "";
    req.on("data", (c) => { body += c; }).on("end", () => {
      const b = JSON.parse(body);
      trained.push({ userId: b.userId, modality: b.modality, positiveWindows: b.positiveWindows });
      const pct = { 1: 0.01, 2: 0.02, 5: 0.05, 10: 0.1, 15: 0.15, 20: 0.3, 30: 0.4, 40: 0.5, 50: 0.6 };
      res.end(JSON.stringify({ ok: true, modelPath: `/models/user-${b.userId}/mouse_model`, balancedAccuracy: 0.9,
        losoScorePercentiles: pct, enrolScorePercentiles: pct, losoScores: b.positiveWindows.map(() => 0.5), modelSha256: "stub" }));
    });
    return;
  }
  // a trained typing model scores the sample's windows (the enrolment route stores those metrics with the sample)
  if (req.method === "POST" && req.url === "/api/user/predict") {
    let body = "";
    req.on("data", (c) => { body += c; }).on("end", () => {
      res.end(JSON.stringify({ model_loaded: true, prediction: JSON.parse(body).windows.map(() => [0.05, 0.95]) }));
    });
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});

// ---- synthetic movement, as test/mouseSamples.test.js: a sample is 55 windows of 50 steps at stride 10
function stream(n, seed) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const h = crypto.createHash("sha256").update(`${seed}:${i}`).digest();
    const mag = 2 + (h[0] % 40), a = (h[1] / 255) * (Math.PI / 2);
    out.push([Math.round(mag * Math.cos(a)), Math.round(mag * Math.sin(a))]);
  }
  return out;
}
const windowsOf = (steps) => { const w = []; for (let s = 0; s + 50 <= steps.length; s += 10) w.push(steps.slice(s, s + 50)); return w; };
const sample = (seed) => windowsOf(stream(590, seed));
const { useChecks, FULL } = require("./useChecks");
// ---- plain typing, as test/contribute.test.js, with the text it would have made (letters only)
function typed(keys, seed) {
  let t = 0, s = seed, text = "";
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const events = [];
  for (let i = 0; i < keys; i++) {
    const keyCode = 65 + Math.floor(rnd() * 26), dwell = 70 + rnd() * 60;
    events.push({ keyCode, eventType: "keydown", timestampRelative: Math.round(t), fieldName: "f1", fieldType: "textarea" });
    events.push({ keyCode, eventType: "keyup", timestampRelative: Math.round(t + dwell), fieldName: "f1", fieldType: "textarea" });
    text += String.fromCharCode(keyCode + 32);
    t += dwell + 60 + rnd() * 140;
  }
  return { textContent: text, keystrokeEvents: events };
}

let server, base, log = "";
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPIST = 4101, SLOW_TYPIST = 4102;
const ago = (min) => new Date(Date.now() - min * 60000).toISOString().slice(0, 19).replace("T", " ");   // the time as the database writes it

test.before(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  if (ON_PG) { PG_URL = await PG.freshDatabase("ca_topup"); process.env.DATABASE_URL = PG_URL; }
  await db.open();
  // typing models trained an hour ago
  for (const id of [TYPIST, SLOW_TYPIST]) {
    await db.run("INSERT INTO user_typing_profiles (user_id, model_json, sample_count, trained_at) VALUES (?, ?, ?, ?)", id,
      JSON.stringify({ type: "per-user-cnn-lstm", version: 3, modelPath: `/models/user-${id}/final_model`, threshold: 0.5 }), 5, ago(60));
  }
  await db.close();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), STORAGE: process.env.STORAGE, DB_PATH, NODE_ENV: "test", LOG_FORMAT: "", TRAINING_POLL_MS: "200",
      GATEWAY_JWKS_URI: `${stubUrl}/jwks.json`, MODEL_INFER_URL: stubUrl, MODEL_API_URL: stubUrl,
      MOUSE_ENROL_FROM: "", MOUSE_ENROL_USE_SAMPLES: "" },   // as deployed: four pad samples, then the work session
  });
  server.stdout.on("data", (d) => { log += d; });
  server.stderr.on("data", (d) => { log += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch (e) { /* not up yet */ }
    await sleep(200);
  }
  throw new Error(`the server did not start:\n${log}`);
});

test.after(async () => {
  if (server) { server.kill(); await new Promise((r) => server.once("exit", r)); }
  await new Promise((r) => stub.close(r));
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) { /* a lock on Windows: the system cleans the temp folder */ }
});

const call = async (method, p, sub, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: { "Content-Type": "application/json", "X-Continuum-Identity": assertion(sub) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json() };
};
// Straight from the database, beside the service: a handle on its SQLite file, or a client of the PostgreSQL database
// (bigint as a number, as the service's own data layer reads it).
async function query(sql, args, writing) {
  if (ON_PG) {
    const pg = require("pg");
    const types = { getTypeParser: (oid, format) => (oid === 20 ? Number : pg.types.getTypeParser(oid, format)) };
    const c = new pg.Client({ connectionString: PG_URL, types });
    await c.connect();
    try { return (await c.query(db.toPg(sql), args)).rows; } finally { await c.end(); }
  }
  const h = new Database(DB_PATH, writing ? {} : { readonly: true });
  try { return writing ? h.prepare(sql).run(...args) : h.prepare(sql).all(...args); } finally { h.close(); }
}
const rows = (sql, ...args) => query(sql, args, false);
const write = (sql, ...args) => query(sql, args, true);
const count = async (table, sub) => (await rows(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, sub))[0].n;
const mouseStatus = async (sub) => (await call("GET", `/v1/mouse/status/${sub}`, sub)).d;
// A whole enrolment as deployed: four pad samples, four tasks of the work session (seeds `${sub} task 0..3`), the
// confirmation.
async function enrolled(sub) {
  for (let i = 0; i < 4; i++) assert.equal((await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} enrol ${i}`) })).status, 202);
  for (let i = 0; i < 4; i++) {
    const r = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} task ${i}`), source: "work" });
    assert.equal(r.status, 202, JSON.stringify(r.d));
  }
  assert.equal((await call("POST", "/v1/mouse/topup/confirm", sub, {})).status, 202);
  let st = {};
  for (let i = 0; i < 100 && !(st.enrolled && !st.training); i++) { await sleep(100); st = await mouseStatus(sub); }
  assert.equal(st.enrolled, true, `the profile was not built:\n${log.slice(-2000)}`);
  return st;
}
const trainingsOf = (sub) => trained.filter((x) => String(x.userId) === String(sub));
const rebuilt = async (sub, n) => {
  for (let i = 0; i < 100 && trainingsOf(sub).length < n; i++) await sleep(100);
  assert.equal(trainingsOf(sub).length, n, `the model was not rebuilt:\n${log.slice(-2000)}`);
  let st = {};
  for (let i = 0; i < 50 && !(st.enrolled && !st.training); i++) { await sleep(100); st = await mouseStatus(sub); }
  assert.equal(st.enrolled, true);
  return st;
};
// The mouse's top-up: opened (the gateway calls this after the passkey), then its tasks: 55 windows each, with the
// browser's word "work". `extra`: more of the body, as a caller may write it.
const open = (sub) => call("POST", "/v1/mouse/topup/open", sub, {});
const topUp = (sub, seed, extra = {}) => call("POST", "/v1/mouse/enroll", sub, { windows: sample(seed), source: "work", ...extra });
const confirm = (sub) => call("POST", "/v1/mouse/topup/confirm", sub, {});
const check = (sub, windows, extra = {}) => call("POST", "/v1/mouse/check", sub, { windows, ...extra });
// A top-up's answer as a client reads it: open, until when, how many wait, ready, from the work session's tasks.
function isTopUp(t, added, until) {
  assert.ok(t, "the answer says how far the top-up is");
  assert.deepEqual({ ...t, until: undefined }, { open: true, until: undefined, added, needed: 4, ready: added >= 4, mode: "work", sampleWindows: 55 });
  assert.equal(typeof t.until, "number");
  if (until !== undefined) assert.equal(t.until, until, "the top-up's hour is the one its opening set");
}
const sources = async (sub) => (await rows("SELECT source FROM mouse_topup_samples WHERE user_id = ? ORDER BY id", sub)).map((x) => x.source);
const SAMPLE_LEN = 55;
// one sample of the profile, as the model service was given it
const modelIs = (used, samples) => {
  assert.equal(used.length, samples.length * SAMPLE_LEN);
  samples.forEach((s, k) => assert.deepEqual(used.slice(k * SAMPLE_LEN, (k + 1) * SAMPLE_LEN), s, `sample ${k} of the model`));
};

test("the mouse: opened after the passkey, four tasks of the work session wait, and the confirmation rebuilds the model from the newest eight", async () => {
  const sub = 4001;
  const st = await enrolled(sub);
  assert.equal(st.topUpSamples, mouse.TOPUP_SAMPLES);
  assert.equal(st.topUpSamples, 4);
  assert.equal(st.topUpAdded, 0);
  assert.equal(st.topUpOpen, false);
  assert.equal(st.topUp, null, "no top-up is open");
  assert.equal(st.topUpMode, "work");
  assert.equal(trainingsOf(sub).length, 1);

  // no top-up open: a trained profile takes no sample, a task or a pad sample, with the gateway's word or without
  for (const body of [{ source: "work" }, {}, { topUp: true }, { source: "work", topUp: true }]) {
    const r = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} early`), ...body });
    assert.equal(r.status, 409, JSON.stringify(r.d));
    assert.equal(r.d.error, "already_enrolled");
  }
  assert.equal(await count("mouse_topup_samples", sub), 0);

  const opened = await open(sub);
  assert.equal(opened.status, 200, JSON.stringify(opened.d));
  assert.equal(opened.d.open, true);
  assert.equal(opened.d.expiresInMs, mouse.TOPUP_OPEN_MS);
  isTopUp(opened.d.topUp, 0);
  const until = opened.d.topUp.until;
  assert.ok(Math.abs(until - (Date.now() + mouse.TOPUP_OPEN_MS)) < 60000, "open for an hour");
  const s0 = await mouseStatus(sub);
  assert.equal(s0.topUpOpen, true);
  assert.equal(s0.topUpUntil, new Date(until).toISOString());
  isTopUp(s0.topUp, 0, until);

  // open: a pad sample is still no top-up sample, with the gateway's word or without
  for (const body of [{}, { topUp: true }]) {
    const r = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} pad`), ...body });
    assert.equal(r.status, 409, JSON.stringify(r.d));
    assert.equal(r.d.error, "already_enrolled");
  }

  for (let i = 0; i < 3; i++) {
    const r = await topUp(sub, `${sub} top ${i}`);
    assert.equal(r.status, 200, JSON.stringify(r.d));
    assert.equal(r.d.ok, true);
    isTopUp(r.d.topUp, i + 1, until);
    assert.ok(!r.d.training, "the model is not rebuilt before the last sample");
  }
  await sleep(600);
  assert.equal(trainingsOf(sub).length, 1, "three samples changed nothing yet");
  const s3 = await mouseStatus(sub);
  assert.equal(s3.topUpAdded, 3);
  isTopUp(s3.topUp, 3, until);
  assert.equal(s3.workAdded, 0, "a top-up is not a first enrolment's work session");
  assert.equal(await count("mouse_samples", sub), 8, "they wait outside the profile's samples");
  assert.deepEqual(await sources(sub), ["work", "work", "work"]);

  const last = await topUp(sub, `${sub} top 3`, { topUp: true });   // the gateway's word changes nothing
  assert.equal(last.status, 200, JSON.stringify(last.d));
  isTopUp(last.d.topUp, 4, until);
  assert.match(last.d.message, /passkey/);
  assert.ok(!last.d.training, "the last sample waits too");
  await sleep(600);
  assert.equal(trainingsOf(sub).length, 1, "four samples and no passkey after them: the model is as it was");
  assert.equal(await count("mouse_samples", sub), 8);
  assert.equal(await count("mouse_topup_samples", sub), 4);
  isTopUp((await mouseStatus(sub)).topUp, 4, until);
  const fifth = await topUp(sub, `${sub} top 4`);
  assert.equal(fifth.status, 409, JSON.stringify(fifth.d));
  assert.equal(fifth.d.error, "topup_full");
  isTopUp(fifth.d.topUp, 4, until);
  assert.equal(await count("mouse_topup_samples", sub), 4, "a top-up that has its samples takes no more");
  // a check is scored as ever, says how far the top-up is, and gives it nothing
  const c = await check(sub, useChecks(`${sub} use`, 1)[0]);
  assert.equal(c.d.checked, true);
  isTopUp(c.d.topUp, 4, until);
  assert.equal(await count("mouse_use_windows", sub), 0);

  const done = await confirm(sub);
  assert.equal(done.status, 202, JSON.stringify(done.d));
  assert.equal(done.d.training, true);
  const after = await rebuilt(sub, 2);
  // the newest eight samples in time order: the enrolment's four tasks, then the top-up's four
  modelIs(trainingsOf(sub)[1].positiveWindows,
    [0, 1, 2, 3].map((i) => sample(`${sub} task ${i}`)).concat([0, 1, 2, 3].map((i) => sample(`${sub} top ${i}`))));
  assert.equal(after.topUpAdded, 0);
  assert.equal(after.topUpOpen, false, "the confirmation closes the top-up");
  assert.equal(after.topUp, null);
  assert.equal(await count("mouse_samples", sub), 12, "the four joined the eight, nothing was deleted");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal((await rows("SELECT reason FROM training_jobs WHERE user_id = ? AND modality = 'mouse' ORDER BY id DESC LIMIT 1", sub))[0].reason, "top-up");
  const twice = await confirm(sub);
  assert.equal(twice.status, 409, "confirmed once");
  assert.equal(twice.d.error, "topup_incomplete");
  const closed = await topUp(sub, `${sub} top 5`);
  assert.equal(closed.status, 409, "a confirmed top-up takes no more tasks");
  assert.equal(closed.d.error, "already_enrolled");
  assert.equal((await check(sub, useChecks(`${sub} use 2`, 1)[0])).d.topUp, undefined);
});

test("the mouse: the checks give a top-up nothing, from the site's SDK or the extension; they only say how far its tasks are", async () => {
  const sub = 4007;
  await enrolled(sub);
  const until = (await open(sub)).d.topUp.until;
  const checks = useChecks(`${sub} use`, FULL);
  for (const [k, w] of checks.entries()) {
    const r = await check(sub, w, k % 2 ? { client: "extension" } : {});
    assert.equal(r.status, 200, JSON.stringify(r.d));
    assert.equal(r.d.checked, true, "the profile goes on judging");
    isTopUp(r.d.topUp, 0, until);
  }
  assert.equal(await count("mouse_topup_samples", sub), 0, "twelve checks, four samples' worth of ordinary use until 30 Nov, gave nothing");
  assert.equal(await count("mouse_use_windows", sub), 0);
  assert.equal((await rows("SELECT COUNT(*) AS n FROM decision_state WHERE user_id = ? AND key IN ('mouse_use_extension', 'mouse_use_primed', 'mouse_use_budget')", sub))[0].n, 0);
  assert.equal((await mouseStatus(sub)).usePendingWindows, 0);
  assert.equal((await topUp(sub, `${sub} top 0`)).status, 200);
  isTopUp((await check(sub, checks[0])).d.topUp, 1, until);
  // a top-up's sample of ordinary use left waiting by the version before this one is no task: not counted, not confirmed
  await write("INSERT INTO mouse_topup_samples (user_id, windows, window_count, source) VALUES (?, ?, ?, 'use')", sub, JSON.stringify(sample(`${sub} old use`)), 55);
  assert.equal((await mouseStatus(sub)).topUpAdded, 1);
  for (let i = 1; i < 4; i++) isTopUp((await topUp(sub, `${sub} top ${i}`)).d.topUp, i + 1, until);
  assert.equal((await confirm(sub)).status, 202);
  await rebuilt(sub, 2);
  modelIs(trainingsOf(sub)[1].positiveWindows,
    [0, 1, 2, 3].map((i) => sample(`${sub} task ${i}`)).concat([0, 1, 2, 3].map((i) => sample(`${sub} top ${i}`))));
  assert.equal(await count("mouse_samples", sub), 12);
  assert.equal(await count("mouse_topup_samples", sub), 0, "dropped at the confirmation");
});

test("the mouse: nothing is confirmed before the top-up has its samples, for a locked account, or with no profile", async () => {
  const sub = 4005;
  await enrolled(sub);
  const until = (await open(sub)).d.topUp.until;
  for (let i = 0; i < 2; i++) assert.equal((await topUp(sub, `${sub} top ${i}`)).status, 200);
  const early = await confirm(sub);
  assert.equal(early.status, 409, JSON.stringify(early.d));
  assert.equal(early.d.error, "topup_incomplete");
  assert.deepEqual(early.d.topUp, { added: 2, needed: 4 });
  assert.match(early.d.note, /tasks of the work session/);
  for (let i = 2; i < 4; i++) assert.equal((await topUp(sub, `${sub} top ${i}`)).status, 200);

  assert.equal((await call("POST", "/v1/lock/set", sub, {})).status, 200);
  const locked = await confirm(sub);
  assert.equal(locked.status, 423, JSON.stringify(locked.d));
  assert.equal(locked.d.locked, true);
  assert.equal(await count("mouse_topup_samples", sub), 0, "the lock dropped the samples that waited: no movement from around it is learned");
  assert.equal((await topUp(sub, `${sub} top locked`)).status, 423, "a locked account adds nothing");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);
  const afterLock = await confirm(sub);
  assert.equal(afterLock.status, 409, JSON.stringify(afterLock.d));
  assert.deepEqual(afterLock.d.topUp, { added: 0, needed: 4 });
  // the passkey that lifted the lock leaves the top-up open for the rest of its hour: its tasks start again from the first
  isTopUp((await topUp(sub, `${sub} again 0`)).d.topUp, 1, until);

  // four, which then wait longer than the sitting: they are gone, and a passkey now confirms nothing
  for (let i = 1; i < 4; i++) assert.equal((await topUp(sub, `${sub} again ${i}`)).status, 200);
  await write("UPDATE mouse_topup_samples SET created_at = ? WHERE user_id = ?", ago(50), sub);
  assert.equal((await mouseStatus(sub)).topUpAdded, 4, "fifty minutes: they still wait");
  await write("UPDATE mouse_topup_samples SET created_at = ? WHERE user_id = ?", ago(70), sub);
  const late = await confirm(sub);
  assert.equal(late.status, 409, JSON.stringify(late.d));
  assert.deepEqual(late.d.topUp, { added: 0, needed: 4 });
  assert.equal(await count("mouse_samples", sub), 8, "the profile's samples are as they were");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  await sleep(400);
  assert.equal(trainingsOf(sub).length, 1, "and the model was not rebuilt");

  const nobody = await confirm(4006);
  assert.equal(nobody.status, 409, JSON.stringify(nobody.d));
  assert.equal(nobody.d.error, "not_enrolled");
  const noProfile = await open(4006);
  assert.equal(noProfile.status, 409, JSON.stringify(noProfile.d));
  assert.equal(noProfile.d.error, "not_enrolled");
});

test("the mouse: a top-up's task passes the checks of a task of the work session, with the same answers", async () => {
  const sub = 4002;
  await enrolled(sub);
  await open(sub);
  const copy = await topUp(sub, `${sub} task 3`);   // movement already in the profile (the enrolment's last task)
  assert.equal(copy.status, 422, JSON.stringify(copy.d));
  assert.match(copy.d.error, /already in one of your samples/);
  assert.equal((await topUp(sub, `${sub} enrol 0`)).status, 422, "a pad sample of the enrolment too");
  assert.equal((await topUp(sub, `${sub} top 0`)).status, 200);
  const twice = await topUp(sub, `${sub} top 0`);    // movement already in this top-up
  assert.equal(twice.status, 422, JSON.stringify(twice.d));
  assert.match(twice.d.error, /already in one of your samples/);
  const short = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} short`).slice(0, 10), source: "work" });
  assert.equal(short.status, 422, JSON.stringify(short.d));
  assert.match(short.d.error, /Keep moving the mouse a little longer/);
  const longWindows = windowsOf(stream(1140, `${sub} long`));
  const long = await call("POST", "/v1/mouse/enroll", sub, { windows: longWindows, source: "work" });
  assert.equal(long.status, 422, JSON.stringify(long.d));
  assert.equal(long.d.have, 110);
  assert.equal(long.d.needWindows, 55);
  const flat = Array.from({ length: 55 }, () => Array.from({ length: 50 }, () => [3, 4]));
  const uniform = await call("POST", "/v1/mouse/enroll", sub, { windows: flat, source: "work" });
  assert.equal(uniform.status, 422, JSON.stringify(uniform.d));
  assert.match(uniform.d.error, /too uniform/);
  const stale = await call("POST", "/v1/mouse/enroll", sub, { windows: [Array.from({ length: 50 }, () => [1, 2, 3, 4, 5, 6, 7])], source: "work" });
  assert.equal(stale.status, 400, JSON.stringify(stale.d));
  assert.equal((await mouseStatus(sub)).topUpAdded, 1, "a refused sample is not counted");
  assert.equal(await count("mouse_topup_samples", sub), 1);
  // word for word what a first enrolment's work session answers
  const first = 4008;
  for (let i = 0; i < 4; i++) assert.equal((await call("POST", "/v1/mouse/enroll", first, { windows: sample(`${first} enrol ${i}`) })).status, 202);
  const workOf = (windows) => call("POST", "/v1/mouse/enroll", first, { windows, source: "work" });
  assert.equal((await workOf(flat)).d.error, uniform.d.error);
  assert.equal((await workOf(longWindows)).d.error.replace(/\d+\.$/, ""), long.d.error.replace(/\d+\.$/, ""));
  assert.equal((await workOf(sample(`${first} enrol 0`))).d.error, copy.d.error);
  assert.equal((await workOf(sample(`${first} short`).slice(0, 10))).d.error, short.d.error);
});

test("the mouse: a top-up is one sitting: a sample that waited longer is dropped, the hour closes it, a new opening and a reset drop what waits", async () => {
  const sub = 4004;
  await enrolled(sub);
  await open(sub);
  isTopUp((await topUp(sub, `${sub} top 0`)).d.topUp, 1);
  await write("UPDATE mouse_topup_samples SET created_at = ? WHERE user_id = ?", ago(70), sub);
  assert.equal((await mouseStatus(sub)).topUpAdded, 0, "the unfinished top-up of 70 minutes ago is gone");
  for (let i = 1; i <= 2; i++) {
    const r = await topUp(sub, `${sub} top ${i}`);
    isTopUp(r.d.topUp, i);   // the count starts again
    assert.ok(!r.d.training);
  }
  // opened again (the passkey given again): it starts from nothing, with movement made after this passkey only
  isTopUp((await open(sub)).d.topUp, 0);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal((await topUp(sub, `${sub} top 3`)).status, 200);
  // an hour after its opening it is closed: it takes no task, and the checks and the status no longer show it
  await write("UPDATE decision_state SET value = ? WHERE user_id = ? AND key = 'mouse_topup_open'", JSON.stringify({ until: Date.now() - 1000 }), sub);
  const st = await mouseStatus(sub);
  assert.equal(st.topUpOpen, false);
  assert.equal(st.topUp, null);
  const late = await topUp(sub, `${sub} top 4`);
  assert.equal(late.status, 409, JSON.stringify(late.d));
  assert.equal(late.d.error, "already_enrolled");
  assert.equal((await check(sub, useChecks(`${sub} use`, 1)[0])).d.topUp, undefined);
  assert.equal(trainingsOf(sub).length, 1, "the model was not rebuilt");
  assert.equal(await count("mouse_samples", sub), 8);
  // a reset drops the top-up in progress and its opening
  await open(sub);
  assert.equal((await topUp(sub, `${sub} top 5`)).status, 200);
  assert.equal((await call("POST", "/v1/mouse/reset", sub, {})).status, 200);
  assert.equal(await count("mouse_topup_samples", sub), 0, "a reset drops the top-up in progress");
  assert.equal((await rows("SELECT COUNT(*) AS n FROM decision_state WHERE user_id = ? AND key = 'mouse_topup_open'", sub))[0].n, 0);
  const reset = await mouseStatus(sub);
  assert.equal(reset.phase, "pad");
  assert.equal(reset.topUp, null);
});

test("the mouse: before the first model the gateway's word changes nothing, enrolment goes as ever", async () => {
  const sub = 4003;
  const r = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} first`), topUp: true });
  assert.equal(r.status, 202, JSON.stringify(r.d));
  assert.equal(r.d.samplesOnFile, 1);
  assert.equal(r.d.topUp, undefined);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  const task = await topUp(sub, `${sub} task`);
  assert.equal(task.status, 409, JSON.stringify(task.d));
  assert.equal(task.d.error, "work_not_open", "a task before the pad's four is no top-up either");
  const opened = await open(sub);
  assert.equal(opened.status, 409, JSON.stringify(opened.d));
  assert.equal(opened.d.error, "not_enrolled");
});

const typingRows = (sub) => rows("SELECT sample_purpose, is_training FROM keystroke_texts WHERE user_id = ? ORDER BY id", sub);

const confirmTyping = (sub) => call("POST", "/v1/keystroke/topup/confirm", sub, {});

test("typing: without the word a trained model takes no sample; with it three wait and the confirmation queues the rebuild", async () => {
  const plain = await call("POST", "/v1/keystroke/enroll", TYPIST, typed(200, 11));
  assert.equal(plain.status, 409, JSON.stringify(plain.d));
  assert.equal(plain.d.error, "already_enrolled");
  const st = (await call("GET", `/v1/keystroke/status/${TYPIST}`, TYPIST)).d;
  assert.equal(st.trained, true);
  assert.equal(st.topUpSamples, 3);
  assert.equal(st.topUpAdded, 0);

  for (let i = 0; i < 3; i++) {
    const r = await call("POST", "/v1/keystroke/enroll", TYPIST, { ...typed(200, 21 + i), topUp: true });
    assert.equal(r.status, 200, JSON.stringify(r.d));
    assert.deepEqual(r.d.topUp, { added: i + 1, needed: 3 });
    assert.equal(r.d.training, false, "no sample queues the rebuild, the third neither");
    assert.deepEqual(await typingRows(TYPIST), Array(i + 1).fill({ sample_purpose: "top-up-pending", is_training: 0 }), "they wait and train nothing");
  }
  const jobsOf = async () => (await rows("SELECT reason FROM training_jobs WHERE user_id = ? AND modality = 'keystroke' ORDER BY id", TYPIST)).map((j) => j.reason);
  assert.deepEqual(await jobsOf(), [], "three samples and no passkey after them: nothing is owed");
  const fourth = await call("POST", "/v1/keystroke/enroll", TYPIST, { ...typed(200, 29), topUp: true });
  assert.equal(fourth.status, 409, JSON.stringify(fourth.d));
  assert.equal(fourth.d.error, "topup_full");
  assert.equal((await typingRows(TYPIST)).length, 3, "a top-up that has its samples takes no more");

  assert.equal((await call("POST", "/v1/lock/set", TYPIST, {})).status, 200);
  assert.equal((await confirmTyping(TYPIST)).status, 423, "a locked account confirms nothing");
  assert.equal((await call("POST", "/v1/lock/clear", TYPIST, {})).status, 200);
  assert.deepEqual(await jobsOf(), []);

  const done = await confirmTyping(TYPIST);
  assert.equal(done.status, 200, JSON.stringify(done.d));
  assert.equal(done.d.training, true);
  assert.deepEqual(await typingRows(TYPIST), Array(3).fill({ sample_purpose: "top-up", is_training: 1 }), "the confirmation made all three training samples");
  assert.deepEqual(await jobsOf(), ["top-up"]);
  const twice = await confirmTyping(TYPIST);
  assert.equal(twice.status, 409, "confirmed once");
  assert.equal(twice.d.error, "topup_incomplete");
});

test("typing: a top-up sample passes the checks of an enrolment sample", async () => {
  const short = await call("POST", "/v1/keystroke/enroll", TYPIST, { textContent: "too short", keystrokeEvents: typed(9, 5).keystrokeEvents, topUp: true });
  assert.equal(short.status, 400, JSON.stringify(short.d));
  const pasted = typed(200, 31);
  const noKeys = await call("POST", "/v1/keystroke/enroll", TYPIST, { textContent: pasted.textContent, keystrokeEvents: pasted.keystrokeEvents.slice(0, 20), topUp: true });
  assert.equal(noKeys.status, 400, JSON.stringify(noKeys.d));
});

test("typing: a top-up is one sitting, a sample that waited longer is dropped with its key events", async () => {
  const first = await call("POST", "/v1/keystroke/enroll", SLOW_TYPIST, { ...typed(200, 41), topUp: true });
  assert.deepEqual(first.d.topUp, { added: 1, needed: 3 }, JSON.stringify(first.d));
  await write("UPDATE keystroke_texts SET submitted_at = ? WHERE user_id = ?", ago(20), SLOW_TYPIST);
  assert.equal((await call("GET", `/v1/keystroke/status/${SLOW_TYPIST}`, SLOW_TYPIST)).d.topUpAdded, 0, "the unfinished top-up of 20 minutes ago is gone");
  assert.equal(await count("keystroke_texts", SLOW_TYPIST), 0);
  assert.equal((await rows("SELECT COUNT(*) AS n FROM keystroke_events e WHERE NOT EXISTS (SELECT 1 FROM keystroke_texts t WHERE t.id = e.keystroke_text_id)"))[0].n, 0, "no key event is left without its sample");
  for (let i = 0; i < 2; i++) {
    const r = await call("POST", "/v1/keystroke/enroll", SLOW_TYPIST, { ...typed(200, 51 + i), topUp: true });
    assert.deepEqual(r.d.topUp, { added: i + 1, needed: 3 }, "the count starts again");
    assert.equal(r.d.training, false);
  }
  const early = await confirmTyping(SLOW_TYPIST);
  assert.equal(early.status, 409, JSON.stringify(early.d));
  assert.deepEqual(early.d.topUp, { added: 2, needed: 3 });
  assert.equal(await count("training_jobs", SLOW_TYPIST), 0, "no rebuild from two samples and a dropped one, with or without a passkey");
  assert.equal((await call("POST", "/v1/keystroke/reset", SLOW_TYPIST, {})).status, 200);
  assert.equal(await count("keystroke_texts", SLOW_TYPIST), 0, "a reset drops the top-up in progress");
});
