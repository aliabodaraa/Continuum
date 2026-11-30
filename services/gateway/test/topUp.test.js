// More samples for a trained profile (2026-11-25): a trained typing or mouse profile takes samples again only after the
// user's passkey. The proof is a step-up token (as for a reset); it buys a top-up grant for one channel, and an
// enrolment sample that carries the grant reaches ca-service with `topUp` set. Nothing else sets it: not the caller's
// body, not another user's grant, not the other channel's. The samples wait until the end of the top-up, which needs a
// step-up token of its own (2026-11-26): not the grant, not the token that opened the top-up, not another user's.
// The real gateway (STORAGE=json, a temporary folder) runs against a stub ca-service and passkey-service, on the SDK
// routes and on the tenant API. node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const SIGNING = "test-signing-secret";           // pk_demo's tenant secret (CA_SIGNING_SECRET)
const SITE = "http://demo.test";                 // pk_demo's website (from DEMO_SIGNIN_URL)

// ---- stub ca-service and passkey-service. An enrolment sample is recorded as ca-service received it; a sample that
// says refuse is answered 422, as a sample that fails ca-service's checks is.
const stub = { enrols: [], confirms: [], opens: [], refuseOpen: false, checks: [] };
const stubServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const send = (status, d) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(d)); };
    const m = /^\/v1\/(mouse|keystroke)\/enroll$/.exec(req.url);
    if (m) {
      const b = JSON.parse(body || "{}");
      stub.enrols.push({ channel: m[1], body: b });
      // a sample of the work session before the pad's samples are on file (ca-service lib/mouse.js, 2026-11-29)
      if (b.source === "work" && b.windows === "too early") return send(409, { ok: false, error: "work_not_open", phase: "pad", padSamples: 4, samplesOnFile: 2 });
      return b.refuse ? send(422, { ok: false, error: "not a sample" }) : send(202, { ok: true });
    }
    const c = /^\/v1\/(mouse|keystroke)\/topup\/confirm$/.exec(req.url);
    if (c) {
      stub.confirms.push({ channel: c[1], body: JSON.parse(body || "{}") });
      return send(202, { ok: true, training: true });
    }
    // a mouse top-up opens at ca-service (2026-11-27), unless the test says this user has no trained profile
    if (req.url === "/v1/mouse/topup/open") {
      stub.opens.push(JSON.parse(body || "{}"));
      return stub.refuseOpen ? send(409, { ok: false, error: "not_enrolled" })
        : send(200, { ok: true, open: true, expiresInMs: 3600000, topUp: { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 } });
    }
    if (req.url === "/v1/mouse/check") { stub.checks.push(JSON.parse(body || "{}")); return send(200, { ok: true, checked: false, enrolled: false, learning: true, phase: "use", use: { added: 1, needed: 4 } }); }
    if (/^\/v1\/users\/\d+\/passkeys$/.test(req.url)) return send(200, { hasPasskey: true });
    if (/^\/v1\/users\/\d+\/onboarding$/.test(req.url)) return send(200, stub.onboarding || {});
    if (req.url === "/v1/auth/complete") return send(200, { verified: true });
    if (req.url === "/v1/mouse/use-anchor") return send(200, { offer: false });
    if (req.url === "/v1/lock/clear") return send(200, { ok: true });
    send(404, { error: "not stubbed" });
  });
});
const last = () => stub.enrols[stub.enrols.length - 1];

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let GW = "", gateway = null, log = "", dataDir = "";

