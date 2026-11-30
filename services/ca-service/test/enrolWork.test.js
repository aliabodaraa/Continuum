// The second half of a mouse enrolment from a work session (2026-11-29), through the real server (server.js) with
// synthetic data only: a stub for the gateway's key set, a stub model service, and a throwaway database.
// Collected from the checks right after the pad, the owner's "ordinary use" of 29 Nov was movement made to fill time,
// not the way he moves when he works. So the browser gives the user four short everyday tasks right after the pad, in
// the same sitting, one sample each, sent with `source: "work"`. As deployed (MOUSE_ENROL_FROM unset, so "work"):
//   - the pad gives four samples and takes no more; its last answer opens the work session (phase "work")
//   - a sample of the work session is taken only then: before the pad's samples are on file it is refused
//     ("work_not_open"), and once four wait (phase "confirm") too ("work_full"); a pad sample after the pad, "pad_full"
//   - it passes the checks of a pad sample (enough windows, step sizes that vary, movement that is neither on file nor
//     waiting) and waits outside the profile's samples
//   - the checks of a user in the work session collect nothing
//   - the passkey's confirmation moves the four in, and the model is built from the pad's four then the work session's
//   - a lock drops the work session's samples, a sample waits for the sitting at most, a reset drops everything
//   - a trained profile takes no sample of the work session unless its top-up is open; since 2026-11-30 the top-up
//     takes the work session's tasks (it collected from ordinary use from 27 to 30 Nov), and its checks give it nothing
//   - MOUSE_ENROL_FROM=use keeps the collection from ordinary use and refuses a sample of the work session; with
//     MOUSE_ENROL_USE_SAMPLES=0 there is no second half at all
// And the review of 2026-11-30: a sample of the work session is exactly 55 windows; a pad sample of a first enrolment
// in two halves is its last 55 windows and never builds a model (only the confirmation does); the counts say the second
// half is complete while the model is built; requests at once change nothing (two confirmations, the same task twice,
// six tasks); each waiting sample says where it comes from, so a change of MOUSE_ENROL_FROM in the middle of an
// enrolment, either way, never mixes the halves; a lock and a sample at once leave nothing waiting, whichever comes
// first (the work session, ordinary use, a top-up, the confirmation); a reset or a top-up's opening and a sample at once
// leave nothing from before them; a top-up's task, as any task, is exactly 55 windows, and six at once fill four places.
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
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ca-enrol-work-"));
const DB_PATH = path.join(DIR, "server.db");
process.env.DB_PATH = DB_PATH;
const PG = require("./pg");
const ON_PG = !!PG.BASE;
process.env.STORAGE = ON_PG ? "postgres" : "sqlite";
// as deployed: the second half from the work session, half of the eight samples
delete process.env.MOUSE_ENROL_FROM;
delete process.env.MOUSE_ENROL_USE_SAMPLES;
let PG_URL = "";
const db = require("../db");
const mouse = require("../lib/mouse");
const Database = require("better-sqlite3");
const { stream, windowsOf, sample, useChecks, collected, FULL } = require("./useChecks");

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

