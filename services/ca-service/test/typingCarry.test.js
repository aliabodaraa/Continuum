// Typing that goes on across the pages of a tab (2026-11-29, the owner's option B, lib/typingCarry.js), through the real
// server (server.js) with synthetic data only: a stub for the gateway's key set, a stub model service that scores the
// newest windows low on request and keeps the windows it was sent, and a throwaway database. The answer to a typing check
// gives the page a carry, sealed with a key only the service holds; the next page sends it with its checks.
//   - a carry goes on with the decision on the next page, after ten digraph steps of the new page (never on the carried
//     windows alone), with the earlier page's windows exactly as they were judged there; a later check of the same page
//     takes only the earlier pages' steps from it (its own typing comes again), so no step counts twice
//   - the new page's own windows, judged alone, keep the rules a page without a carry has: most of its first eight low
//     asks for the passkey whatever the carried windows say
//   - refused (and the check is the page's own, as before) when altered, made for another user, organisation or other
//     settings, old, or made before a boundary: a lock, an unlock or any passkey, a typing reset, a typing top-up and
//     its confirmation, an adaptive retrain, the organisation turning typing off, a sign-out
//   - pastes are counted on their own page only, and a carry brings none; an adaptive sample is the page's own typing
//   - nothing of it is written down: no token and no key code in the log, and the only state is the user's carry epoch
// The same tests run on PostgreSQL when TEST_DATABASE_URL names a throwaway server (scripts/ci-local.sh starts one).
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
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ca-carry-"));
const DB_PATH = path.join(DIR, "server.db");
process.env.DB_PATH = DB_PATH;
const PG = require("./pg");
const ON_PG = !!PG.BASE;
process.env.STORAGE = ON_PG ? "postgres" : "sqlite";
let PG_URL = "";
// The service's secret, so this file seals with the service's own key (old carries are made here, never waited for).
process.env.CA_SIGNING_SECRET = "test-typing-carry-secret";
const db = require("../db");
const carryLib = require("../lib/typingCarry");
const Database = require("better-sqlite3");

// ---- the gateway's key set and its assertions (RS256, as lib/identityAssertion.js verifies them)
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
const b64u = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
function assertion(sub, { tenant = "t-test", cfg = null } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u({ alg: "RS256", typ: "JWT", kid: "test-key" });
  const p = b64u({ iss: "gateway", aud: "ca-service", iat: now, exp: now + 300, tenant_id: tenant, sub, ...(cfg ? { cfg } : {}) });
  return `${h}.${p}.${crypto.createSign("RSA-SHA256").update(`${h}.${p}`).sign(privateKey).toString("base64url")}`;
}

// ---- the model service: the newest `low` windows of each request score 0.1, the others 0.9; every request's windows kept
const model = { low: 0, seen: [] };
const stub = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && req.url === "/jwks.json") return res.end(JSON.stringify({ keys: [JWK] }));
  if (req.method === "POST" && req.url === "/api/user/predict") {
    let body = "";
    req.on("data", (c) => { body += c; }).on("end", () => {
      const w = JSON.parse(body).windows, n = w.length;
      model.seen.push(w.map((x) => JSON.stringify(x)));
      res.end(JSON.stringify({ model_loaded: true, prediction: Array.from({ length: n }, (_, i) => (i >= n - model.low ? [0.9, 0.1] : [0.1, 0.9])) }));
    });
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});

// ---- plain typing on one page, from that page's own clock: letters, dwell 70-130 ms, 130-270 ms between presses. `keys`
// keystrokes make keys - 1 steps, so 320 keys give 27 windows, 11 keys one stride. The same seed gives the same first keys,
// so typing(21, s) is typing(11, s) with ten more.
function typing(keys, seed = 7, field = "f1") {
  let t = 0, s = seed;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const events = [];
  for (let i = 0; i < keys; i++) {
    const keyCode = 65 + Math.floor(rnd() * 26), dwell = 70 + rnd() * 60;
    events.push({ keyCode, eventType: "keydown", timestampRelative: Math.round(t), fieldName: field, fieldType: "textarea" });
    events.push({ keyCode, eventType: "keyup", timestampRelative: Math.round(t + dwell), fieldName: field, fieldType: "textarea" });
    t += dwell + 60 + rnd() * 140;
  }
  return events;
}
const paste = (events, at, field = "f1") => events.concat([{ keyCode: 0, eventType: "paste", timestampRelative: at, fieldName: field, fieldType: "textarea", pastedLength: 12 }])
  .sort((a, b) => a.timestampRelative - b.timestampRelative);