test.before(async () => {
  await new Promise((r) => stubServer.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stubServer.address().port}`;
  const port = await freePort();
  GW = `http://127.0.0.1:${port}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-top-up-"));
  gateway = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { PATH: process.env.PATH, ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      PORT: String(port), STORAGE: "json", DATA_DIR: dataDir, CA_API_URL: stubUrl, PASSKEY_API_URL: stubUrl,
      GATEWAY_SESSION_SECRET: "test-session-secret", CA_SIGNING_SECRET: SIGNING, GATEWAY_ADMIN_KEY: "test-admin-key",
      DEMO_SIGNIN_URL: SITE + "/continuum/link", GATEWAY_PUBLIC_URL: GW },
    stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.stdout.on("data", (c) => { log += c; });
  gateway.stderr.on("data", (c) => { log += c; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(GW + "/health")).ok) return; } catch {}
    await sleep(100);
  }
  throw new Error("the gateway did not start:\n" + log);
});
test.after(async () => {
  if (gateway) gateway.kill();
  await new Promise((r) => stubServer.close(r));
  await sleep(200);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---- the SDK: a session for one of pk_demo's users, from its website ----
async function sdk(p, body, token) {
  const r = await fetch(GW + p, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE, ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body || {}) });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
async function session(externalId) {
  const r = await sdk("/v1/sdk/session", { siteKey: "pk_demo", externalId });
  assert.equal(r.status, 200, JSON.stringify(r.d));
  return r.d.token;
}
const verify = (token) => sdk("/v1/sdk/passkey/auth/complete", { challengeId: 1, assertion: { id: "x" } }, token);
async function grant(token, channel) {
  const g = await sdk(`/v1/sdk/${channel}/topup`, { stepUpToken: (await verify(token)).d.stepUpToken }, token);
  assert.equal(g.status, 200, JSON.stringify(g.d));
  assert.ok(g.d.topUpToken);
  return g.d.topUpToken;
}

// ---- the tenant API: pk_demo's backend, acting for its user `sub` ----
function identityToken(sub) {
  const b = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const h = b({ alg: "HS256", typ: "JWT" }), p = b({ sub: String(sub), aud: "continuum-server", exp: Math.floor(Date.now() / 1000) + 120 });
  return h + "." + p + "." + crypto.createHmac("sha256", SIGNING).update(h + "." + p).digest("base64url");
}
async function server(p, sub, body) {
  const r = await fetch(GW + "/v1/server" + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Continuum-Site-Key": "pk_demo",
    Authorization: "Bearer " + identityToken(sub) }, body: JSON.stringify(body || {}) });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

test("SDK: a sample reaches ca-service without the word, whatever the caller writes in its body", async () => {
  const t = await session("user-plain");
  const r = await sdk("/v1/sdk/mouse/enroll", { windows: "w1", topUp: true }, t);
  assert.equal(r.status, 202);
  assert.equal(last().body.windows, "w1");
  assert.equal("topUp" in last().body, false, "the caller's topUp is dropped");
  await sdk("/v1/sdk/keystroke/enroll", { textContent: "t1", topUp: true, topUpToken: "made-up" }, t);
  assert.equal(last().channel, "keystroke");
  assert.equal("topUp" in last().body, false, "a made-up grant sets nothing");
  assert.equal("topUpToken" in last().body, false);
});

// The second half of a first mouse enrolment is a work session in the browser (2026-11-29): its samples go to the same
// enrolment route with `source: "work"`, which ca-service reads. The word reaches it as the page wrote it, and the body
// still cannot set topUp; ca-service's refusal of a sample sent too early goes back as it is.
test("the work session: `source` reaches ca-service on the SDK routes and the tenant API, and topUp still comes only from a grant", async () => {
  const s = await sdk("/v1/sdk/session", { siteKey: "pk_demo", externalId: "user-work" });
  const t = s.d.token;
  const r = await sdk("/v1/sdk/mouse/enroll", { windows: "w1", source: "work", topUp: true }, t);
  assert.equal(r.status, 202, JSON.stringify(r.d));
  assert.deepEqual(last(), { channel: "mouse", body: { windows: "w1", source: "work", userId: s.d.userId } }, "the word goes on, the caller's topUp does not");
  const early = await sdk("/v1/sdk/mouse/enroll", { windows: "too early", source: "work" }, t);
  assert.equal(early.status, 409, JSON.stringify(early.d));
  assert.deepEqual(early.d, { ok: false, error: "work_not_open", phase: "pad", padSamples: 4, samplesOnFile: 2 }, "ca-service's answer as it is");
  // with a grant (a top-up) the word goes on beside the gateway's own topUp; ca-service refuses such a sample itself
  const g = await grant(t, "mouse");
  await sdk("/v1/sdk/mouse/enroll", { windows: "w2", source: "work", topUpToken: g }, t);
  assert.deepEqual(last().body, { windows: "w2", source: "work", userId: s.d.userId, topUp: true });

  const sub = "backend-work";
  const b = await server("/mouse/enroll", sub, { windows: "p1", source: "work", topUp: true, topUpToken: "made-up" });
  assert.equal(b.status, 202, JSON.stringify(b.d));
  assert.equal(last().body.source, "work");
  assert.equal(last().body.windows, "p1");
  assert.equal("topUp" in last().body, false, "the backend's own topUp is dropped, and a made-up grant sets nothing");
  assert.equal("topUpToken" in last().body, false);
  const backendEarly = await server("/mouse/enroll", sub, { windows: "too early", source: "work" });
  assert.equal(backendEarly.status, 409, JSON.stringify(backendEarly.d));
  assert.equal(backendEarly.d.error, "work_not_open");
});