// ---- the model service: a training returns a profile at once and records the windows it was given; a check scores
// every window 0.95 (above the stub's threshold of 0.3)
const trained = [], failFor = new Set();   // failFor: users whose training the model service refuses
const stub = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && req.url === "/jwks.json") return res.end(JSON.stringify({ keys: [JWK] }));
  let body = "";
  req.on("data", (c) => { body += c; }).on("end", () => {
    const b = body ? JSON.parse(body) : {};
    if (req.method === "POST" && req.url === "/api/user/train") {
      if (failFor.has(Number(b.userId))) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, error: "the test asked for a failed build" })); }
      trained.push({ userId: b.userId, positiveWindows: b.positiveWindows });
      const pct = { 1: 0.01, 2: 0.02, 5: 0.05, 10: 0.1, 15: 0.15, 20: 0.3, 30: 0.4, 40: 0.5, 50: 0.6 };
      return res.end(JSON.stringify({ ok: true, modelPath: `/models/user-${b.userId}/mouse_model`, balancedAccuracy: 0.9,
        losoScorePercentiles: pct, enrolScorePercentiles: pct, losoScores: b.positiveWindows.map(() => 0.5), modelSha256: "stub" }));
    }
    if (req.method === "POST" && req.url === "/api/user/predict") {
      return res.end(JSON.stringify({ model_loaded: true, prediction: b.windows.map(() => [0.05, 0.95]) }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
});

let base, log = "", stubUrl = "";
const servers = [];
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ago = (min) => new Date(Date.now() - min * 60000).toISOString().slice(0, 19).replace("T", " ");   // the time as the database writes it
async function start(extraEnv) {
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port), STORAGE: process.env.STORAGE, DB_PATH, NODE_ENV: "test", LOG_FORMAT: "", TRAINING_POLL_MS: "200",
    GATEWAY_JWKS_URI: `${stubUrl}/jwks.json`, MODEL_INFER_URL: stubUrl, MODEL_API_URL: stubUrl, ...extraEnv };
  const child = spawn(process.execPath, ["server.js"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env });
  servers.push(child);
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${url}/health`)).ok) return url; } catch (e) { /* not up yet */ }
    await sleep(200);
  }
  throw new Error(`the server did not start:\n${log}`);
}
// A second copy of the service on the same database, as with MOUSE_ENROL_FROM=use (before the work session, or after a
// rollback), started once for the tests that need it.
let useBase = null;
const useServer = async () => useBase || (useBase = await start({ MOUSE_ENROL_FROM: "use", MOUSE_USE_MINUTES_PER_SAMPLE: "0" }));

test.before(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
  if (ON_PG) { PG_URL = await PG.freshDatabase("ca_enrol_work"); process.env.DATABASE_URL = PG_URL; }
  // the collection's pace off, as on the second server below (test/enrolUse.test.js tests it); since 2026-11-30 no top-up
  // collects, so here it only matters to the test that checks it collects nothing
  base = await start({ MOUSE_USE_MINUTES_PER_SAMPLE: "0" });
});

test.after(async () => {
  for (const s of servers) { s.kill(); await new Promise((r) => s.once("exit", r)); }
  await new Promise((r) => stub.close(r));
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) { /* a lock on Windows: the system cleans the temp folder */ }
});

const callAt = async (url, method, p, sub, body) => {
  const r = await fetch(`${url}${p}`, { method, headers: { "Content-Type": "application/json", "X-Continuum-Identity": assertion(sub) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json() };
};
const call = (method, p, sub, body) => callAt(base, method, p, sub, body);
// Straight from the database, beside the service (as test/enrolUse.test.js).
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
// the state of a collection from ordinary use (lib/mouse.js collectUse): which client feeds it, whose first check was
// remembered, its pace
const useState = async (sub) => (await rows("SELECT COUNT(*) AS n FROM decision_state WHERE user_id = ? AND key IN ('mouse_use_extension', 'mouse_use_primed', 'mouse_use_budget')", sub))[0].n;
const status = async (sub, url = base) => (await callAt(url, "GET", `/v1/mouse/status/${sub}`, sub)).d;
const pad = (sub, seed, url = base) => callAt(url, "POST", "/v1/mouse/enroll", sub, { windows: sample(seed) });
// a sample of the work session: 55 windows of one task, sent with the browser's word
const task = (sub, windows, url = base) => callAt(url, "POST", "/v1/mouse/enroll", sub, { windows, source: "work" });
const check = (sub, windows, extra = {}) => call("POST", "/v1/mouse/check", sub, { windows, ...extra });
const confirm = (sub, url = base) => callAt(url, "POST", "/v1/mouse/topup/confirm", sub, {});
const trainingsOf = (sub) => trained.filter((x) => String(x.userId) === String(sub));
const pads = (sub) => [0, 1, 2, 3].map((i) => sample(`${sub} pad ${i}`));
const tasks = (sub, from = "task") => [0, 1, 2, 3].map((i) => sample(`${sub} ${from} ${i}`));
async function padDone(sub, url = base) {
  for (let i = 0; i < 4; i++) assert.equal((await pad(sub, `${sub} pad ${i}`, url)).status, 202);
}
async function workDone(sub, from = "task") {
  for (const [i, w] of tasks(sub, from).entries()) {
    const r = await task(sub, w);
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.equal(r.d.phase, i < 3 ? "work" : "confirm");
  }
}
async function built(sub, n = 1, url = base) {
  let st = {};
  for (let i = 0; i < 100 && !(st.enrolled && !st.training && trainingsOf(sub).length >= n); i++) { await sleep(100); st = await status(sub, url); }
  assert.equal(st.enrolled, true, `the profile was not built:\n${log.slice(-2000)}`);
  return st;
}
const modelIs = (used, samples) => {
  assert.equal(used.length, samples.length * 55);
  samples.forEach((s, k) => assert.deepEqual(used.slice(k * 55, k * 55 + 55), s, `sample ${k} of the model`));
};
// The status fields from before the work session: every one of them is still there, for the clients that read them.
const OLD_STATUS = ["phase", "padSamples", "useNeeded", "useAdded", "usePendingWindows", "useMinutesPerSample", "topUpOpen", "topUpUntil", "enrolled",
  "needsRetrain", "training", "trainingError", "profile", "sessions", "totalWindows", "needWindows", "sampleWindows", "samplesRequired", "samplesOnFile",
  "topUpSamples", "topUpAdded", "voteN", "voteK", "thresholdPercentile", "thresholdSource"];

test("the settings: four pad samples, then four from the work session", () => {
  assert.equal(mouse.SAMPLES_REQUIRED, 8);
  assert.equal(mouse.ENROL_PAD_SAMPLES, 4);
  assert.equal(mouse.ENROL_USE_SAMPLES, 4);
  assert.equal(mouse.ENROL_FROM, "work");
  assert.equal(mouse.SECOND_HALF, "work");
});

test("the pad gives four samples and takes no more, and its last answer opens the work session", async () => {
  const sub = 7001;
  const before = await status(sub);
  for (const k of OLD_STATUS) assert.ok(k in before, `the status still says ${k}`);
  assert.equal(before.phase, "pad");
  assert.equal(before.secondHalf, "work");
  assert.equal(before.workNeeded, 4);
  assert.equal(before.workAdded, 0);
  assert.equal(before.padSamples, 4);
  assert.equal(before.useNeeded, 4, "the second half's size under its older name too");
  for (let i = 0; i < 3; i++) {
    const r = await pad(sub, `${sub} pad ${i}`);
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.equal(r.d.ok, true);
    assert.equal(r.d.trained, false);
    assert.equal(r.d.phase, "pad");
    assert.equal(r.d.samplesOnFile, i + 1);
    assert.equal(r.d.samplesRequired, 8);
    assert.equal(r.d.padSamples, 4);
    assert.equal(r.d.secondHalf, "work");
    assert.deepEqual(r.d.work, { added: 0, needed: 4 });
    assert.equal(r.d.sampleWindows, 55);
    assert.equal(r.d.message, `Saved sample ${i + 1} of 4.`);
    assert.ok(!r.d.training);
  }
  // the work session is not open before the pad's samples are on file
  const early = await task(sub, sample(`${sub} task 0`));
  assert.equal(early.status, 409, JSON.stringify(early.d));
  assert.equal(early.d.ok, false);
  assert.equal(early.d.error, "work_not_open");
  assert.equal(early.d.phase, "pad");
  assert.equal(early.d.padSamples, 4);
  assert.equal(early.d.samplesOnFile, 3);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal(await count("mouse_samples", sub), 3, "nor is it taken as a pad sample");

  const last = await pad(sub, `${sub} pad 3`);
  assert.equal(last.status, 202, JSON.stringify(last.d));
  assert.equal(last.d.phase, "work", "the fourth pad sample opens the work session");
  assert.equal(last.d.samplesOnFile, 4);
  assert.deepEqual(last.d.work, { added: 0, needed: 4 });
  assert.equal(last.d.secondHalf, "work");
  assert.equal(last.d.padSamples, 4);
  assert.equal(last.d.samplesRequired, 8);
  assert.equal(last.d.message, "Saved sample 4 of 4. Four short tasks come next.");
  assert.equal(last.d.useMinutes, 0, "no minutes of ordinary use to wait for");
  assert.ok(!last.d.training && !last.d.trained);
  const fifth = await pad(sub, `${sub} pad 4`);
  assert.equal(fifth.status, 409, JSON.stringify(fifth.d));
  assert.equal(fifth.d.ok, false);
  assert.equal(fifth.d.error, "pad_full");
  assert.equal(fifth.d.phase, "work");
  assert.equal(fifth.d.padSamples, 4);
  assert.deepEqual(fifth.d.work, { added: 0, needed: 4 });
  assert.equal(fifth.d.secondHalf, "work");
  assert.match(fifth.d.note, /work session/);
  assert.equal(await count("mouse_samples", sub), 4);
  await sleep(500);
  assert.equal(trainingsOf(sub).length, 0, "four pad samples build no model");
  const st = await status(sub);
  for (const k of OLD_STATUS) assert.ok(k in st, `the status still says ${k}`);
  assert.equal(st.phase, "work");
  assert.equal(st.workAdded, 0);
  assert.equal(st.workNeeded, 4);
  assert.equal(st.usePendingWindows, 0);
  assert.equal(st.enrolled, false);
  assert.equal(st.training, false);
  assert.equal(st.samplesOnFile, 4);
});

test("a sample of the work session passes the checks of a pad sample and waits for the passkey", async () => {
  const sub = 7002;
  await padDone(sub);
  // too short, too uniform, a pad sample's movement, a client of the retired representation, not windows at all
  const short = await task(sub, sample(`${sub} short`).slice(0, 54));
  assert.equal(short.status, 422, JSON.stringify(short.d));
  assert.match(short.d.error, /54 of the 55 windows/);
  // one task is one sample of exactly 55 windows (2026-11-30): a longer one is refused, not stored whole
  for (const n of [56, 110]) {
    const long = await task(sub, windowsOf(stream(50 + 10 * (n - 1), `${sub} long ${n}`)));
    assert.equal(long.status, 422, JSON.stringify(long.d));
    assert.equal(long.d.have, n);
    assert.equal(long.d.needWindows, 55);
    assert.match(long.d.error, /exactly 55 windows/);
  }
  const uniform = await task(sub, windowsOf(Array.from({ length: 590 }, () => [3, 4])));
  assert.equal(uniform.status, 422, JSON.stringify(uniform.d));
  assert.match(uniform.d.error, /too uniform/);
  assert.equal(uniform.d.needStepSpreadPx, mouse.MIN_STEP_IQR_PX);
  const copy = await task(sub, sample(`${sub} pad 2`));
  assert.equal(copy.status, 422, JSON.stringify(copy.d));
  assert.match(copy.d.error, /already in one of your samples/);
  const stale = await task(sub, [Array.from({ length: 50 }, () => [1, 2, 3, 4, 5, 6, 7])]);
  assert.equal(stale.status, 400, JSON.stringify(stale.d));
  assert.equal((await task(sub, "not windows")).status, 400);
  assert.equal(await count("mouse_topup_samples", sub), 0, "a refused sample is not kept");
  assert.equal((await status(sub)).workAdded, 0);

  const s = stream(700, `${sub} task movement`);
  const first = await task(sub, windowsOf(s.slice(0, 590)));
  assert.equal(first.status, 202, JSON.stringify(first.d));
  assert.equal(first.d.ok, true);
  assert.equal(first.d.trained, false);
  assert.equal(first.d.phase, "work");
  assert.deepEqual(first.d.work, { added: 1, needed: 4 });
  assert.equal(first.d.secondHalf, "work");
  assert.equal(first.d.padSamples, 4);
  assert.equal(first.d.samplesRequired, 8);
  assert.equal(first.d.sampleWindows, 55);
  assert.equal(first.d.message, "Saved task 1 of 4.");
  // a sample that waits is compared too: the same movement recorded 11 steps later is refused
  const again = await task(sub, windowsOf(s.slice(11, 601)));
  assert.equal(again.status, 422, JSON.stringify(again.d));
  assert.match(again.d.error, /already in one of your samples/);
  for (let i = 1; i < 3; i++) {
    const r = await task(sub, sample(`${sub} task ${i}`));
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.equal(r.d.phase, "work");
    assert.deepEqual(r.d.work, { added: i + 1, needed: 4 });
  }
  const fourth = await task(sub, sample(`${sub} task 3`));
  assert.equal(fourth.status, 202, JSON.stringify(fourth.d));
  assert.equal(fourth.d.phase, "confirm", "four wait: the passkey next");
  assert.deepEqual(fourth.d.work, { added: 4, needed: 4 });
  assert.match(fourth.d.message, /passkey/);
  assert.equal(await count("mouse_topup_samples", sub), 4);
  assert.equal(await count("mouse_samples", sub), 4, "they wait outside the profile's samples");
  await sleep(500);
  assert.equal(trainingsOf(sub).length, 0, "no passkey confirmed them: no model");
  const st = await status(sub);
  assert.equal(st.phase, "confirm");
  assert.equal(st.workAdded, 4);
  assert.equal(st.useAdded, 4, "and under the older name");
  // the work session has its samples, and the pad is closed
  const fifth = await task(sub, sample(`${sub} task 4`));
  assert.equal(fifth.status, 409, JSON.stringify(fifth.d));
  assert.equal(fifth.d.ok, false);
  assert.equal(fifth.d.error, "work_full");
  assert.equal(fifth.d.phase, "confirm");
  assert.deepEqual(fifth.d.work, { added: 4, needed: 4 });
  const padAgain = await pad(sub, `${sub} pad 9`);
  assert.equal(padAgain.status, 409, JSON.stringify(padAgain.d));
  assert.equal(padAgain.d.error, "pad_full");
  assert.equal(padAgain.d.phase, "confirm");
  assert.deepEqual(padAgain.d.work, { added: 4, needed: 4 });
  assert.equal(padAgain.d.secondHalf, "work");
  assert.equal(await count("mouse_topup_samples", sub), 4);
});

test("only the word \"work\" makes a sample of the work session: any other word is a pad sample", async () => {
  const sub = 7012;
  for (const [i, source] of [42, "pad", "Work"].entries()) {
    const r = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} pad ${i}`), source });
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.equal(r.d.phase, "pad");
  }
  const last = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} pad 3`), source: "WORK" });
  assert.equal(last.d.phase, "work", "the pad's fourth sample");
  assert.equal(await count("mouse_samples", sub), 4);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  const notWork = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} task 0`), source: "use" });
  assert.equal(notWork.d.error, "pad_full");
});