const keysOf = (events) => events.filter((e) => e.eventType === "keydown").length;
// An enrolment-like sample with its text (letters only), for a top-up sample.
function typedText(keys, seed) {
  const events = typing(keys, seed);
  return { textContent: events.filter((e) => e.eventType === "keydown").map((e) => String.fromCharCode(e.keyCode + 32)).join(""), keystrokeEvents: events };
}

let server, base, log = "";
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USERS = [2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009];
const ago = (min) => new Date(Date.now() - min * 60000).toISOString().slice(0, 19).replace("T", " ");   // the time as the database writes it
const PROFILE = (id) => JSON.stringify({ type: "per-user-cnn-lstm", version: 3, modelPath: `/models/user-${id}/final_model`, threshold: 0.5 });

test.before(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  if (ON_PG) { PG_URL = await PG.freshDatabase("ca_typing_carry"); process.env.DATABASE_URL = PG_URL; }
  await db.open();
  for (const id of USERS) await db.run("INSERT INTO user_typing_profiles (user_id, model_json, sample_count, trained_at) VALUES (?, ?, ?, ?)", id, PROFILE(id), 5, ago(60));
  await db.close();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), STORAGE: process.env.STORAGE, DB_PATH, NODE_ENV: "test", LOG_FORMAT: "",
      GATEWAY_JWKS_URI: `${stubUrl}/jwks.json`, MODEL_INFER_URL: stubUrl, MODEL_API_URL: stubUrl },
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

