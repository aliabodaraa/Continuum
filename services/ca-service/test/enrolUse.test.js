// Half of a mouse enrolment comes from ordinary use (2026-11-27), through the real server (server.js) with synthetic
// data only: a stub for the gateway's key set, a stub model service, and a throwaway database.
// A profile from one sitting on the pad turned its own user down at every check; a profile of four pad samples and four
// samples of his ordinary use did not (COORDINATION.md, 27 Nov). So:
//   - the pad gives four samples and takes no more
//   - then the user's checks, which no model can score yet, give the rest: each distinct window once, in the order it
//     arrives, a sample every 55, and the samples wait outside the profile's
//   - the confirmation (the gateway calls it after a passkey) moves them in, and the model is built from the pad's four
//     then the four of ordinary use
//   - nothing is confirmed early; before the pad's samples a check collects nothing; movement already on file is not
//     taken as ordinary use
//   - a lock drops what was collected, and a sample waits an hour at most
//   - a trained profile's top-up, opened with the caller's word, collects the same way from the checks the profile
//     accepted, and the confirmation rebuilds the model from the newest eight; a suspicious check gives nothing
//   - MOUSE_ENROL_USE_SAMPLES=0 keeps the enrolment of eight pad samples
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
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ca-enrol-use-"));
const DB_PATH = path.join(DIR, "server.db");
process.env.DB_PATH = DB_PATH;
const PG = require("./pg");
const ON_PG = !!PG.BASE;
process.env.STORAGE = ON_PG ? "postgres" : "sqlite";
let PG_URL = "";
const db = require("../db");
const mouse = require("../lib/mouse");
const Database = require("better-sqlite3");
const { sample, useChecks, samplesOf } = require("./useChecks");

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
// every window 0.95, or 0.05 for the users a test lists in `low` (below the stub's threshold of 0.3)
const trained = [], low = new Set(), failFor = new Set();   // failFor: users whose training the model service refuses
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
      const s = low.has(Number(b.userId)) ? 0.05 : 0.95;
      return res.end(JSON.stringify({ model_loaded: true, prediction: b.windows.map(() => [1 - s, s]) }));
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