test("the checks of a user in the work session collect nothing, and are answered as for any user with no model", async () => {
  const sub = 7003;
  await padDone(sub);
  for (const [k, w] of useChecks(`${sub} use`, FULL).entries()) {
    const r = await check(sub, w, k % 2 ? { client: "extension" } : {});
    assert.equal(r.status, 422, JSON.stringify(r.d));
    assert.equal(r.d.ok, false);
    assert.equal(r.d.error, "No mouse model — enroll first.");
    assert.equal(r.d.enrolled, false);
    assert.equal(r.d.phase, "work");
    assert.equal(r.d.learning, undefined);
    assert.equal(r.d.use, undefined);
  }
  assert.equal(await count("mouse_use_windows", sub), 0, "no window was collected");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal(await useState(sub), 0, "nor any of a collection's own state");
  let st = await status(sub);
  assert.equal(st.phase, "work");
  assert.equal(st.workAdded, 0);
  assert.equal(st.usePendingWindows, 0);
  // once the work session's samples wait, a check is answered as before: nothing to score, the passkey next
  await workDone(sub);
  const ready = await check(sub, useChecks(`${sub} more`, 1)[0]);
  assert.equal(ready.status, 200, JSON.stringify(ready.d));
  assert.equal(ready.d.ok, true);
  assert.equal(ready.d.checked, false);
  assert.equal(ready.d.enrolled, false);
  assert.equal(ready.d.learning, true);
  assert.equal(ready.d.phase, "confirm");
  assert.deepEqual(ready.d.use, { added: 4, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  assert.equal(await count("mouse_use_windows", sub), 0, "still nothing collected");
  assert.equal(await count("mouse_topup_samples", sub), 4);
  st = await status(sub);
  assert.equal(st.phase, "confirm");
});

test("the passkey's confirmation moves them in, and the model is built from the pad's four then the work session's four", async () => {
  const sub = 7004;
  await padDone(sub);
  const nothing = await confirm(sub);
  assert.equal(nothing.status, 409, JSON.stringify(nothing.d));
  assert.equal(nothing.d.ok, false);
  assert.equal(nothing.d.error, "topup_incomplete");
  assert.equal(nothing.d.phase, "work");
  assert.deepEqual(nothing.d.work, { added: 0, needed: 4 });
  for (let i = 0; i < 2; i++) assert.equal((await task(sub, sample(`${sub} task ${i}`))).status, 202);
  const early = await confirm(sub);
  assert.equal(early.status, 409, JSON.stringify(early.d));
  assert.equal(early.d.phase, "work");
  assert.deepEqual(early.d.work, { added: 2, needed: 4 });
  assert.match(early.d.note, /work session/);
  for (let i = 2; i < 4; i++) assert.equal((await task(sub, sample(`${sub} task ${i}`))).status, 202);
  await sleep(300);
  assert.equal(trainingsOf(sub).length, 0);

  const done = await confirm(sub);
  assert.equal(done.status, 202, JSON.stringify(done.d));
  assert.equal(done.d.ok, true);
  assert.equal(done.d.training, true);
  const st = await built(sub);
  assert.equal(st.phase, "enrolled");
  assert.equal(st.workAdded, 0);
  assert.equal(trainingsOf(sub).length, 1);
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(tasks(sub)));
  assert.equal(await count("mouse_samples", sub), 8);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal((await rows("SELECT reason FROM training_jobs WHERE user_id = ? AND modality = 'mouse' ORDER BY id DESC LIMIT 1", sub))[0].reason, "enrol");
  // a trained profile takes no sample of the work session, with the caller's word or without, and the pad stays closed
  const after = await task(sub, sample(`${sub} task 9`));
  assert.equal(after.status, 409, JSON.stringify(after.d));
  assert.equal(after.d.error, "already_enrolled");
  assert.match(after.d.note, /work session/);
  const withWord = await call("POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} task 9`), source: "work", topUp: true });
  assert.equal(withWord.status, 409, JSON.stringify(withWord.d));
  assert.equal(withWord.d.error, "already_enrolled");
  assert.equal((await pad(sub, `${sub} pad 9`)).d.error, "already_enrolled");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  // with a model the checks are scored
  const scored = await check(sub, useChecks(`${sub} after`, 1)[0]);
  assert.equal(scored.status, 200, JSON.stringify(scored.d));
  assert.equal(scored.d.checked, true);
  assert.equal(scored.d.isSuspicious, false);
  assert.equal(scored.d.topUp, undefined);
  assert.equal(await count("mouse_use_windows", sub), 0);
  const twice = await confirm(sub);
  assert.equal(twice.status, 409, "confirmed once");
  assert.equal(twice.d.error, "topup_incomplete");
});

test("between the confirmation and the model (phase training) the enrolment takes no sample, and a failed build is queued again by the passkey", async () => {
  const sub = 7005;
  await padDone(sub);
  await workDone(sub);
  failFor.add(sub);
  assert.equal((await confirm(sub)).status, 202);
  let st = {};
  for (let i = 0; i < 150 && !st.trainingError; i++) { await sleep(100); st = await status(sub); }
  assert.ok(st.trainingError, `the build did not fail as the test asked:\n${log.slice(-1500)}`);
  assert.equal(st.enrolled, false);
  assert.equal(st.phase, "training");
  // the second half is on file: every answer says it is complete, so no client offers the tasks again (2026-11-30)
  assert.equal(st.workAdded, 4);
  assert.equal(st.useAdded, 4);
  const ob = (await call("GET", `/v1/users/${sub}/onboarding`, sub)).d;
  assert.equal(ob.mousePhase, "training");
  assert.deepEqual(ob.mouseUse, { added: 4, needed: 4 });
  const more = await task(sub, sample(`${sub} task 9`));
  assert.equal(more.status, 409, JSON.stringify(more.d));
  assert.equal(more.d.error, "work_full");
  assert.equal(more.d.phase, "training");
  assert.deepEqual(more.d.work, { added: 4, needed: 4 });
  const padMore = await pad(sub, `${sub} pad 9`);
  assert.equal(padMore.d.error, "pad_full");
  assert.equal(padMore.d.phase, "training");
  assert.deepEqual(padMore.d.work, { added: 4, needed: 4 }, "not { added: 0 } while the model is built");
  assert.deepEqual(padMore.d.use, { added: 4, needed: 4 });
  const checked = await check(sub, useChecks(`${sub} more`, 1)[0]);
  assert.equal(checked.status, 422, JSON.stringify(checked.d));
  assert.equal(checked.d.phase, "training");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  failFor.delete(sub);
  const again = await confirm(sub);
  assert.equal(again.status, 202, JSON.stringify(again.d));
  assert.equal(again.d.training, true);
  st = await built(sub);
  assert.equal(st.phase, "enrolled");
  assert.equal(await count("mouse_samples", sub), 8, "from the same eight samples");
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(tasks(sub)));
});

test("a lock drops the work session's samples: it starts again from its first task, and the pad's samples stay", async () => {
  const sub = 7006;
  await padDone(sub);
  for (let i = 0; i < 2; i++) assert.equal((await task(sub, sample(`${sub} task ${i}`))).status, 202);
  assert.equal((await status(sub)).workAdded, 2);
  assert.equal((await call("POST", "/v1/lock/set", sub, {})).status, 200);
  assert.equal(await count("mouse_topup_samples", sub), 0, "no movement from around a lock is learned");
  const locked = await task(sub, sample(`${sub} task 2`));
  assert.equal(locked.status, 423, JSON.stringify(locked.d));
  assert.equal(locked.d.error, "account_locked");
  assert.equal((await confirm(sub)).status, 423);
  assert.equal(await count("mouse_topup_samples", sub), 0, "a locked account adds nothing");
  assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);
  const st = await status(sub);
  assert.equal(st.phase, "work");
  assert.equal(st.workAdded, 0);
  assert.equal(await count("mouse_samples", sub), 4, "the pad's samples stay");
  assert.deepEqual((await confirm(sub)).d.work, { added: 0, needed: 4 });
  // four new tasks: the model is built from them, not from the two the lock dropped
  for (const [i, w] of tasks(sub, "after").entries()) {
    const r = await task(sub, w);
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.deepEqual(r.d.work, { added: i + 1, needed: 4 });
  }
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(tasks(sub, "after")));
});

