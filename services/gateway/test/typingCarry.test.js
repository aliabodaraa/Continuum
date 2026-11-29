// The typing carried between the pages of a tab (2026-11-29, ca-service lib/typingCarry.js) passes through the gateway
// untouched: the SDK's check and the tenant API's check send the page's sealed token on to ca-service, and the answer's
// new token comes back as ca-service gave it; a sign-out from the SDK's windows or from the organisation's backend ends
// it there. The real gateway (STORAGE=json, a temporary folder) runs against a stub of ca-service and passkey-service.
// node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const SIGNING = "test-signing-secret";   // pk_demo's tenant secret (CA_SIGNING_SECRET)
const SITE = "http://demo.test";         // pk_demo's website (from DEMO_SIGNIN_URL)
const TOKEN_IN = "kc1.eyJ2IjoxLCJ3IjoyMCwibiI6MzIwfQ.sealed-by-ca-service";
const TOKEN_OUT = "kc1.eyJ2IjoxLCJ3IjoyMCwibiI6MzMxfQ.the-next-one";

// ---- stub ca-service and passkey-service: one server, the paths do not overlap ----
const stub = { calls: [] };
const stubServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const b = body ? JSON.parse(body) : {};
    stub.calls.push({ call: `${req.method} ${req.url.split("?")[0]}`, body: b, identity: req.headers["x-continuum-identity"] || "" });
    const send = (status, d) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(d)); };
    if (/^\/v1\/users\/\d+\/passkeys$/.test(req.url)) return send(200, { hasPasskey: true });
    if (/^\/v1\/users\/\d+\/onboarding$/.test(req.url)) return send(200, {});
    if (req.url === "/v1/keystroke/check") {
      return send(200, { ok: true, checked: true, warmup: false, isSuspicious: false, typingCarry: { status: b.typingCarry && b.typingCarry.token ? "used" : "none", token: TOKEN_OUT } });
    }
    if (req.url === "/v1/keystroke/carry/end") return send(200, { ok: true });
    send(404, { error: "not stubbed" });
  });
});
const callsTo = (call) => stub.calls.filter((c) => c.call === call);
const subOf = (assertion) => JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString("utf8")).sub;

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let GW = "", gateway = null, log = "", dataDir = "";

test.before(async () => {
  await new Promise((r) => stubServer.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stubServer.address().port}`;
  const port = await freePort();
  GW = `http://127.0.0.1:${port}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-carry-"));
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

async function sdk(p, body, token) {
  const r = await fetch(GW + p, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE, ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body || {}) });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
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

test("SDK: the page's carry goes to ca-service as sent, and the answer's new one comes back", async () => {
  const s = await sdk("/v1/sdk/session", { siteKey: "pk_demo", externalId: "carry-user" });
  assert.equal(s.status, 200, JSON.stringify(s.d));
  const r = await sdk("/v1/sdk/keystroke/check", { textLength: 11, keystrokeEvents: [], typingCarry: { token: TOKEN_IN } }, s.d.token);
  assert.equal(r.status, 200, JSON.stringify(r.d));
  const sent = callsTo("POST /v1/keystroke/check").slice(-1)[0];
  assert.deepEqual(sent.body.typingCarry, { token: TOKEN_IN });
  assert.equal(String(subOf(sent.identity)), String(s.d.userId), "for the session's own user");
  assert.deepEqual(r.d.typingCarry, { status: "used", token: TOKEN_OUT });
  // a sign-out from the SDK's windows ends it, for that user and with nothing of the caller's body
  const n = callsTo("POST /v1/keystroke/carry/end").length;
  assert.equal((await sdk("/v1/sdk/keystroke/carry/end", { userId: 1 }, s.d.token)).status, 200);
  const end = callsTo("POST /v1/keystroke/carry/end");
  assert.equal(end.length, n + 1);
  assert.equal(String(subOf(end[end.length - 1].identity)), String(s.d.userId));
  assert.equal(end[end.length - 1].body.userId, s.d.userId, "the gateway's user, not the body's");
  assert.equal((await sdk("/v1/sdk/keystroke/carry/end", {})).status, 401, "not without a session");
});

test("tenant API: the backend's check passes the carry on and back; its sign-out ends it", async () => {
  const r = await server("/keystroke/check", "app-user-7", { textLength: 11, keystrokeEvents: [], typingCarry: { token: TOKEN_IN } });
  assert.equal(r.status, 200, JSON.stringify(r.d));
  assert.deepEqual(callsTo("POST /v1/keystroke/check").slice(-1)[0].body.typingCarry, { token: TOKEN_IN });
  assert.equal(r.d.typingCarry.token, TOKEN_OUT);
  const n = callsTo("POST /v1/keystroke/carry/end").length;
  assert.equal((await server("/keystroke/carry/end", "app-user-7")).status, 200);
  assert.equal(callsTo("POST /v1/keystroke/carry/end").length, n + 1);
});