test("SDK: the grant needs a passkey verified moments before, and its step-up token is spent on it", async () => {
  const t = await session("user-grant");
  const bare = await sdk("/v1/sdk/mouse/topup", {}, t);
  assert.equal(bare.status, 403);
  assert.equal(bare.d.error, "passkey_required");
  const forged = await sdk("/v1/sdk/mouse/topup", { stepUpToken: "made-up" }, t);
  assert.equal(forged.status, 403);
  const v = await verify(t);
  const g = await sdk("/v1/sdk/mouse/topup", { stepUpToken: v.d.stepUpToken }, t);
  assert.equal(g.status, 200, JSON.stringify(g.d));
  assert.ok(g.d.topUpToken && g.d.expiresInMs > 60000 && g.d.maxSamples >= 4);
  const again = await sdk("/v1/sdk/keystroke/topup", { stepUpToken: v.d.stepUpToken }, t);
  assert.equal(again.status, 403, "one passkey, one grant");
  const reset = await sdk("/v1/sdk/mouse/reset", { stepUpToken: v.d.stepUpToken }, t);
  assert.equal(reset.status, 403, "and no reset on the same passkey");
});

test("SDK: with the grant a sample carries the word; the grant is for its user, its channel and a few samples", async () => {
  const t = await session("user-topup"), other = await session("user-someone-else");
  const g = await grant(t, "mouse");
  const first = await sdk("/v1/sdk/mouse/enroll", { windows: "a", topUpToken: g }, t);
  assert.equal(first.status, 202);
  assert.equal(last().body.topUp, true);
  assert.equal("topUpToken" in last().body, false, "the grant itself is not passed on");

  await sdk("/v1/sdk/keystroke/enroll", { textContent: "x", topUpToken: g }, t);
  assert.equal("topUp" in last().body, false, "a mouse grant adds nothing to typing");
  await sdk("/v1/sdk/mouse/enroll", { windows: "b", topUpToken: g }, other);
  assert.equal("topUp" in last().body, false, "another user's grant sets nothing");

  // (the two refusals above took the grant out and it was not put back: a grant shown on the wrong channel or by the
  // wrong user is gone, so the user proves the passkey again)
  await sdk("/v1/sdk/mouse/enroll", { windows: "c", topUpToken: g }, t);
  assert.equal("topUp" in last().body, false, "a grant misused once is spent");
});

test("SDK: a refused sample uses none of the grant, and the grant ends after its samples", async () => {
  const t = await session("user-count");
  const g = await grant(t, "keystroke");
  for (let i = 0; i < 3; i++) {
    const bad = await sdk("/v1/sdk/keystroke/enroll", { textContent: "bad", refuse: true, topUpToken: g }, t);
    assert.equal(bad.status, 422);
    assert.equal(last().body.topUp, true);
  }
  for (let i = 0; i < 8; i++) {
    await sdk("/v1/sdk/keystroke/enroll", { textContent: "s" + i, topUpToken: g }, t);
    assert.equal(last().body.topUp, true, `sample ${i + 1} of the grant`);
  }
  await sdk("/v1/sdk/keystroke/enroll", { textContent: "s9", topUpToken: g }, t);
  assert.equal("topUp" in last().body, false, "the ninth sample is outside the grant");
});