test("a sample of the work session waits for the sitting at most, and a reset drops everything", async () => {
  const sub = 7007;
  await padDone(sub);
  for (let i = 0; i < 3; i++) assert.equal((await task(sub, sample(`${sub} task ${i}`))).status, 202);
  await write("UPDATE mouse_topup_samples SET created_at = ? WHERE user_id = ?", ago(50), sub);
  assert.equal((await status(sub)).workAdded, 3, "fifty minutes: they still wait");
  await write("UPDATE mouse_topup_samples SET created_at = ? WHERE user_id = ?", ago(70), sub);
  const old = await status(sub);
  assert.equal(old.workAdded, 0, "longer than the sitting: gone");
  assert.equal(old.phase, "work");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.deepEqual((await confirm(sub)).d.work, { added: 0, needed: 4 }, "and a passkey now confirms nothing");
  const next = await task(sub, sample(`${sub} task 3`));
  assert.deepEqual(next.d.work, { added: 1, needed: 4 }, "the count starts again");
  assert.equal((await call("POST", "/v1/mouse/reset", sub, {})).status, 200);
  assert.equal(await count("mouse_samples", sub), 0);
  assert.equal(await count("mouse_topup_samples", sub), 0, "a reset drops the work session's samples with the pad's");
  const st = await status(sub);
  assert.equal(st.phase, "pad");
  assert.equal(st.workAdded, 0);
  const closed = await task(sub, sample(`${sub} task 4`));
  assert.equal(closed.status, 409, JSON.stringify(closed.d));
  assert.equal(closed.d.error, "work_not_open", "the pad first again");
  assert.equal(closed.d.samplesOnFile, 0);
  await sleep(300);
  assert.equal(trainingsOf(sub).length, 0);
});

test("the onboarding answer says where the enrolment stands: pad, work, confirm, then enrolled", async () => {
  const sub = 7008;
  const at = async () => (await call("GET", `/v1/users/${sub}/onboarding`, sub)).d;
  assert.equal((await at()).mousePhase, "pad");
  await padDone(sub);
  let ob = await at();
  assert.equal(ob.mouseEnrolled, false);
  assert.equal(ob.mousePhase, "work");
  assert.deepEqual(ob.mouseUse, { added: 0, needed: 4 });
  assert.equal((await task(sub, sample(`${sub} task 0`))).status, 202);
  assert.deepEqual((await at()).mouseUse, { added: 1, needed: 4 });
  for (let i = 1; i < 4; i++) assert.equal((await task(sub, sample(`${sub} task ${i}`))).status, 202);
  ob = await at();
  assert.equal(ob.mousePhase, "confirm");
  assert.deepEqual(ob.mouseUse, { added: 4, needed: 4 });
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  ob = await at();
  assert.equal(ob.mouseEnrolled, true);
  assert.equal(ob.mousePhase, "enrolled");
});

