// The mouse threshold rule MIN80 (2026-12-01), through the real server (server.js) with synthetic data only: a stub for
// the gateway's key set, a stub model service, and a throwaway database. MIN80 was pre-registered and measured on the
// paper's protocol (services/model-api/analysis/phase7/run_f2s.py --arm min80) and did NOT meet its rule's criterion
// (FAR 9.3% -> 15.7%); the owner adopted it as a product decision the same day. Pinned here:
//   - the stored threshold is min(p20 of the leave-one-sample-out scores, the model service's cohortLevel80), and an
//     answer without a usable cohortLevel80 (an older model service) keeps the p20
//   - the rule is in the decision version, so a profile of the earlier rule is rebuilt from its stored samples
//   - that rebuild is queued even when the user's last training failed under the earlier rule; a rebuild that fails
//     under this rule is not retried by every check, and scripts/retrain_mouse_profiles.js rebuilds it
// The same tests run on PostgreSQL, the backend of the live system, when TEST_DATABASE_URL names a throwaway server.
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
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ca-mouse-threshold-"));
const DB_PATH = path.join(DIR, "server.db");
process.env.DB_PATH = DB_PATH;
const PG = require("./pg");
const ON_PG = !!PG.BASE;
process.env.STORAGE = ON_PG ? "postgres" : "sqlite";
let PG_URL = "";
const db = require("../db");
const mouse = require("../lib/mouse");
const Database = require("better-sqlite3");
const { sample, useChecks } = require("./useChecks");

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