test("SDK: the end of a top-up needs a passkey of its own, verified after the samples", async () => {
  const s = await sdk("/v1/sdk/session", { siteKey: "pk_demo", externalId: "user-confirm" });
  const t = s.d.token, other = await session("user-confirm-other");
  const opened = await verify(t);
  const g = await sdk("/v1/sdk/mouse/topup", { stepUpToken: opened.d.stepUpToken }, t);
  assert.equal(g.status, 200, JSON.stringify(g.d));
  await sdk("/v1/sdk/mouse/enroll", { windows: "a", topUpToken: g.d.topUpToken }, t);
  const before = stub.confirms.length;

  const bare = await sdk("/v1/sdk/mouse/topup/confirm", {}, t);
  assert.equal(bare.status, 403);
  assert.equal(bare.d.error, "passkey_required");
  assert.equal((await sdk("/v1/sdk/mouse/topup/confirm", { topUpToken: g.d.topUpToken, stepUpToken: g.d.topUpToken }, t)).status, 403, "the grant is not a passkey");
  assert.equal((await sdk("/v1/sdk/mouse/topup/confirm", { stepUpToken: opened.d.stepUpToken }, t)).status, 403, "the passkey that opened the top-up does not close it");
  const theirs = await verify(other);
  assert.equal((await sdk("/v1/sdk/mouse/topup/confirm", { stepUpToken: theirs.d.stepUpToken }, t)).status, 403, "nor does another user's passkey");
  assert.equal(stub.confirms.length, before, "nothing reached ca-service");

  const closed = await verify(t);
  const done = await sdk("/v1/sdk/mouse/topup/confirm", { stepUpToken: closed.d.stepUpToken, userId: 999999, topUp: true, windows: "smuggled" }, t);
  assert.equal(done.status, 202, JSON.stringify(done.d));
  assert.equal(done.d.training, true);
  assert.equal(stub.confirms.length, before + 1);
  assert.deepEqual(stub.confirms[before], { channel: "mouse", body: { userId: s.d.userId } }, "only the session's user goes on, nothing of the caller's body");
  assert.equal((await sdk("/v1/sdk/mouse/topup/confirm", { stepUpToken: closed.d.stepUpToken }, t)).status, 403, "a passkey closes one top-up");

  const typing = await verify(t);
  assert.equal((await sdk("/v1/sdk/keystroke/topup/confirm", { stepUpToken: typing.d.stepUpToken }, t)).status, 202);
  assert.equal(stub.confirms[before + 1].channel, "keystroke");
});

test("the mouse: the passkey that buys the grant opens the top-up at ca-service, for the session's user and for an hour", async () => {
  const t = await session("user-open");
  const s = await sdk("/v1/sdk/session", { siteKey: "pk_demo", externalId: "user-open" });
  const before = stub.opens.length;
  assert.equal((await sdk("/v1/sdk/mouse/topup", {}, t)).status, 403);
  assert.equal(stub.opens.length, before, "no passkey: nothing opens");
  const g = await sdk("/v1/sdk/mouse/topup", { stepUpToken: (await verify(t)).d.stepUpToken, userId: 999999, until: "for ever" }, t);
  assert.equal(g.status, 200, JSON.stringify(g.d));
  assert.equal(g.d.open, true);
  assert.equal(g.d.expiresInMs, 60 * 60000);
  assert.deepEqual(g.d.topUp, { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 });
  assert.equal(stub.opens.length, before + 1);
  assert.deepEqual(stub.opens[before], { userId: s.d.userId }, "only the session's user goes on");
  // typing: nothing opens at ca-service, and its grant lasts a quarter of an hour as before
  const k = await sdk("/v1/sdk/keystroke/topup", { stepUpToken: (await verify(t)).d.stepUpToken }, t);
  assert.equal(k.status, 200, JSON.stringify(k.d));
  assert.equal(k.d.expiresInMs, 15 * 60000);
  assert.equal(k.d.open, undefined);
  assert.equal(stub.opens.length, before + 1);
  // ca-service refuses (no trained profile, a locked account): its answer goes back and no grant is given
  stub.refuseOpen = true;
  try {
    const no = await sdk("/v1/sdk/mouse/topup", { stepUpToken: (await verify(t)).d.stepUpToken }, t);
    assert.equal(no.status, 409, JSON.stringify(no.d));
    assert.equal(no.d.error, "not_enrolled");
    assert.equal(no.d.topUpToken, undefined);
    const viaBackend = await server("/mouse/topup", "user-open", { stepUpToken: (await server("/passkey/auth/complete", "user-open", { origin: SITE, challengeId: 1, assertion: { id: "x" } })).d.stepUpToken });
    assert.equal(viaBackend.status, 409, JSON.stringify(viaBackend.d));
  } finally { stub.refuseOpen = false; }
});

test("a mouse check says which client sent it: the extension by its origin, never by the caller's body", async () => {
  const t = await session("user-client");
  const check = async (origin, body) => {
    const r = await fetch(GW + "/v1/sdk/mouse/check", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Authorization: "Bearer " + t }, body: JSON.stringify(body) });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  };
  const before = stub.checks.length;
  const fromSite = await check(SITE, { windows: "w", client: "extension" });
  assert.equal(fromSite.status, 200, JSON.stringify(fromSite.d));
  assert.equal(fromSite.d.learning, true, "the answer of a check that scored nothing goes back as it is");
  assert.deepEqual(fromSite.d.use, { added: 1, needed: 4 });
  assert.equal(stub.checks[before].client, "sdk", "a website's page is not the extension, whatever it writes");
  assert.equal(stub.checks[before].windows, "w");
  const viaBackend = await server("/mouse/check", "user-client", { windows: "w", client: "extension" });
  assert.equal(viaBackend.status, 200, JSON.stringify(viaBackend.d));
  assert.equal("client" in stub.checks[before + 1], false, "nor is an organisation's backend");
});