test("a trained profile's top-up takes the work session's tasks, not ordinary use, and its confirmation rebuilds the model from the newest eight", async () => {
  const sub = 7009;
  await padDone(sub);
  await workDone(sub);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  // not open: a task is no top-up
  const shut = await task(sub, sample(`${sub} top 0`));
  assert.equal(shut.status, 409, JSON.stringify(shut.d));
  assert.equal(shut.d.error, "already_enrolled");
  const open = await call("POST", "/v1/mouse/topup/open", sub, {});
  assert.equal(open.status, 200, JSON.stringify(open.d));
  const until = open.d.topUp.until;
  assert.deepEqual(open.d.topUp, { open: true, until, added: 0, needed: 4, ready: false, mode: "work", sampleWindows: 55 });
  // the checks of ordinary use give it nothing
  const checks = useChecks(`${sub} use`, FULL);
  let d;
  for (const c of checks) d = (await check(sub, c)).d;
  assert.equal(d.checked, true, "the profile goes on judging");
  assert.deepEqual(d.topUp, { open: true, until, added: 0, needed: 4, ready: false, mode: "work", sampleWindows: 55 });
  assert.equal(await count("mouse_use_windows", sub), 0);
  assert.equal(await useState(sub), 0, "no collection was started");
  // the tasks do
  const tops = tasks(sub, "top");
  for (const [i, w] of tops.entries()) {
    const r = await task(sub, w);
    assert.equal(r.status, 200, JSON.stringify(r.d));
    assert.deepEqual(r.d.topUp, { open: true, until, added: i + 1, needed: 4, ready: i === 3, mode: "work", sampleWindows: 55 });
    assert.equal(r.d.work, undefined, "a top-up is not a first enrolment's work session");
  }
  const st = await status(sub);
  assert.equal(st.phase, "enrolled");
  assert.equal(st.topUpAdded, 4);
  assert.deepEqual(st.topUp, { open: true, until, added: 4, needed: 4, ready: true, mode: "work", sampleWindows: 55 });
  assert.equal(st.workAdded, 0, "a top-up is not a first enrolment's work session");
  for (const k of OLD_STATUS) assert.ok(k in st, `status field ${k}`);
  await sleep(300);
  assert.equal(trainingsOf(sub).length, 1, "no passkey after them: the model is as it was");
  const done = await confirm(sub);
  assert.equal(done.status, 202, JSON.stringify(done.d));
  assert.equal(done.d.training, true);
  for (let i = 0; i < 100 && trainingsOf(sub).length < 2; i++) await sleep(100);
  assert.equal(trainingsOf(sub).length, 2, `the model was not rebuilt:\n${log.slice(-2000)}`);
  // the newest eight in time order: the enrolment's four tasks, then the top-up's four
  modelIs(trainingsOf(sub)[1].positiveWindows, tasks(sub).concat(tops));
  await built(sub, 2);
  assert.equal(await count("mouse_samples", sub), 12);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal(await count("mouse_use_windows", sub), 0);
  assert.equal((await status(sub)).topUp, null, "the confirmation closes the top-up");
});

test("MOUSE_ENROL_FROM=use: the second half from ordinary use as before, and a sample of the work session is refused", async () => {
  const useUrl = await useServer();
  const sub = 7010;
  const before = await status(sub, useUrl);
  assert.equal(before.phase, "pad");
  assert.equal(before.secondHalf, "use");
  assert.equal(before.workAdded, 0);
  assert.equal(before.workNeeded, 0, "no work session to count");
  assert.equal(before.useNeeded, 4);
  const early = await task(sub, sample(`${sub} task 0`), useUrl);
  assert.equal(early.status, 409, JSON.stringify(early.d));
  assert.equal(early.d.ok, false);
  assert.equal(early.d.error, "work_not_open");
  assert.equal(early.d.phase, "pad");
  assert.equal(early.d.secondHalf, "use");
  let last;
  for (let i = 0; i < 4; i++) { last = await pad(sub, `${sub} pad ${i}`, useUrl); assert.equal(last.status, 202, JSON.stringify(last.d)); }
  assert.equal(last.d.phase, "use", "the pad's last sample starts the collection from ordinary use");
  assert.equal(last.d.secondHalf, "use");
  assert.equal(last.d.work, undefined);
  assert.deepEqual(last.d.use, { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  const inUse = await task(sub, sample(`${sub} task 0`), useUrl);
  assert.equal(inUse.status, 409, JSON.stringify(inUse.d));
  assert.equal(inUse.d.error, "work_not_open");
  assert.equal(inUse.d.phase, "use");
  assert.equal(inUse.d.secondHalf, "use");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  // the checks give the rest, as before the work session
  const checks = useChecks(`${sub} use`, FULL);
  let d;
  for (const c of checks) d = (await callAt(useUrl, "POST", "/v1/mouse/check", sub, { windows: c })).d;
  assert.equal(d.learning, true);
  assert.equal(d.phase, "confirm");
  assert.deepEqual(d.use, { added: 4, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  const st = await status(sub, useUrl);
  assert.equal(st.phase, "confirm");
  assert.equal(st.useAdded, 4);
  assert.equal(st.workAdded, 0);
  assert.equal((await confirm(sub, useUrl)).status, 202);
  await built(sub, 1, useUrl);
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(collected(checks).samples));
});

test("MOUSE_ENROL_USE_SAMPLES=0: eight pad samples and no second half, so no work session; its samples are kept whole as before", async () => {
  const padOnly = await start({ MOUSE_ENROL_USE_SAMPLES: "0" });
  const sub = 7011;
  const st = await status(sub, padOnly);
  assert.equal(st.secondHalf, null);
  assert.equal(st.workNeeded, 0);
  assert.equal(st.padSamples, 8);
  const work = await task(sub, sample(`${sub} task 0`), padOnly);
  assert.equal(work.status, 409, JSON.stringify(work.d));
  assert.equal(work.d.error, "work_not_open");
  assert.equal(work.d.secondHalf, null);
  // two sessions of 110 windows, then four samples of 55: 440 windows, and the last builds the model
  const sessions = [0, 1].map((i) => windowsOf(stream(1140, `${sub} long ${i}`))).concat([0, 1, 2, 3].map((i) => sample(`${sub} pad ${i}`)));
  let r;
  for (const [i, w] of sessions.entries()) {
    r = await callAt(padOnly, "POST", "/v1/mouse/enroll", sub, { windows: w });
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.equal(!!r.d.training, i === sessions.length - 1, `sample ${i}`);
  }
  assert.deepEqual((await rows("SELECT window_count FROM mouse_samples WHERE user_id = ? ORDER BY id", sub)).map((x) => x.window_count), [110, 110, 55, 55, 55, 55]);
  assert.ok(r.d.jobId, "the build is queued");
  await built(sub, 1, padOnly);
  assert.deepEqual(trainingsOf(sub)[0].positiveWindows, sessions.flat(), "the 440 windows of the six samples, whole and in order");
  // its top-up is the work session's tasks all the same, of exactly 55 windows: a top-up is half a profile of 55-window
  // samples, and no pad sample is one, with the gateway's word or without
  assert.equal((await callAt(padOnly, "POST", "/v1/mouse/topup/open", sub, {})).status, 200);
  const padTop = await callAt(padOnly, "POST", "/v1/mouse/enroll", sub, { windows: windowsOf(stream(1140, `${sub} long top`)), topUp: true });
  assert.equal(padTop.status, 409, JSON.stringify(padTop.d));
  assert.equal(padTop.d.error, "already_enrolled");
  const longTop = await task(sub, windowsOf(stream(1140, `${sub} long top`)), padOnly);
  assert.equal(longTop.status, 422, JSON.stringify(longTop.d));
  const top = await task(sub, sample(`${sub} top 0`), padOnly);
  assert.equal(top.status, 200, JSON.stringify(top.d));
  assert.equal(top.d.topUp.mode, "work");
  assert.deepEqual((await rows("SELECT window_count, source FROM mouse_topup_samples WHERE user_id = ?", sub)), [{ window_count: 55, source: "work" }]);
});

// ---- regressions of the review of 2026-11-30 (its probe: four work samples of 110 windows left no pad window in the
// model; one pad sample of 440 windows enrolled a user with no work session and no passkey; requests at once; a change
// of MOUSE_ENROL_FROM in the middle of an enrolment mixed the halves)

test("four work samples of 110 windows are refused, so the model keeps the pad's four", async () => {
  const sub = 7013;
  await padDone(sub);
  for (const i of [0, 1, 2, 3]) {
    const r = await task(sub, windowsOf(stream(1140, `${sub} big task ${i}`)));
    assert.equal(r.status, 422, JSON.stringify(r.d));
  }
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal((await confirm(sub)).d.error, "topup_incomplete");
  await workDone(sub);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(tasks(sub)));
});

test("a pad sample of a first enrolment is its last 55 windows: one of 440 builds no model, and only the passkey's confirmation does", async () => {
  const sub = 7014;
  const huge = windowsOf(stream(4440, `${sub} huge pad`));
  assert.equal(huge.length, 440);
  const first = await call("POST", "/v1/mouse/enroll", sub, { windows: huge });
  assert.equal(first.status, 202, JSON.stringify(first.d));
  assert.equal(first.d.phase, "pad");
  assert.equal(first.d.samplesOnFile, 1);
  assert.equal(first.d.sessionWindows, 55);
  assert.equal(first.d.training, undefined, "no model is queued");
  assert.equal(first.d.jobId, undefined);
  const stored = await rows("SELECT windows, window_count FROM mouse_samples WHERE user_id = ?", sub);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].window_count, 55);
  assert.deepEqual(JSON.parse(stored[0].windows), huge.slice(-55), "its last 55 windows, as the pad cuts a sample");
  // three more of 110: each its last 55, and the fourth opens the work session
  let last;
  for (const i of [1, 2, 3]) {
    last = await call("POST", "/v1/mouse/enroll", sub, { windows: windowsOf(stream(1140, `${sub} pad long ${i}`)) });
    assert.equal(last.status, 202, JSON.stringify(last.d));
    assert.equal(last.d.training, undefined);
  }
  assert.equal(last.d.phase, "work");
  assert.equal(last.d.totalWindows, 220);
  assert.deepEqual((await rows("SELECT window_count FROM mouse_samples WHERE user_id = ?", sub)).map((x) => x.window_count), [55, 55, 55, 55]);
  await sleep(500);
  const st = await status(sub);
  assert.equal(st.enrolled, false);
  assert.equal(st.training, false);
  assert.equal(st.phase, "work");
  assert.equal(trainingsOf(sub).length, 0);
  assert.equal((await rows("SELECT COUNT(*) AS n FROM training_jobs WHERE user_id = ?", sub))[0].n, 0, "nothing was queued");
});