// ---- the model service: a training answers at once with a p20 of 0.3 and, per user, the cohortLevel80 the test sets
// (levelFor: a value, or absent when the user is not in it); failFor: users whose training it refuses. A check scores
// every window 0.95.
const P20 = 0.3;
const trained = [], failFor = new Set(), levelFor = new Map();
const stub = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && req.url === "/jwks.json") return res.end(JSON.stringify({ keys: [JWK] }));
  let body = "";
  req.on("data", (c) => { body += c; }).on("end", () => {
    const b = body ? JSON.parse(body) : {};
    if (req.method === "POST" && req.url === "/api/user/train") {
      if (failFor.has(Number(b.userId))) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, error: "the test asked for a failed build" })); }
      trained.push({ userId: Number(b.userId), positiveWindows: b.positiveWindows, headScheme: b.headScheme });
      const pct = { 1: 0.01, 2: 0.02, 5: 0.05, 10: 0.1, 15: 0.15, 20: P20, 30: 0.4, 40: 0.5, 50: 0.6 };
      const level = levelFor.has(Number(b.userId)) ? { cohortLevel80: levelFor.get(Number(b.userId)), cohortLevelRows: 3120 } : {};
      return res.end(JSON.stringify({ ok: true, modelPath: `/models/user-${b.userId}/mouse_model`, balancedAccuracy: 0.9,
        losoScorePercentiles: pct, enrolScorePercentiles: pct, losoScores: b.positiveWindows.map(() => 0.5), modelSha256: "stub", ...level }));
    }
    if (req.method === "POST" && req.url === "/api/user/predict") {
      return res.end(JSON.stringify({ model_loaded: true, prediction: b.windows.map(() => [0.05, 0.95]) }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
});

let base, log = "", stubUrl = "", server = null;
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbEnv = () => (ON_PG ? { STORAGE: "postgres", DATABASE_URL: PG_URL } : { STORAGE: "sqlite", DB_PATH });

test.before(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
  if (ON_PG) { PG_URL = await PG.freshDatabase("ca_mouse_threshold"); process.env.DATABASE_URL = PG_URL; }
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  // MOUSE_ENROL_USE_SAMPLES=0: the enrolment of eight pad samples, which builds a profile without the passkey's
  // confirmation (the enrolment in two halves has its own tests); two attempts before a job fails.
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...dbEnv(), PORT: String(port), NODE_ENV: "test", LOG_FORMAT: "", TRAINING_POLL_MS: "200",
      TRAINING_MAX_ATTEMPTS: "2", MOUSE_ENROL_USE_SAMPLES: "0", GATEWAY_JWKS_URI: `${stubUrl}/jwks.json`,
      MODEL_INFER_URL: stubUrl, MODEL_API_URL: stubUrl },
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
// Straight from the database, beside the service (as test/enrolWork.test.js).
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
const profileOf = async (sub) => (await rows("SELECT threshold, decision_version FROM mouse_profiles WHERE user_id = ?", sub))[0];
const jobsOf = (sub) => rows("SELECT id, state, reason FROM training_jobs WHERE user_id = ? AND modality = 'mouse' ORDER BY id", sub);
const status = async (sub) => (await call("GET", `/v1/mouse/status/${sub}`, sub)).d;
const check = (sub, seed) => call("POST", "/v1/mouse/check", sub, { windows: useChecks(seed, 1)[0] });
const trainingsOf = (sub) => trained.filter((x) => x.userId === sub);
async function until(what, ok) {
  let st = {};
  for (let i = 0; i < 150; i++) { st = await status(what); if (ok(st)) return st; await sleep(100); }
  return st;
}
async function enrolled(sub, n = 1) {
  const st = await until(sub, (s) => s.enrolled && !s.training && trainingsOf(sub).length >= n);
  assert.equal(st.enrolled, true, `the profile was not built:\n${log.slice(-2000)}`);
  return st;
}
async function enrol(sub) {
  for (let i = 0; i < 8; i++) {
    const r = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} enrol ${i}`) });
    assert.equal(r.status, 202, JSON.stringify(r.d));
  }
  return enrolled(sub);
}
const EARLIER = `${mouse.MOUSE_HEAD_SCHEME}-sm-loso-p20-33of60`;   // the rule before MIN80, as stored on the live profiles

test("the rule: MIN80, named in the decision version", () => {
  assert.equal(mouse.THRESHOLD_RULE, "min80");
  assert.equal(mouse.MOUSE_HEAD_SCHEME, "f2");
  assert.equal(mouse.MOUSE_DECISION_VERSION, "f2-sm-loso-p20-min80-33of60");
  assert.notEqual(mouse.MOUSE_DECISION_VERSION, EARLIER, "so every profile of the earlier rule is rebuilt");
  assert.equal(mouse.REBUILD_REASON, "rule f2-sm-loso-p20-min80-33of60");
});

test("the threshold of a training answer: the lower of the p20 and cohortLevel80; anything but a number from 0 to 1 keeps the p20", () => {
  const answer = (level) => ({ losoScorePercentiles: { 20: 0.6 }, ...(level === undefined ? {} : { cohortLevel80: level }) });
  assert.deepEqual(mouse.profileThreshold(answer(0.25)), { p20: 0.6, level: 0.25, threshold: 0.25, source: "cohort-p80" });
  assert.deepEqual(mouse.profileThreshold(answer(0.8)), { p20: 0.6, level: 0.8, threshold: 0.6, source: "loso-p20" });
  assert.deepEqual(mouse.profileThreshold(answer(0.6)), { p20: 0.6, level: 0.6, threshold: 0.6, source: "loso-p20" });
  assert.equal(mouse.profileThreshold(answer(0)).threshold, 0, "a level of 0 is a level");
  for (const bad of [undefined, null, "0.1", NaN, Infinity, -0.1, 1.5, [0.1], { v: 0.1 }]) {
    const r = mouse.profileThreshold(answer(bad));
    assert.equal(r.threshold, 0.6, `cohortLevel80 ${JSON.stringify(bad)} keeps the p20`);
    assert.equal(r.level, null);
    assert.equal(r.source, "loso-p20");
  }
  assert.ok(Number.isNaN(mouse.profileThreshold({ cohortLevel80: 0.2 }).threshold), "no p20: no threshold (the caller answers 502)");
  assert.ok(Number.isNaN(mouse.profileThreshold(undefined).threshold));
});

test("a profile stores min(p20, cohortLevel80): lowered when the level is below, the p20 otherwise, and the p20 without the field", async () => {
  levelFor.set(8101, 0.2);       // below the p20: the threshold comes down
  levelFor.set(8102, 0.45);      // above: the p20 stays
  levelFor.set(8104, null);      // a field that is not a number: the p20 stays
  for (const sub of [8101, 8102, 8103, 8104]) await enrol(sub);   // 8103: no field at all (a model service from before)
  assert.equal((await profileOf(8101)).threshold, 0.2);
  assert.equal((await profileOf(8102)).threshold, P20);
  assert.equal((await profileOf(8103)).threshold, P20);
  assert.equal((await profileOf(8104)).threshold, P20);
  for (const sub of [8101, 8102, 8103, 8104]) {
    assert.equal((await profileOf(sub)).decision_version, mouse.MOUSE_DECISION_VERSION);
    assert.equal(trainingsOf(sub)[0].headScheme, "f2");
  }
  assert.match(log, /user 8103: the model service sent no cohortLevel80/);
  // the vote runs on the stored threshold, as before
  const r = await check(8101, "8101 use");
  assert.equal(r.status, 200, JSON.stringify(r.d));
  assert.equal(r.d.checked, true);
});

test("a profile of the earlier rule is rebuilt from its stored samples under MIN80, queued by the first check", async () => {
  const sub = 8105;
  levelFor.set(sub, 0.25);
  await enrol(sub);
  const first = trainingsOf(sub)[0].positiveWindows;
  await write("UPDATE mouse_profiles SET decision_version = ?, threshold = ? WHERE user_id = ?", EARLIER, P20, sub);
  const r = await check(sub, `${sub} use`);
  assert.equal(r.status, 422, JSON.stringify(r.d));
  assert.equal(r.d.retrain, true);
  assert.equal(r.d.training, true, "the rebuild is queued, not asked of the user");
  assert.match(r.d.error, /being rebuilt for the current decision rule/);
  await enrolled(sub, 2);
  assert.equal(trainingsOf(sub).length, 2, "one rebuild");
  assert.deepEqual(trainingsOf(sub)[1].positiveWindows, first, "from the same stored samples");
  assert.deepEqual(await profileOf(sub), { threshold: 0.25, decision_version: mouse.MOUSE_DECISION_VERSION });
  const jobs = await jobsOf(sub);
  assert.equal(jobs[jobs.length - 1].reason, mouse.REBUILD_REASON);
});

test("the rebuild is queued although the last training failed under the earlier rule; a failed rebuild under this rule is not retried by checks, and the script rebuilds it", async () => {
  const sub = 8106;
  levelFor.set(sub, 0.22);
  await enrol(sub);
  // the user's last job failed before the rule changed (before 2026-12-01 this left the profile stale for good)
  const last = (await jobsOf(sub)).pop();
  await write("UPDATE training_jobs SET state = 'failed', last_error = 'failed under the earlier rule' WHERE id = ?", last.id);
  await write("UPDATE mouse_profiles SET decision_version = ?, threshold = ? WHERE user_id = ?", EARLIER, P20, sub);
  const r = await check(sub, `${sub} use`);
  assert.equal(r.status, 422, JSON.stringify(r.d));
  assert.equal(r.d.training, true, "queued despite the earlier failure");
  await enrolled(sub, 2);
  assert.deepEqual(await profileOf(sub), { threshold: 0.22, decision_version: mouse.MOUSE_DECISION_VERSION });

  // a rebuild under this rule that fails (both attempts) is not queued again by every check or status poll
  failFor.add(sub);
  await write("UPDATE mouse_profiles SET decision_version = ?, threshold = ? WHERE user_id = ?", EARLIER, P20, sub);
  assert.equal((await check(sub, `${sub} use 2`)).d.training, true);
  const st = await until(sub, (s) => !!s.trainingError);
  assert.ok(st.trainingError, `the rebuild did not fail as the test asked:\n${log.slice(-1500)}`);
  assert.equal(st.enrolled, false);
  const jobs = await jobsOf(sub);
  assert.equal(jobs[jobs.length - 1].state, "failed");
  assert.equal(jobs[jobs.length - 1].reason, mouse.REBUILD_REASON);
  const again = await check(sub, `${sub} use 3`);
  assert.equal(again.status, 422);
  assert.equal(again.d.training, false);
  assert.match(again.d.error, /retrain it/);
  await status(sub);
  assert.equal((await jobsOf(sub)).length, jobs.length, "no new job");

  // the operator's script rebuilds every profile directly, whatever the queue's history
  failFor.delete(sub);
  const out = await new Promise((resolve) => {
    let text = "";
    const p = spawn(process.execPath, ["scripts/retrain_mouse_profiles.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...dbEnv(), MODEL_API_URL: stubUrl, MODEL_INFER_URL: stubUrl, LOG_FORMAT: "" } });
    p.stdout.on("data", (d) => { text += d; }); p.stderr.on("data", (d) => { text += d; });
    p.on("exit", (code) => resolve({ code, text }));
  });
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, new RegExp(`user ${sub}: 440 windows -> 200 trained, threshold 0\\.3000 -> 0\\.2200`));
  assert.deepEqual(await profileOf(sub), { threshold: 0.22, decision_version: mouse.MOUSE_DECISION_VERSION });
  assert.equal((await status(sub)).enrolled, true);
});