test.before(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
  if (ON_PG) { PG_URL = await PG.freshDatabase("ca_enrol_use"); process.env.DATABASE_URL = PG_URL; }
  delete process.env.MOUSE_ENROL_USE_SAMPLES;   // as deployed: half of the enrolment from ordinary use
  base = await start({});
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
// Straight from the database, beside the service (as test/topUp.test.js).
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
const count = async (table, sub, where = "") => (await rows(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?${where}`, sub))[0].n;
const status = async (sub) => (await call("GET", `/v1/mouse/status/${sub}`, sub)).d;
const pad = (sub, seed) => call("POST", "/v1/mouse/enroll", sub, { windows: sample(seed) });
const check = (sub, windows) => call("POST", "/v1/mouse/check", sub, { windows });
const confirm = (sub) => call("POST", "/v1/mouse/topup/confirm", sub, {});
const trainingsOf = (sub) => trained.filter((x) => String(x.userId) === String(sub));
async function padDone(sub) {
  for (let i = 0; i < 4; i++) assert.equal((await pad(sub, `${sub} pad ${i}`)).status, 202);
}
async function built(sub, n = 1) {
  let st = {};
  for (let i = 0; i < 100 && !(st.enrolled && !st.training && trainingsOf(sub).length >= n); i++) { await sleep(100); st = await status(sub); }
  assert.equal(st.enrolled, true, `the profile was not built:\n${log.slice(-2000)}`);
  return st;
}
// A whole enrolment: the pad, nine checks of ordinary use (220 distinct windows), the confirmation.
async function enrolled(sub) {
  await padDone(sub);
  const checks = useChecks(`${sub} use`, 9);
  for (const w of checks) assert.equal((await check(sub, w)).status, 200);
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  return samplesOf(checks).samples;
}

test("the settings: half of the eight samples from the pad, half from ordinary use", () => {
  assert.equal(mouse.SAMPLES_REQUIRED, 8);
  assert.equal(mouse.ENROL_PAD_SAMPLES, 4);
  assert.equal(mouse.ENROL_USE_SAMPLES, 4);
});

test("a first enrolment: the pad gives four samples and takes no more", async () => {
  const sub = 6001;
  const before = await status(sub);
  assert.equal(before.phase, "pad");
  assert.equal(before.padSamples, 4);
  assert.equal(before.useNeeded, 4);
  for (let i = 0; i < 3; i++) {
    const r = await pad(sub, `${sub} pad ${i}`);
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.equal(r.d.phase, "pad");
    assert.equal(r.d.samplesOnFile, i + 1);
    assert.equal(r.d.padSamples, 4);
    assert.ok(!r.d.training);
  }
  // no model yet and the pad not finished: a check collects nothing
  const early = await check(sub, useChecks(`${sub} early`, 1)[0]);
  assert.equal(early.status, 422, JSON.stringify(early.d));
  assert.equal(early.d.enrolled, false);
  assert.equal(early.d.phase, "pad");
  assert.equal(await count("mouse_use_windows", sub), 0);

  const last = await pad(sub, `${sub} pad 3`);
  assert.equal(last.status, 202, JSON.stringify(last.d));
  assert.equal(last.d.phase, "use", "the fourth pad sample starts the collection from ordinary use");
  assert.deepEqual(last.d.use, { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  assert.ok(!last.d.training && !last.d.trained);
  const fifth = await pad(sub, `${sub} pad 4`);
  assert.equal(fifth.status, 409, JSON.stringify(fifth.d));
  assert.equal(fifth.d.error, "pad_full");
  assert.equal(fifth.d.phase, "use");
  assert.equal(await count("mouse_samples", sub), 4);
  await sleep(500);
  assert.equal(trainingsOf(sub).length, 0, "four pad samples build no model");
  const st = await status(sub);
  assert.equal(st.phase, "use");
  assert.equal(st.enrolled, false);
  assert.equal(st.training, false);
  assert.equal(st.samplesOnFile, 4);
});

test("the checks give the other four: each distinct window once, a sample every 55, and they wait for the confirmation", async () => {
  const sub = 6002;
  await padDone(sub);
  const checks = useChecks(`${sub} use`, 9);   // 60 windows, then 20 new ones with each check: 220 in all
  const first = await check(sub, checks[0]);
  assert.equal(first.status, 200, JSON.stringify(first.d));
  assert.equal(first.d.checked, false);
  assert.equal(first.d.enrolled, false);
  assert.equal(first.d.learning, true);
  assert.equal(first.d.phase, "use");
  assert.deepEqual(first.d.use, { added: 1, needed: 4, pendingWindows: 5, sampleWindows: 55 });
  // the same check again (a page sends its last windows with every check): nothing new
  const again = await check(sub, checks[0]);
  assert.deepEqual(again.d.use, { added: 1, needed: 4, pendingWindows: 5, sampleWindows: 55 });
  assert.equal(await count("mouse_use_windows", sub), 60);
  let d;
  for (let k = 1; k < 9; k++) d = (await check(sub, checks[k])).d;
  assert.equal(d.phase, "confirm");
  assert.deepEqual(d.use, { added: 4, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  assert.equal(await count("mouse_use_windows", sub), 220, "each distinct window once");
  assert.equal(await count("mouse_topup_samples", sub), 4);
  assert.equal(await count("mouse_samples", sub), 4, "they wait outside the profile's samples");
  // they hold the distinct windows in the order they arrived, 55 to a sample
  const want = samplesOf(checks).samples;
  const waiting = await rows("SELECT windows FROM mouse_topup_samples WHERE user_id = ? ORDER BY id", sub);
  waiting.forEach((r, k) => assert.deepEqual(JSON.parse(r.windows), want[k], `sample ${k}`));
  // four wait: more movement is not collected
  const more = await check(sub, useChecks(`${sub} more`, 1)[0]);
  assert.equal(more.d.phase, "confirm");
  assert.equal(await count("mouse_use_windows", sub), 220);
  await sleep(500);
  assert.equal(trainingsOf(sub).length, 0, "no passkey confirmed them: no model");
  const st = await status(sub);
  assert.equal(st.phase, "confirm");
  assert.equal(st.useAdded, 4);
  assert.equal(st.enrolled, false);
});

test("the confirmation moves them in, and the model is built from the pad's four then the four of ordinary use", async () => {
  const sub = 6003;
  await padDone(sub);
  const nothing = await confirm(sub);
  assert.equal(nothing.status, 409, JSON.stringify(nothing.d));
  assert.equal(nothing.d.error, "topup_incomplete");
  assert.deepEqual(nothing.d.topUp, { added: 0, needed: 4 });
  const checks = useChecks(`${sub} use`, 9);
  for (let k = 0; k < 5; k++) await check(sub, checks[k]);   // 140 windows: two samples
  const early = await confirm(sub);
  assert.equal(early.status, 409, JSON.stringify(early.d));
  assert.deepEqual(early.d.topUp, { added: 2, needed: 4 });
  for (let k = 5; k < 9; k++) await check(sub, checks[k]);

  const done = await confirm(sub);
  assert.equal(done.status, 202, JSON.stringify(done.d));
  assert.equal(done.d.training, true);
  const st = await built(sub);
  assert.equal(st.phase, "enrolled");
  assert.equal(trainingsOf(sub).length, 1);
  const used = trainingsOf(sub)[0].positiveWindows;
  assert.equal(used.length, 440);
  const want = [0, 1, 2, 3].map((i) => sample(`${sub} pad ${i}`)).concat(samplesOf(checks).samples);
  want.forEach((s, k) => assert.deepEqual(used.slice(k * 55, k * 55 + 55), s, `sample ${k} of the model`));
  assert.equal(await count("mouse_samples", sub), 8);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal(await count("mouse_use_windows", sub), 0, "the collection is emptied");
  assert.equal((await rows("SELECT reason FROM training_jobs WHERE user_id = ? AND modality = 'mouse' ORDER BY id DESC LIMIT 1", sub))[0].reason, "enrol");
  // with a model the checks are scored again
  const scored = await check(sub, useChecks(`${sub} after`, 1)[0]);
  assert.equal(scored.status, 200);
  assert.equal(scored.d.checked, true);
  assert.equal(scored.d.isSuspicious, false);
  assert.equal(scored.d.topUp, undefined, "and no top-up is open");
  // the pad is closed, as for any trained profile
  assert.equal((await pad(sub, `${sub} pad 9`)).d.error, "already_enrolled");
});

test("a build that failed is queued again by the confirmation (the passkey given again), and by nothing else", async () => {
  const sub = 6012;
  await padDone(sub);
  for (const w of useChecks(`${sub} use`, 9)) await check(sub, w);
  failFor.add(sub);
  assert.equal((await confirm(sub)).status, 202);
  let st = {};
  for (let i = 0; i < 150 && !st.trainingError; i++) { await sleep(100); st = await status(sub); }
  assert.ok(st.trainingError, `the build did not fail as the test asked:\n${log.slice(-1500)}`);
  assert.equal(st.enrolled, false);
  assert.equal(st.phase, "training");
  assert.equal((await pad(sub, `${sub} pad again`)).d.error, "pad_full", "the pad takes no more samples");
  const checked = await check(sub, useChecks(`${sub} more`, 1)[0]);
  assert.equal(checked.status, 422, "and a check builds nothing");
  await sleep(500);
  assert.equal((await status(sub)).enrolled, false);
  failFor.delete(sub);
  const again = await confirm(sub);
  assert.equal(again.status, 202, JSON.stringify(again.d));
  assert.equal(again.d.training, true);
  st = await built(sub);
  assert.equal(st.phase, "enrolled");
  assert.equal(await count("mouse_samples", sub), 8, "from the same eight samples");
});

test("two clients on one movement: while the extension feeds, only its windows are collected", async () => {
  const sub = 6013;
  await padDone(sub);
  const feed = (w, client) => call("POST", "/v1/mouse/check", sub, client ? { windows: w, client } : { windows: w });
  // the site's SDK and the extension see the same movement, each from its own offset: the same steps, cut 3 steps apart
  const { stream, windowsOf } = require("./useChecks");
  const steps = stream(50 + 10 * 239, `${sub} movement`);
  const bySdk = windowsOf(steps), byExtension = windowsOf(steps.slice(3));
  const page = (w, k) => w.slice(k * 20, k * 20 + 60);
  let d = (await feed(page(bySdk, 0))).d;
  assert.deepEqual(d.use, { added: 1, needed: 4, pendingWindows: 5, sampleWindows: 55 }, "the SDK alone: collected");
  d = (await feed(page(byExtension, 0), "extension")).d;
  assert.equal(d.learning, true);
  const afterSwitch = await count("mouse_use_windows", sub);
  assert.equal(afterSwitch, 120, "the extension's first windows are taken");
  assert.equal(d.use.added, 1, "and the sample they made repeats the SDK's movement: it is not kept");
  // from here both go on sending: only the extension's windows are taken
  for (let k = 1; k < 9; k++) {
    await feed(page(bySdk, k));
    d = (await feed(page(byExtension, k), "extension")).d;
  }
  assert.equal(await count("mouse_use_windows", sub), 120 + 8 * 20, "the SDK's windows were not collected meanwhile");
  const answer = (await feed(page(bySdk, 9))).d;
  assert.equal(answer.learning, true, "the SDK's check is still answered, with the count");
  assert.deepEqual(answer.use, d.use);
  // whatever the caller writes, only the boolean-like word "extension" counts, and the gateway sets it
  await feed(page(bySdk, 10), "Extension");
  assert.equal(await count("mouse_use_windows", sub), 120 + 8 * 20);
  // the extension goes quiet (paused, closed): five minutes later the SDK's windows are taken again
  await write("UPDATE decision_state SET value = ? WHERE user_id = ? AND key = 'mouse_use_extension'", JSON.stringify({ at: Date.now() - 6 * 60000 }), sub);
  const before = await count("mouse_use_windows", sub);
  await feed(page(windowsOf(stream(50 + 10 * 79, `${sub} later`)), 0));
  assert.ok((await count("mouse_use_windows", sub)) > before || (await status(sub)).useAdded === 4, "collected from the SDK again");
  // a lock forgets the extension too
  assert.equal((await call("POST", "/v1/lock/set", sub, {})).status, 200);
  assert.equal((await rows("SELECT COUNT(*) AS n FROM decision_state WHERE user_id = ? AND key = 'mouse_use_extension'", sub))[0].n, 0);
  assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);
});

test("a user with no pad sample confirms nothing", async () => {
  const r = await confirm(6004);
  assert.equal(r.status, 409, JSON.stringify(r.d));
  assert.equal(r.d.error, "not_enrolled");
  assert.equal(r.d.phase, "pad");
});

test("movement already on file is not taken as ordinary use", async () => {
  const sub = 6005;
  await padDone(sub);
  // the page's own recorder still holds the pad's last sample when the pad closes: its first check carries it
  const padWindows = sample(`${sub} pad 3`), fresh = useChecks(`${sub} use`, 1)[0];
  const r = await check(sub, padWindows.concat(fresh.slice(0, 5)));
  assert.equal(r.status, 200, JSON.stringify(r.d));
  assert.deepEqual(r.d.use, { added: 0, needed: 4, pendingWindows: 5, sampleWindows: 55 }, "the 55 pad windows made no sample");
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal(await count("mouse_use_windows", sub, " AND used = 1"), 55, "and they are not offered again");
});

test("a lock drops what was collected, and a sample waits an hour at most", async () => {
  const sub = 6006;
  await padDone(sub);
  const checks = useChecks(`${sub} use`, 9);
  for (let k = 0; k < 5; k++) await check(sub, checks[k]);
  assert.equal((await status(sub)).useAdded, 2);
  assert.equal((await status(sub)).usePendingWindows, 30);
  assert.equal((await call("POST", "/v1/lock/set", sub, {})).status, 200);
  assert.equal(await count("mouse_topup_samples", sub), 0, "no movement from around a lock is learned");
  assert.equal(await count("mouse_use_windows", sub), 0);
  const locked = await check(sub, checks[5]);
  assert.equal(locked.status, 423, JSON.stringify(locked.d));
  assert.equal(await count("mouse_use_windows", sub), 0, "a locked account's checks collect nothing");
  assert.equal((await confirm(sub)).status, 423);
  assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);
  const st = await status(sub);
  assert.equal(st.phase, "use");
  assert.equal(st.useAdded, 0);
  assert.equal(await count("mouse_samples", sub), 4, "the pad's samples stay");

  const later = useChecks(`${sub} later`, 9);
  for (let k = 0; k < 3; k++) await check(sub, later[k]);   // 100 windows: one sample, 45 toward the next
  assert.equal((await status(sub)).useAdded, 1);
  await write("UPDATE mouse_topup_samples SET created_at = ? WHERE user_id = ?", ago(50), sub);
  assert.equal((await status(sub)).useAdded, 1, "fifty minutes: it still waits");
  await write("UPDATE mouse_topup_samples SET created_at = ? WHERE user_id = ?", ago(70), sub);
  await write("UPDATE mouse_use_windows SET created_at = ? WHERE user_id = ?", ago(70), sub);
  const old = await status(sub);
  assert.equal(old.useAdded, 0, "longer than the sitting: gone");
  assert.equal(old.usePendingWindows, 0);
  assert.equal(await count("mouse_use_windows", sub), 0);
  assert.equal((await confirm(sub)).d.error, "topup_incomplete");
});

test("a trained profile's top-up: opened with the caller's word, it collects from the checks the profile accepted", async () => {
  const sub = 6007;
  const enrolUse = await enrolled(sub);
  // not open: a check is scored and collects nothing
  const plain = await check(sub, useChecks(`${sub} plain`, 1)[0]);
  assert.equal(plain.d.checked, true);
  assert.equal(plain.d.topUp, undefined);
  assert.equal(await count("mouse_use_windows", sub), 0);
  assert.equal((await status(sub)).topUpOpen, false);

  const open = await call("POST", "/v1/mouse/topup/open", sub, {});
  assert.equal(open.status, 200, JSON.stringify(open.d));
  assert.equal(open.d.open, true);
  assert.equal(open.d.expiresInMs, mouse.TOPUP_OPEN_MS);
  assert.deepEqual(open.d.topUp, { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  assert.equal((await status(sub)).topUpOpen, true);

  const checks = useChecks(`${sub} top`, 9);
  const first = await check(sub, checks[0]);
  assert.equal(first.d.checked, true, "the profile goes on judging");
  assert.equal(first.d.isSuspicious, false);
  assert.equal(first.d.topUp.open, true);
  assert.equal(first.d.topUp.added, 1);
  assert.equal(first.d.topUp.pendingWindows, 5);
  assert.equal(first.d.topUp.ready, false);
  // a suspicious check gives nothing
  low.add(sub);
  const bad = await check(sub, checks[1]);
  low.delete(sub);
  assert.equal(bad.d.isSuspicious, true);
  assert.equal(bad.d.topUp, undefined);
  assert.equal(await count("mouse_use_windows", sub), 60, "its windows were not collected");
  let d;
  for (let k = 1; k < 9; k++) d = (await check(sub, checks[k])).d;
  assert.equal(d.topUp.added, 4);
  assert.equal(d.topUp.ready, true);
  assert.equal((await status(sub)).topUpAdded, 4);
  await sleep(500);
  assert.equal(trainingsOf(sub).length, 1, "four samples and no passkey after them: the model is as it was");
  assert.equal(await count("mouse_samples", sub), 8);

  const done = await confirm(sub);
  assert.equal(done.status, 202, JSON.stringify(done.d));
  assert.equal(done.d.training, true);
  for (let i = 0; i < 100 && trainingsOf(sub).length < 2; i++) await sleep(100);
  assert.equal(trainingsOf(sub).length, 2, `the model was not rebuilt:\n${log.slice(-2000)}`);
  // the newest eight in time order: the enrolment's four of ordinary use, then the top-up's four
  const used = trainingsOf(sub)[1].positiveWindows;
  const want = enrolUse.concat(samplesOf(checks).samples);
  want.forEach((s, k) => assert.deepEqual(used.slice(k * 55, k * 55 + 55), s, `sample ${k} of the rebuilt model`));
  await built(sub, 2);
  assert.equal(await count("mouse_samples", sub), 12);
  assert.equal(await count("mouse_topup_samples", sub), 0);
  assert.equal(await count("mouse_use_windows", sub), 0);
  const after = await status(sub);
  assert.equal(after.topUpOpen, false, "the confirmation closes the top-up");
  const next = await check(sub, useChecks(`${sub} next`, 1)[0]);
  assert.equal(next.d.topUp, undefined);
  assert.equal(await count("mouse_use_windows", sub), 0);
});

test("a top-up opens only for a trained profile, drops what was collected before it, and closes by itself", async () => {
  const none = await call("POST", "/v1/mouse/topup/open", 6008, {});
  assert.equal(none.status, 409, JSON.stringify(none.d));
  assert.equal(none.d.error, "not_enrolled");

  const sub = 6009;
  await enrolled(sub);
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 200);
  const checks = useChecks(`${sub} top`, 9);
  for (let k = 0; k < 3; k++) await check(sub, checks[k]);
  assert.equal((await status(sub)).topUpAdded, 1);
  // opened again (the passkey given again): it starts from nothing, with movement made after this passkey only
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 200);
  assert.equal((await status(sub)).topUpAdded, 0);
  assert.equal(await count("mouse_use_windows", sub), 0);
  // a locked account opens nothing
  assert.equal((await call("POST", "/v1/lock/set", sub, {})).status, 200);
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 423);
  assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);
  // an hour later it is closed
  await write("UPDATE decision_state SET value = ? WHERE user_id = ? AND key = 'mouse_topup_open'", JSON.stringify({ until: Date.now() - 1000 }), sub);
  assert.equal((await status(sub)).topUpOpen, false);
  const r = await check(sub, checks[3]);
  assert.equal(r.d.checked, true);
  assert.equal(r.d.topUp, undefined);
  assert.equal(await count("mouse_use_windows", sub), 0);
  // a reset drops everything, the open top-up too
  assert.equal((await call("POST", "/v1/mouse/topup/open", sub, {})).status, 200);
  await check(sub, checks[4]);
  assert.equal((await call("POST", "/v1/mouse/reset", sub, {})).status, 200);
  assert.equal(await count("mouse_use_windows", sub), 0);
  assert.equal(await count("mouse_samples", sub), 0);
  assert.equal((await rows("SELECT COUNT(*) AS n FROM decision_state WHERE user_id = ? AND key = 'mouse_topup_open'", sub))[0].n, 0);
  assert.equal((await status(sub)).phase, "pad");
});

test("the onboarding answer says where the mouse enrolment stands", async () => {
  const sub = 6010;
  const at = async () => (await call("GET", `/v1/users/${sub}/onboarding`, sub)).d;
  assert.equal((await at()).mousePhase, "pad");
  await padDone(sub);
  let ob = await at();
  assert.equal(ob.mouseEnrolled, false);
  assert.equal(ob.mousePhase, "use");
  assert.deepEqual(ob.mouseUse, { added: 0, needed: 4 });
  for (const w of useChecks(`${sub} use`, 9)) await check(sub, w);
  ob = await at();
  assert.equal(ob.mousePhase, "confirm");
  assert.deepEqual(ob.mouseUse, { added: 4, needed: 4 });
  assert.equal((await confirm(sub)).status, 202);
  await built(sub);
  ob = await at();
  assert.equal(ob.mouseEnrolled, true);
  assert.equal(ob.mousePhase, "enrolled");
});

test("MOUSE_ENROL_USE_SAMPLES=0: the enrolment of eight pad samples, as before", async () => {
  const old = await start({ MOUSE_ENROL_USE_SAMPLES: "0" });
  const sub = 6011;
  for (let i = 0; i < 7; i++) {
    const r = await callAt(old, "POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} pad ${i}`) });
    assert.equal(r.status, 202, JSON.stringify(r.d));
    assert.equal(r.d.phase, undefined);
    assert.ok(!r.d.training);
  }
  const noModel = await callAt(old, "POST", "/v1/mouse/check", sub, { windows: useChecks(`${sub} use`, 1)[0] });
  assert.equal(noModel.status, 422, "no model: a check collects nothing");
  assert.equal(await count("mouse_use_windows", sub), 0);
  const last = await callAt(old, "POST", "/v1/mouse/enroll", sub, { windows: sample(`${sub} pad 7`) });
  assert.equal(last.status, 202, JSON.stringify(last.d));
  assert.equal(last.d.training, true, "the eighth sample builds the model");
  let st = {};
  for (let i = 0; i < 100 && !st.enrolled; i++) { await sleep(100); st = (await callAt(old, "GET", `/v1/mouse/status/${sub}`, sub)).d; }
  assert.equal(st.enrolled, true, `the profile was not built:\n${log.slice(-2000)}`);
  assert.equal(st.useNeeded, 0);
  assert.equal(st.padSamples, 8);
  assert.equal(trainingsOf(sub)[0].positiveWindows.length, 440);
});