test("requests at once: two confirmations move the samples once, the same task twice is kept once, and six tasks fill four places", async () => {
  for (const sub of [7015, 7016, 7017]) {
    await padDone(sub);
    await workDone(sub);
    const both = await Promise.all([confirm(sub), confirm(sub)]);
    assert.ok(both.some((x) => x.status === 202), JSON.stringify(both.map((x) => x.d)));
    assert.ok(both.every((x) => x.status === 202 || x.status === 409), JSON.stringify(both.map((x) => x.d)));
    assert.equal(await count("mouse_samples", sub), 8, "the four samples were moved once");
    assert.equal(await count("mouse_topup_samples", sub), 0);
    await built(sub);
    for (const t of trainingsOf(sub)) modelIs(t.positiveWindows, pads(sub).concat(tasks(sub)));
  }
  const same = 7018;
  await padDone(same);
  const w = sample(`${same} the same task`);
  const twice = await Promise.all([task(same, w), task(same, w)]);
  assert.deepEqual(twice.map((x) => x.status).sort(), [202, 422], JSON.stringify(twice.map((x) => x.d)));
  assert.equal(await count("mouse_topup_samples", same), 1, "the same movement is kept once");
  const six = 7019;
  await padDone(six);
  const answers = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => task(six, sample(`${six} task ${i}`))));
  assert.equal(answers.filter((x) => x.status === 202).length, 4, JSON.stringify(answers.map((x) => x.d)));
  assert.ok(answers.filter((x) => x.status !== 202).every((x) => x.status === 409 && x.d.error === "work_full"));
  assert.deepEqual(answers.filter((x) => x.status === 202).map((x) => x.d.work.added).sort(), [1, 2, 3, 4]);
  assert.equal(await count("mouse_topup_samples", six), 4, "never more than four wait");
  const st = await status(six);
  assert.equal(st.phase, "confirm");
  assert.equal(st.workAdded, 4);
});

test("each waiting sample says where it comes from: the work session's (a first enrolment's or a top-up's), and ordinary use's", async () => {
  const sub = 7020;
  await padDone(sub);
  assert.equal((await task(sub, sample(`${sub} task 0`))).status, 202);
  assert.deepEqual((await rows("SELECT source FROM mouse_topup_samples WHERE user_id = ?", sub)).map((x) => x.source), ["work"]);
  const trainedSub = 7021;
  await padDone(trainedSub);
  await workDone(trainedSub);
  assert.equal((await confirm(trainedSub)).status, 202);
  await built(trainedSub);
  assert.equal((await call("POST", "/v1/mouse/topup/open", trainedSub, {})).status, 200);
  for (const c of useChecks(`${trainedSub} top`, 4)) await check(trainedSub, c);   // until 30 Nov: the first remembered, then 60 windows, one sample
  assert.equal(await count("mouse_topup_samples", trainedSub), 0, "the checks gave the top-up nothing");
  // a pad sample with the gateway's word (a client that made its top-up on the pad) is no top-up sample now
  const word = await call("POST", "/v1/mouse/enroll", trainedSub, { windows: sample(`${trainedSub} top pad`), topUp: true });
  assert.equal(word.status, 409, JSON.stringify(word.d));
  assert.equal(word.d.error, "already_enrolled");
  const top = await task(trainedSub, sample(`${trainedSub} top 0`));
  assert.equal(top.status, 200, JSON.stringify(top.d));
  assert.equal(top.d.topUp.added, 1);
  assert.deepEqual((await rows("SELECT source FROM mouse_topup_samples WHERE user_id = ? ORDER BY id", trainedSub)).map((x) => x.source), ["work"]);
  assert.equal((await status(trainedSub)).topUpAdded, 1);
  // and ordinary use's: the second half of a first enrolment with MOUSE_ENROL_FROM=use, collected from the checks
  const useUrl = await useServer();
  const useSub = 7028;
  await padDone(useSub, useUrl);
  for (const c of useChecks(`${useSub} use`, 4)) assert.equal((await callAt(useUrl, "POST", "/v1/mouse/check", useSub, { windows: c })).status, 200);
  assert.deepEqual((await rows("SELECT source FROM mouse_topup_samples WHERE user_id = ?", useSub)).map((x) => x.source), ["use"]);
});