// A typing check. carry: undefined = a client that does not take part; null = takes part, no token yet; a string = the token.
async function check(sub, { events, textLength, carry, tenant, cfg, hasPasskey = true, low = 0 }) {
  model.low = low;
  const body = { textLength: textLength ?? keysOf(events), keystrokeEvents: events, hasPasskey };
  if (carry !== undefined) body.typingCarry = carry === null ? {} : { token: carry };
  const r = await fetch(`${base}/v1/keystroke/check`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Continuum-Identity": assertion(sub, { tenant, cfg }) }, body: JSON.stringify(body),
  });
  return { status: r.status, d: await r.json() };
}
const call = async (method, p, sub, body, opts) => {
  const r = await fetch(`${base}${p}`, { method, headers: { "Content-Type": "application/json", "X-Continuum-Identity": assertion(sub, opts) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json() };
};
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
const epochOf = async (sub) => ((await rows("SELECT value FROM decision_state WHERE user_id = ? AND key = ?", sub, carryLib.EPOCH_KEY))[0] || {}).value;
const header = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
const identity = (sub, tenant = "t-test") => ({ tenantId: tenant, principalId: sub });
// A carry from page A: 320 keys typed there and checked (27 windows; the carry keeps the last 20).
async function pageA(sub, opts = {}) {
  const a = await check(sub, { events: opts.events || typing(320, opts.seed || 7), carry: null, cfg: opts.cfg });
  assert.equal(a.status, 200, JSON.stringify(a.d));
  assert.equal(a.d.checked, true, a.d.message);
  assert.ok(a.d.typingCarry && a.d.typingCarry.token, JSON.stringify(a.d.typingCarry));
  return a;
}

test("a carry goes on with the decision on the next page after a few keys of that page, with the earlier windows as judged there", async () => {
  const sub = 2001;
  const a = await pageA(sub);
  const scoredA = model.seen[model.seen.length - 1];
  assert.equal(a.d.typingCarry.status, "none");
  assert.deepEqual(header(a.d.typingCarry.token), { v: 1, w: 20, n: 320 }, "readable: the windows a next page goes on from and the characters typed");
  assert.match(a.d.typingCarry.token, /^kc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  // without the carry, eleven keys on a new page are far below the minimum
  const alone = await check(sub, { events: typing(11, 11), carry: null });
  assert.equal(alone.d.checked, false);
  assert.equal(alone.d.typingCarry.status, "none");

  // with it, five keys are not yet a window of the new page's own: no verdict from the carried windows alone
  const five = await check(sub, { events: typing(5, 11), carry: a.d.typingCarry.token });
  assert.equal(five.d.checked, false, "never a verdict on the carried windows alone");
  assert.equal(five.d.typingCarry.status, "used");
  assert.match(five.d.message, /on this page/);

  // eleven keys (ten steps): the first window of the new page's own, and the packet is full at once
  const n0 = model.seen.length;
  const b = await check(sub, { events: typing(11, 11), carry: a.d.typingCarry.token });
  assert.equal(b.status, 200);
  assert.equal(b.d.checked, true, b.d.message);
  assert.equal(b.d.warmup, false, "the packet goes on from page A: no new warm-up");
  assert.equal(b.d.typingEvaluation.windowCount, 21, "page A's twenty windows and the new page's first");
  assert.equal(b.d.isSuspicious, false);
  assert.equal(b.d.requiresPasskeyChallenge, false);
  assert.equal(b.d.typingCarry.status, "used");
  assert.equal(b.d.typingCarry.samePage, false);
  const scoredB = model.seen[n0];
  assert.equal(scoredB.length, 20);
  assert.deepEqual(scoredB.slice(0, 19), scoredA.slice(1), "the windows judged are page A's last ones, exactly as judged there, then the new one");
  assert.ok(!scoredA.includes(scoredB[19]), "and one new window");
  assert.deepEqual(header(b.d.typingCarry.token), { v: 1, w: 20, n: 331 });

  // a later check of the same page: it sends its own typing again, so only the earlier page's steps are taken (no step twice)
  const n1 = model.seen.length;
  const b2 = await check(sub, { events: typing(21, 11), carry: b.d.typingCarry.token });
  assert.equal(b2.d.checked, true, b2.d.message);
  assert.equal(b2.d.typingCarry.samePage, true);
  // The carry keeps the last twenty windows, so the earliest of page A's drops out as the page adds its second: 19 + 2.
  // Counted twice, the page's own first ten steps would make 22.
  assert.equal(b2.d.typingEvaluation.windowCount, 21, "page A's windows still in the packet and the page's own two, none twice");
  assert.deepEqual(model.seen[n1].slice(0, 19), scoredB.slice(1), "the same windows as one continuous page");
  assert.deepEqual(header(b2.d.typingCarry.token), { v: 1, w: 20, n: 341 });

  // a client that does not take part is answered as before, with no carry
  const plain = await check(sub, { events: typing(320, 7) });
  assert.equal(plain.d.checked, true);
  assert.equal(plain.d.typingCarry, undefined);
});

test("a later check of the same page is known by its first key presses, also when a key held from the start adds a first step", async () => {
  const sub = 2009;
  const a = await pageA(sub);
  // page B begins with Shift held down: its pair with the first letter makes no step until Shift is released
  const shift = (t, type) => ({ keyCode: 16, eventType: type, timestampRelative: t, fieldName: "f1", fieldType: "textarea" });
  const letters = typing(30, 17).map((e) => ({ ...e, timestampRelative: e.timestampRelative + 100 }));
  const first = [shift(0, "keydown")].concat(letters.slice(0, 22));   // 11 letters, Shift still down
  const b1 = await check(sub, { events: first, carry: a.d.typingCarry.token });
  assert.equal(b1.d.checked, true, b1.d.message);
  assert.equal(b1.d.typingCarry.status, "used");
  const t11 = letters[21].timestampRelative;
  const later = first.concat([shift(t11 + 200, "keyup")], letters.slice(22).map((e) => ({ ...e, timestampRelative: e.timestampRelative + 400 })));
  const b2 = await check(sub, { events: later, carry: b1.d.typingCarry.token });
  assert.equal(b2.d.typingCarry.status, "used");
  assert.equal(b2.d.typingCarry.samePage, true, "the same page, though its first step came only now");
  // 19 of page A's windows still in the packet and three of the page's own (30 steps now); taken for another page, its
  // first ten steps would count twice (23)
  assert.equal(b2.d.typingEvaluation.windowCount, 19 + Math.floor(30 / 10), "none twice");
});

test("what a carry holds: the steps of the last windows, no event, no paste, no field name", async () => {
  const sub = 2002;
  const a = await pageA(sub, { events: paste(typing(320, 7, "message"), 9000, "message") });
  const opened = carryLib.unseal(identity(sub), a.d.typingCarry.token);
  assert.ok(opened, "it opens with the service's key for its user and organisation");
  const b = opened.body;
  assert.equal(b.s.length, 240 + (319 - 50) % 10, "the last twenty windows' steps (and the few after the last window)");
  assert.ok(b.s.every((x) => Array.isArray(x) && x.length === 8 && x.every(Number.isFinite)));
  const text = JSON.stringify(opened);
  assert.ok(!/paste|message|textarea|keyCode|eventType/.test(text), "no event, paste or field name: " + text.slice(0, 120));
  assert.equal(carryLib.unseal(identity(sub + 1), a.d.typingCarry.token), null, "it does not open for another user");
  assert.equal(carryLib.unseal(identity(sub, "t-other"), a.d.typingCarry.token), null, "nor for another organisation");
  assert.ok(!a.d.typingCarry.token.includes(Buffer.from(JSON.stringify(b.s[0])).toString("base64url")), "the steps are not readable in the token");
});

test("the new page's own windows, judged alone, keep the rules of a page with nothing carried", async () => {
  const sub = 2003;
  const a = await pageA(sub);
  // 121 keys on page B: 120 steps, twelve windows of its own after page A's twenty; eight of them entirely its own
  const before = log.length;
  const fast = await check(sub, { events: typing(121, 13), carry: a.d.typingCarry.token, low: 8 });
  assert.equal(fast.d.typingEvaluation.windowCount, 32);
  assert.deepEqual(fast.d.typingEvaluation.recentWindowScores.filter((s) => s < 0.5).length, 8, "the packet's vote: 8 of 20 low, not suspicious by itself");
  assert.equal(fast.d.isSuspicious, true, "but the page's own eight windows, all low, are the warm-up fast path");
  assert.equal(fast.d.requiresPasskeyChallenge, true);
  assert.equal(fast.d.typingCarry.token, undefined, "no carry once the account is being locked");
  assert.ok(!/\[DIAG\]/.test(log.slice(before)), "the low-window diagnostic (it prints key codes) is not written for a check that carries typing");
  assert.equal((await call("GET", `/v1/lock/status/${sub}`, sub)).d.locked, true);
  assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);

  const a2 = await pageA(sub);
  const fine = await check(sub, { events: typing(121, 13), carry: a2.d.typingCarry.token, low: 5 });
  assert.equal(fine.d.isSuspicious, false, "five of its own eight low: below three quarters, and 5 of 20 in the packet");
  assert.equal(fine.d.requiresPasskeyChallenge, false);
  assert.ok(fine.d.typingCarry.token);
  // nor for a check with nothing carried and windows that low: the diagnostic, which printed the lowest window's key
  // codes and timings, was removed on 2026-11-29 (lib/keystrokeSecurity.js)
  const at = log.length;
  await check(2009, { events: typing(320, 7), low: 3, hasPasskey: false });
  await sleep(100);
  assert.ok(!/\[DIAG\]/.test(log.slice(at)), "no diagnostic for an ordinary check either");
});

test("a carry is refused when altered, or made for another user, organisation or settings: the check is the page's own", async () => {
  const sub = 2004;
  const { d } = await pageA(sub);
  const t = d.typingCarry.token, [v, h, c] = t.split(".");
  const flip = (s, i) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
  const cases = [
    ["altered ciphertext", { carry: `${v}.${h}.${flip(c, 40)}` }, "invalid"],
    ["altered header", { carry: `${v}.${b64u({ v: 1, w: 20, n: 9999 })}.${c}` }, "invalid"],
    ["cut short", { carry: t.slice(0, -10) }, "invalid"],
    ["another organisation", { carry: t, tenant: "t-other" }, "invalid"],
    ["other settings", { carry: t, cfg: { kw: 6 } }, "settings"],
  ];
  for (const [what, opts, reason] of cases) {
    const r = await check(sub, { events: typing(11, 11), ...opts });
    assert.equal(r.status, 200, what);
    assert.equal(r.d.typingCarry.status, "refused", what);
    assert.equal(r.d.typingCarry.reason, reason, what);
    assert.equal(r.d.checked, false, `${what}: judged as the page's own eleven keys, below the minimum`);
  }
  const other = await check(2005, { events: typing(11, 11), carry: t });
  assert.equal(other.d.typingCarry.status, "refused", "another user");
  assert.equal(other.d.typingCarry.reason, "invalid");
  // and the untouched token still goes on
  assert.equal((await check(sub, { events: typing(11, 11), carry: t })).d.typingCarry.status, "used");
});

test("a carry is refused when old: from another page after 35 s, from the same page after five minutes", async () => {
  const sub = 2006;
  const { d } = await pageA(sub);
  const id = identity(sub), opened = carryLib.unseal(id, d.typingCarry.token);
  const aged = (body, ms) => carryLib.seal(id, opened.header, { ...body, iat: Date.now() - ms });
  const next = (token, events = typing(11, 11)) => check(sub, { events, carry: token });
  assert.equal((await next(aged(opened.body, 20000))).d.typingCarry.status, "used", "20 s on the way to the next page");
  const old = await next(aged(opened.body, 40000));
  assert.equal(old.d.typingCarry.status, "refused");
  assert.equal(old.d.typingCarry.reason, "expired");
  assert.equal((await next(aged(opened.body, -60000))).d.typingCarry.reason, "expired", "nor made in the future");
  // the same page's own carry: a longer pause on the page is allowed, up to five minutes
  const b = await next(d.typingCarry.token);
  const own = carryLib.unseal(id, b.d.typingCarry.token);
  const page = typing(31, 11);
  assert.equal((await next(carryLib.seal(id, own.header, { ...own.body, iat: Date.now() - 4 * 60000 }), page)).d.typingCarry.samePage, true);
  const stale = await next(carryLib.seal(id, own.header, { ...own.body, iat: Date.now() - 6 * 60000 }), page);
  assert.equal(stale.d.typingCarry.reason, "expired");
  assert.equal(stale.d.checked, false, "the page goes on from its own typing alone (31 keys, below the minimum)");
});

test("a carry made before a boundary is refused: lock, unlock or any passkey, reset, top-up, retrain, typing turned off, sign-out", async () => {
  const sub = 2007;
  const refusedAfter = async (what, boundary) => {
    const { d } = await pageA(sub);
    const was = await epochOf(sub);
    await boundary();
    let now = await epochOf(sub);
    for (let i = 0; i < 20 && now === was; i++) { await sleep(100); now = await epochOf(sub); }   // typing off changes it just after its answer
    assert.notEqual(now, was, `${what}: the user's carry epoch changed`);
    const r = await check(sub, { events: typing(11, 11), carry: d.typingCarry.token });
    assert.equal(r.d.typingCarry.status, "refused", what);
    assert.equal(r.d.typingCarry.reason, "boundary", what);
    assert.equal(r.d.checked, false, `${what}: the page's own typing only`);
  };
  await refusedAfter("a lock", async () => {
    assert.equal((await call("POST", "/v1/lock/set", sub, {})).status, 200);
    const locked = await check(sub, { events: typing(11, 11), carry: null });
    assert.equal(locked.status, 423, "while locked no carry is opened or given");
    assert.equal(locked.d.typingCarry, undefined);
    assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);
  });
  await refusedAfter("a passkey verified with no lock (the gateway clears the lock after every one)", () => call("POST", "/v1/lock/clear", sub, {}));
  await refusedAfter("a typing reset", async () => {
    assert.equal((await call("POST", "/v1/keystroke/reset", sub, {})).status, 200);
    await write("INSERT INTO user_typing_profiles (user_id, model_json, sample_count, trained_at) VALUES (?, ?, ?, ?)", sub, PROFILE(sub), 5, ago(60));
  });
  await refusedAfter("a typing top-up sample", async () => {
    const r = await call("POST", "/v1/keystroke/enroll", sub, { ...typedText(130, 21), topUp: true });
    assert.equal(r.status, 200, JSON.stringify(r.d));
  });
  await refusedAfter("a top-up's confirmation", () => call("POST", "/v1/keystroke/topup/confirm", sub, {}));
  await refusedAfter("an adaptive retrain", () => call("POST", "/v1/keystroke/adaptive/confirm", sub, {}));
  await refusedAfter("the organisation turning typing off", async () => {
    const off = await check(sub, { events: typing(11, 11), carry: null, cfg: { ks: "off" } });
    assert.equal(off.status, 409);
    assert.equal(off.d.error, "keystroke_disabled");
  });
  await refusedAfter("typing off seen in a settings read only", async () => {
    const r = await fetch(`${base}/v1/keystroke/config`, { headers: { "X-Continuum-Identity": assertion(sub, { cfg: { ks: "off" } }) } });
    assert.equal((await r.json()).keystroke, "off");
    await check(sub, { events: typing(11, 11), carry: null });   // back on (the default): the next "off" is seen again
  });
  await refusedAfter("a sign-out", async () => assert.equal((await call("POST", "/v1/keystroke/carry/end", sub, {})).status, 200));
});

test("pastes are counted on their own page only: a carry brings none, and this page's own still count", async () => {
  const sub = 2008, cfg = { pa: "1" };   // one paste allowed in each field
  const a = await pageA(sub, { events: paste(typing(320, 7), 9000), cfg });
  assert.equal(a.d.requiresPasskeyChallenge, false, "one paste on page A is allowed");
  const b = await check(sub, { events: paste(typing(11, 11), 500), carry: a.d.typingCarry.token, cfg });
  assert.equal(b.d.typingCarry.status, "used");
  assert.equal(b.d.checked, true, b.d.message);
  assert.equal(b.d.requiresPasskeyChallenge, false, "page A's paste is not counted again with page B's");
  const two = await check(sub, { events: paste(paste(typing(11, 11), 500), 700), carry: b.d.typingCarry.token, cfg });
  assert.equal(two.d.typingEvaluation.modelType, "paste-policy", "two pastes into one field of this page: over the allowance");
  assert.equal(two.d.requiresPasskeyChallenge, true);
  assert.equal(two.d.typingCarry.token, undefined);
  assert.equal((await call("POST", "/v1/lock/clear", sub, {})).status, 200);
});

test("an adaptive sample is the page's own typing: a carry sent with it is never opened", async () => {
  const sub = 2005;
  const { d } = await pageA(sub);
  const body = { keystrokeEvents: typing(121, 13), textLength: 121, typingCarry: { token: d.typingCarry.token } };
  const dry = await call("POST", "/v1/keystroke/contribute", sub, { ...body, dryRun: true });
  assert.equal(dry.d.eligible, false);
  assert.equal(dry.d.windows, 8, "the page's own eight windows, not page A's twenty with them");
  const real = await call("POST", "/v1/keystroke/contribute", sub, body);
  assert.equal(real.status, 422, JSON.stringify(real.d));
  assert.equal((await rows("SELECT COUNT(*) AS n FROM keystroke_texts WHERE user_id = ?", sub))[0].n, 0, "nothing stored");
});

test("nothing of a carry is written down: no token or key code in the log, and the only state is the carry epoch", async () => {
  await sleep(200);
  assert.ok(!/kc1\./.test(log), "no token in the log");
  assert.ok(!/keyCode|"s":\[/.test(log), "no event or step in the log");
  const state = await rows("SELECT user_id, key, value FROM decision_state WHERE user_id >= 2001 AND user_id <= 2009");
  assert.ok(state.length > 0);
  for (const r of state) {
    assert.equal(r.key, carryLib.EPOCH_KEY, JSON.stringify(r));
    assert.match(JSON.parse(r.value), /^[A-Za-z0-9_-]{12}$/, "a random value, nothing typed");
  }
  // a typing check stores no sample: the only typing rows are the top-up sample of the boundary test
  const texts = await rows("SELECT user_id, sample_purpose FROM keystroke_texts WHERE user_id >= 2001 AND user_id <= 2009");
  assert.deepEqual(texts.map((r) => [Number(r.user_id), r.sample_purpose]), [[2007, "top-up-pending"]]);
});