test("the onboarding answer passes on where the mouse enrolment stands", async () => {
  const at = async (id) => { const r = await sdk("/v1/sdk/session", { siteKey: "pk_demo", externalId: id }); return r.d.onboarding; };
  try {
    stub.onboarding = { trained: true, mouseEnrolled: false, mousePhase: "use", mouseUse: { added: 1, needed: 4 } };
    let ob = await at("user-phase");
    assert.equal(ob.mouse, false);
    assert.equal(ob.mousePhase, "use");
    assert.deepEqual(ob.mouseUse, { added: 1, needed: 4 });
    // the work session (2026-11-29): its phase and its count go on as ca-service says them
    stub.onboarding = { trained: true, mouseEnrolled: false, mousePhase: "work", mouseUse: { added: 2, needed: 4 } };
    ob = await at("user-phase");
    assert.equal(ob.mouse, false);
    assert.equal(ob.mousePhase, "work");
    assert.deepEqual(ob.mouseUse, { added: 2, needed: 4 });
    stub.onboarding = { trained: true, mouseEnrolled: true, mousePhase: "enrolled", mouseUse: { added: 0, needed: 4 } };
    ob = await at("user-phase");
    assert.equal(ob.mouse, true);
    assert.equal(ob.mousePhase, "enrolled");
    // a ca-service from before the phases: read from what it does say
    stub.onboarding = { trained: true, mouseEnrolled: true };
    assert.equal((await at("user-phase")).mousePhase, "enrolled");
    stub.onboarding = { trained: true, mouseEnrolled: false };
    assert.equal((await at("user-phase")).mousePhase, "pad");
  } finally { stub.onboarding = null; }
});

test("tenant API: the end of a top-up needs the step-up token of a second verification", async () => {
  const sub = "backend-confirm";
  const before = stub.confirms.length;
  assert.equal((await server("/mouse/topup/confirm", sub, {})).status, 403);
  const v = await server("/passkey/auth/complete", sub, { origin: SITE, challengeId: 1, assertion: { id: "x" } });
  const g = await server("/mouse/topup", sub, { stepUpToken: v.d.stepUpToken });
  assert.equal(g.status, 200, JSON.stringify(g.d));
  assert.equal((await server("/mouse/topup/confirm", sub, { stepUpToken: v.d.stepUpToken })).status, 403, "the first verification was spent on the grant");
  assert.equal(stub.confirms.length, before);
  const v2 = await server("/passkey/auth/complete", sub, { origin: SITE, challengeId: 1, assertion: { id: "x" } });
  const done = await server("/mouse/topup/confirm", sub, { stepUpToken: v2.d.stepUpToken, topUp: true });
  assert.equal(done.status, 202, JSON.stringify(done.d));
  assert.equal(stub.confirms.length, before + 1);
  assert.deepEqual(Object.keys(stub.confirms[before].body), ["userId"]);
});

test("tenant API: the same rules for an organisation's backend", async () => {
  const sub = "backend-user";
  await server("/mouse/enroll", sub, { windows: "p", topUp: true });
  assert.equal(last().body.windows, "p");
  assert.equal("topUp" in last().body, false, "the backend's own topUp is dropped");
  const bare = await server("/mouse/topup", sub, {});
  assert.equal(bare.status, 403);
  assert.equal(bare.d.error, "passkey_required");
  const v = await server("/passkey/auth/complete", sub, { origin: SITE, challengeId: 1, assertion: { id: "x" } });
  assert.equal(v.status, 200);
  const g = await server("/mouse/topup", sub, { stepUpToken: v.d.stepUpToken });
  assert.equal(g.status, 200, JSON.stringify(g.d));
  const r = await server("/mouse/enroll", sub, { windows: "q", topUpToken: g.d.topUpToken });
  assert.equal(r.status, 202);
  assert.equal(last().body.topUp, true);
  assert.equal(last().body.windows, "q");
  const k = await server("/keystroke/enroll", sub, { textContent: "k" });
  assert.equal(k.status, 202, "enrolment without a grant goes on as before");
  assert.equal("topUp" in last().body, false);
});