test("a change from MOUSE_ENROL_FROM=use to the work session in the middle of an enrolment (this deploy): the samples of ordinary use are not taken as tasks", async () => {
  const useUrl = await useServer();
  const sub = 7022;
  await padDone(sub, useUrl);
  // two samples of ordinary use collected under the old setting (the first check remembered, then 120 windows)
  for (const c of useChecks(`${sub} use`, 7)) assert.equal((await callAt(useUrl, "POST", "/v1/mouse/check", sub, { windows: c })).status, 200);
  assert.equal((await status(sub, useUrl)).useAdded, 2);
  assert.deepEqual((await rows("SELECT source FROM mouse_topup_samples WHERE user_id = ?", sub)).map((x) => x.source), ["use", "use"]);
  // the work session's server counts none of them
  const st = await status(sub);
  assert.equal(st.phase, "work");
  assert.equal(st.workAdded, 0);
  assert.equal(st.useAdded, 0);
  assert.deepEqual((await call("GET", `/v1/users/${sub}/onboarding`, sub)).d.mouseUse, { added: 0, needed: 4 });
  assert.deepEqual((await confirm(sub)).d.work, { added: 0, needed: 4 }, "and confirms none of them");
  for (const [i, w] of tasks(sub).entries()) {
    const r = await task(sub, w);
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.deepEqual(r.d.work, { added: i + 1, needed: 4 });
  }
  assert.equal(await count("mouse_topup_samples", sub), 6, "the two of ordinary use still wait, ignored");
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(tasks(sub)));
  assert.equal(await count("mouse_samples", sub), 8);
  assert.equal(await count("mouse_topup_samples", sub), 0, "the ignored ones are dropped at the confirmation");
});

// A lock and a sample at once (2026-11-30). The lock deletes what waits (lib/lock.js), but a sample that had passed the
// route's look at the lock a moment before it was stored after those deletes, and waited through the lock. Now the lock
// and the sample run in the user's own transaction (lib/userTx.js) and the sample looks at the lock again inside it, so
// whichever comes first nothing waits once both are done. Many rounds, each a sample and a lock sent together.
const lockSet = (sub, url = base) => callAt(url, "POST", "/v1/lock/set", sub, {});
const lockClear = (sub, url = base) => callAt(url, "POST", "/v1/lock/clear", sub, {});
const ROUNDS = 25;
async function raceLock(sub, send, url = base) {
  const seen = { handled: 0, refused: 0 };
  for (let i = 0; i < ROUNDS; i++) {
    const [s, l] = await Promise.all([send(i), lockSet(sub, url)]);
    assert.equal(l.status, 200, JSON.stringify(l.d));
    assert.ok([200, 202, 423].includes(s.status), `round ${i}: ${s.status} ${JSON.stringify(s.d)}`);
    if (s.status === 423) { assert.equal(s.d.error === "account_locked" || s.d.locked === true, true); seen.refused++; } else seen.handled++;   // handled: stored before the lock (and deleted by it), or nothing stored
    assert.equal(await count("mouse_topup_samples", sub), 0, `round ${i}: a sample waits after the lock (answered ${s.status})`);
    assert.equal(await count("mouse_use_windows", sub), 0, `round ${i}: windows wait after the lock (answered ${s.status})`);
    assert.equal((await lockClear(sub, url)).status, 200);
  }
  return seen;
}

test("a lock and a sample of the work session at once: whichever comes first, nothing waits after the lock", async () => {
  const sub = 7024;
  await padDone(sub);
  const seen = await raceLock(sub, (i) => task(sub, sample(`${sub} race ${i}`)));
  console.log(`[lock race, work session] ${ROUNDS} rounds: sample handled ${seen.handled}, refused as locked ${seen.refused}`);
  // after the rounds the work session goes on as before
  await workDone(sub);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(tasks(sub)));
});

test("a lock and a check of the collection from ordinary use at once (MOUSE_ENROL_FROM=use): nothing waits after the lock", async () => {
  const useUrl = await useServer();
  const sub = 7025;
  await padDone(sub, useUrl);
  // checks of a page as its user moves on; each round's first is only remembered (a lock forgets what was), and the
  // windows it stores must go with the lock all the same
  const seen = await raceLock(sub, (i) => callAt(useUrl, "POST", "/v1/mouse/check", sub, { windows: useChecks(`${sub} race ${i}`, 1)[0] }), useUrl);
  console.log(`[lock race, ordinary use] ${ROUNDS} rounds: check handled ${seen.handled}, refused as locked ${seen.refused}`);
});

test("a lock and a top-up's task at once, and a lock and a check while the top-up is open: nothing waits after the lock", async () => {
  const sub = 7026;
  await padDone(sub);
  await workDone(sub);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 200);
  // the lock drops what waits and leaves the top-up open (the passkey that lifts it says who is there), so each round's
  // task is the first of the top-up again, or refused as locked
  const tasksSeen = await raceLock(sub, (i) => task(sub, sample(`${sub} top race ${i}`)));
  const checks = await raceLock(sub, (i) => check(sub, useChecks(`${sub} top check race ${i}`, 1)[0]));
  console.log(`[lock race, top-up] ${ROUNDS} rounds each: tasks ${tasksSeen.handled}/${tasksSeen.refused}, checks ${checks.handled}/${checks.refused} (handled / refused as locked)`);
  assert.equal(await count("mouse_samples", sub), 8, "the profile's samples are as they were");
  assert.equal((await task(sub, sample(`${sub} top after`))).status, 200, "the top-up goes on after the lock");
});

test("a lock and the confirmation at once: either the samples were confirmed first, or the confirmation is refused and nothing waits", async () => {
  const outcome = { confirmed: 0, refused: 0 };
  for (let k = 0; k < 6; k++) {
    const sub = 7030 + k;
    await padDone(sub);
    await workDone(sub);
    const [c, l] = await Promise.all([confirm(sub), lockSet(sub)]);
    assert.equal(l.status, 200);
    assert.ok(c.status === 202 || c.status === 423, JSON.stringify(c.d));
    assert.equal(await count("mouse_topup_samples", sub), 0, "nothing waits after the lock");
    assert.equal(await count("mouse_samples", sub), c.status === 202 ? 8 : 4, "moved only by a confirmation that came first");
    if (c.status === 202) outcome.confirmed++; else { outcome.refused++; assert.equal(c.d.error, "account_locked"); }
    assert.equal((await lockClear(sub)).status, 200);
  }
  console.log(`[lock race, confirmation] 6 users: confirmed before the lock ${outcome.confirmed}, refused ${outcome.refused}`);
});

// A reset, or a top-up's opening, and a sample at once (2026-11-30). Both delete what waits, and until then ran outside
// the user's transaction: a sample stored while they ran escaped their deletes (the review's probe: a work sample sent
// with a reset was still waiting after it in 16 of 20 rounds). Now the end is always that of one order or the other:
// the sample first, and deleted, or after, and refused or the first of what comes next. Each round checks that the
// answers and what is left agree with one of the two. The reset (or the opening) leaves 0 to 7 ms after the sample, a
// different delay each round, so that it also comes while the sample is being handled.
const reset = (sub) => call("POST", "/v1/mouse/reset", sub, {});
const later = (i, send) => sleep(i % 8).then(send);

test("a reset and a sample of the work session at once: nothing waits after the reset", async () => {
  const seen = { before: 0, after: 0 };
  for (let i = 0; i < ROUNDS; i++) {
    const sub = 7040 + i;
    await padDone(sub);
    const [t, r] = await Promise.all([task(sub, sample(`${sub} task`)), later(i, () => reset(sub))]);
    assert.equal(r.status, 200, JSON.stringify(r.d));
    assert.equal(r.d.removedSessions, 4);
    if (t.status === 202) seen.before++;   // stored before the reset, which deleted it
    else {   // after it: the pad comes first again
      assert.equal(t.status, 409, JSON.stringify(t.d));
      assert.equal(t.d.error, "work_not_open");
      seen.after++;
    }
    assert.equal(await count("mouse_topup_samples", sub), 0, `round ${i}: a sample of the work session waits after the reset (answered ${t.status})`);
    assert.equal(await count("mouse_samples", sub), 0, `round ${i}: samples on file after the reset`);
    assert.equal((await status(sub)).phase, "pad");
  }
  console.log(`[reset race, work session] ${ROUNDS} rounds: sample before the reset ${seen.before}, after it ${seen.after}`);
});

test("a reset and a pad sample at once: nothing from before the reset outlives it, and a sample after it is the first of a new enrolment", async () => {
  const seen = { before: 0, after: 0 };
  for (let i = 0; i < ROUNDS; i++) {
    const sub = 7070 + i;
    for (let k = 0; k < 2; k++) assert.equal((await pad(sub, `${sub} pad ${k}`)).status, 202);
    const [p, r] = await Promise.all([pad(sub, `${sub} pad 2`), later(i, () => reset(sub))]);
    assert.equal(p.status, 202, JSON.stringify(p.d));
    assert.equal(r.status, 200, JSON.stringify(r.d));
    const onFile = await rows("SELECT windows FROM mouse_samples WHERE user_id = ?", sub);
    if (!onFile.length) {   // the pad sample first: the reset removed it with the two before it
      assert.equal(p.d.samplesOnFile, 3, `round ${i}`);
      assert.equal(r.d.removedSessions, 3, `round ${i}`);
      seen.before++;
    } else {   // after the reset: the only sample on file, and counted as the first
      assert.equal(onFile.length, 1, `round ${i}`);
      assert.equal(p.d.samplesOnFile, 1, `round ${i}: the sample was counted with samples the reset removed`);
      assert.equal(r.d.removedSessions, 2, `round ${i}`);
      assert.deepEqual(JSON.parse(onFile[0].windows), sample(`${sub} pad 2`));
      seen.after++;
    }
  }
  console.log(`[reset race, pad] ${ROUNDS} rounds: sample before the reset ${seen.before}, after it ${seen.after}`);
});

test("a top-up's opening and a top-up sample at once: the sample is dropped by the opening or is the new top-up's", async () => {
  const sub = 7100;
  await padDone(sub);
  await workDone(sub);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  const open = () => call("POST", "/v1/mouse/topup/open", sub, {});
  const top = (seed) => task(sub, sample(seed));   // a top-up's task (2026-11-30)
  const seen = { before: 0, after: 0 };
  for (let i = 0; i < ROUNDS; i++) {
    assert.equal((await open()).status, 200);
    assert.equal((await top(`${sub} top ${i} a`)).status, 200);   // one waits in this top-up
    const [s, o] = await Promise.all([top(`${sub} top ${i} b`), later(i, open)]);
    assert.equal(s.status, 200, JSON.stringify(s.d));
    assert.equal(o.status, 200, JSON.stringify(o.d));
    const waiting = await count("mouse_topup_samples", sub);
    if (!waiting) {   // the sample first, beside the one waiting: the opening dropped both
      assert.equal(s.d.topUp.added, 2, `round ${i}`);
      seen.before++;
    } else {   // after the opening: the new top-up's only sample
      assert.equal(waiting, 1, `round ${i}`);
      assert.equal(s.d.topUp.added, 1, `round ${i}: the sample was counted with one the opening dropped`);
      assert.equal(s.d.topUp.until, o.d.topUp.until, `round ${i}: and in the new top-up's hour`);
      seen.after++;
    }
  }
  console.log(`[opening race, top-up] ${ROUNDS} rounds: sample before the opening ${seen.before}, after it ${seen.after}`);
  assert.equal(await count("mouse_samples", sub), 8, "the profile's samples are as they were");
});

test("a trained profile's top-up task is exactly 55 windows, so the rebuilt model keeps the four samples before it", async () => {
  const sub = 7027;
  await padDone(sub);
  await workDone(sub);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 200);
  // until 30 Nov a longer top-up sample was cut to its last 55 windows; a task of another size is refused, as in the
  // enrolment's work session
  const long = await task(sub, windowsOf(stream(1140, `${sub} long top`)));
  assert.equal(long.status, 422, JSON.stringify(long.d));
  assert.equal(long.d.have, 110);
  assert.equal(long.d.needWindows, 55);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  const tops = tasks(sub, "top");
  for (const [i, w] of tops.entries()) {
    const r = await task(sub, w);
    assert.equal(r.status, 200, JSON.stringify(r.d));
    assert.equal(r.d.topUp.added, i + 1);
    assert.equal(r.d.sessionWindows, 55);
  }
  assert.deepEqual((await rows("SELECT window_count FROM mouse_topup_samples WHERE user_id = ? ORDER BY id", sub)).map((x) => x.window_count), [55, 55, 55, 55]);
  assert.equal((await confirm(sub)).status, 202);
  for (let i = 0; i < 100 && trainingsOf(sub).length < 2; i++) await sleep(100);
  assert.equal(trainingsOf(sub).length, 2, `the model was not rebuilt:\n${log.slice(-2000)}`);
  // the newest eight samples in time order: the work session's four (earlier), then the top-up's four
  modelIs(trainingsOf(sub)[1].positiveWindows, tasks(sub).concat(tops));
  await built(sub, 2);
});

test("a top-up's tasks at once: the same task twice is kept once, six fill four places, two confirmations move them once", async () => {
  const sub = 7101;
  await padDone(sub);
  await workDone(sub);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 200);
  const w = sample(`${sub} the same top`);
  const twice = await Promise.all([task(sub, w), task(sub, w)]);
  assert.deepEqual(twice.map((x) => x.status).sort(), [200, 422], JSON.stringify(twice.map((x) => x.d)));
  assert.equal(await count("mouse_topup_samples", sub), 1, "the same movement is kept once");
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 200);   // the passkey again: from nothing
  const answers = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => task(sub, sample(`${sub} top ${i}`))));
  const kept = answers.filter((x) => x.status === 200);
  assert.equal(kept.length, 4, JSON.stringify(answers.map((x) => x.d)));
  assert.ok(answers.filter((x) => x.status !== 200).every((x) => x.status === 409 && x.d.error === "topup_full"), JSON.stringify(answers.map((x) => x.d)));
  assert.deepEqual(kept.map((x) => x.d.topUp.added).sort(), [1, 2, 3, 4]);
  assert.equal(await count("mouse_topup_samples", sub), 4, "never more than four wait");
  const both = await Promise.all([confirm(sub), confirm(sub)]);
  assert.deepEqual(both.map((x) => x.status).sort(), [202, 409], JSON.stringify(both.map((x) => x.d)));
  assert.equal(await count("mouse_samples", sub), 12, "the four were moved once");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  await built(sub, 2);
});

test("and back (a rollback to MOUSE_ENROL_FROM=use): the work session's samples are not taken as ordinary use", async () => {
  const useUrl = await useServer();
  const sub = 7023;
  await padDone(sub);
  for (let i = 0; i < 3; i++) assert.equal((await task(sub, sample(`${sub} task ${i}`))).status, 202);
  const st = await status(sub, useUrl);
  assert.equal(st.phase, "use");
  assert.equal(st.useAdded, 0, "three tasks wait, none of them ordinary use");
  assert.deepEqual((await callAt(useUrl, "POST", "/v1/mouse/topup/confirm", sub, {})).d.topUp, { added: 0, needed: 4 });
  const checks = useChecks(`${sub} use`, FULL);
  let d;
  for (const c of checks) d = (await callAt(useUrl, "POST", "/v1/mouse/check", sub, { windows: c })).d;
  assert.equal(d.phase, "confirm");
  assert.deepEqual(d.use, { added: 4, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  assert.equal((await callAt(useUrl, "POST", "/v1/mouse/topup/confirm", sub, {})).status, 202);
  await built(sub, 1, useUrl);
  modelIs(trainingsOf(sub)[0].positiveWindows, pads(sub).concat(collected(checks).samples));
  assert.equal(await count("mouse_topup_samples", sub), 0);
});
