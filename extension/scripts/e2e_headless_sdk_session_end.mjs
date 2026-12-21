// End-to-end check of the SDK when a demo-mode page's own sign-in ends (2026-10-25) in real headless Chrome. The demo
// app keeps its sessions in memory, so a restart of its server signs everyone out: its API then answers 401 while the
// open page still looks signed in. Before this the panel kept showing "watching"/"verified" with no check running, and
// a step-up asked /api/auth/me, got no user and showed the server's "userId required".
// The working copy of the SDK (sdk/guard.js, sdk/js/*) is served at a test origin and every /api/ call is answered by
// this script; the passkey is a stub.
//   1. signed in: checks run and the panel shows the vote, no "signed out"
//   2. the sign-in ends during use: the next mouse check gets 401, the panel says "signed out", the modal offers the
//      sign-in page, no further check is sent, and its button opens the sign-in page
//   3. the sign-in ended before a step-up (the 25 Oct case): "Verify" shows "Signed out", no passkey is asked for,
//      and "userId required" never appears
//   4. the same for a typing check
//   5. gateway mode (an organisation's page): a 401 does not show "signed out" (its session is the SDK's own), nor
//      "watching": the check got no verdict
// A check answered without a verdict (2026-12-07): ca-service answers 503 model_unavailable when the model does not
// score in time, and issues nothing. Until then the SDK read such an answer as a clean verdict: "verified" or
// "watching", the end of the probation after a step-up, and a clean run toward the adaptive popup. Gateway mode:
//   6. typing, on probation after a step-up: the 503 shows "not checked (model unavailable)" in the neutral colour, not
//      "verified"; probation goes on (the next suspicious packet with scored windows asks for the passkey at once); no
//      clean run is counted (verified, verified, 503, verified, verified asks the server for no sample; one more does);
//      the verdict after the 503 shows "verified"
//   7. the mouse, on probation: the 503 shows "not checked (model unavailable)", not "watching"; probation goes on; the
//      next verdict shows the usual row
//   8. ca-service's own 503 (with checked: false; it showed "gathering…") and the gateway's 502 when ca-service is down:
//      "not checked", for typing and the mouse
//   9. in Arabic: the new words are translated, no English left on the row
//
//   node extension/scripts/e2e_headless_sdk_session_end.mjs        (GUARD_FILE=<path> tests another copy of guard.js)
import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ORIGIN = "http://localhost:8080", PORT = 9377;
const CHROME = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
const GUARD = fs.readFileSync(process.env.GUARD_FILE || path.join(ROOT, "sdk", "guard.js"), "utf8");
const SDK_FILES = { "/js/mouse-features.js": "sdk/js/mouse-features.js", "/js/keystroke-tracker.js": "sdk/js/keystroke-tracker.js", "/js/guard-ar.js": "sdk/js/guard-ar.js" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + n + (d ? " — " + d : "")); if (!c) bad++; };

// ---- what the "server" says, set by each step
let state;
// gwConfig: the organisation's settings over CONFIG (gateway mode); ksPlan: the answers to the next typing checks, in
// order (then KS_OK); mouseAnswer: the answer to every mouse check while set (else MOUSE_OK); probes: the adaptive popup's
// dry runs (sent only after a clean run of three verdicts); verifies: passkey verifications.
const fresh = (over) => ({ authed: true, mouseChecks: 0, ksChecks: 0, options: 0, gwConfig: {}, ksPlan: [], mouseAnswer: null, probes: 0, verifies: 0, ...over });
const CONFIG = { windowSize: 50, windowStride: 10, recentWindowCount: 20, sampleWindowCount: 20, sampleFloorWindows: 3, checkMinTextChars: 80,
  adaptiveEnabled: false, panel: "show", keystroke: "on", mouse: "on", onboardingMode: "lazy", managed: [], excludeFieldTypes: ["hidden"] };
const NOT_AUTHED = [401, { error: "Not authenticated" }];
function api(p, body) {
  // The demo app's own routes: everything needs its sign-in.
  if (p.startsWith("/api/")) {
    if (!state.authed) {
      if (p === "/api/mouse/check") state.mouseChecks++;
      if (p === "/api/text/check") state.ksChecks++;
      if (p === "/api/webauthn/auth/options") state.options++;
      return NOT_AUTHED;
    }
    if (p === "/api/auth/me") return [200, { userId: 1, passkeysRegistered: true, passkeySetupRequired: false }];
    if (p === "/api/text/config") return [200, CONFIG];
    if (p === "/api/text/typing-status") return [200, { trained: true, adaptiveEnabled: false }];
    if (p === "/api/mouse/status") return [200, { enrolled: true, training: false, samplesOnFile: 8, samplesRequired: 8, sampleWindows: 55, voteN: 60, voteK: 33 }];
    if (p === "/api/mouse/check") { state.mouseChecks++; return [200, MOUSE_OK]; }
    if (p === "/api/text/check") { state.ksChecks++; return [200, { ok: true, checked: true, warmup: true, typingEvaluation: { windowCount: 3, modelAvailable: true }, modelConfidence: 0.9 }]; }
    if (p === "/api/webauthn/auth/options") { state.options++; return [200, { challengeId: "c", challenge: "x" }]; }
    if (p === "/api/webauthn/auth/complete") return [200, { ok: true, mouseUseSample: { offer: false } }];
    return [200, {}];
  }
  // Gateway mode (step 5): the SDK's own session.
  if (p === "/v1/sdk/onboarding") return [200, { passkey: true, keystroke: true, mouse: true, keystrokeTraining: false }];
  if (p === "/v1/sdk/lock/status") return [200, { locked: false }];
  if (p === "/v1/sdk/keystroke/config") return [200, { ...CONFIG, keystroke: "off", ...state.gwConfig }];
  if (p === "/v1/sdk/keystroke/status") return [200, { trained: true, adaptiveEnabled: !!state.gwConfig.adaptiveEnabled, adaptivePending: 0, adaptiveReady: false, nextContributionAt: null }];
  if (p === "/v1/sdk/mouse/status") return [200, { enrolled: true, training: false, samplesOnFile: 8, samplesRequired: 8, sampleWindows: 55, voteN: 60, voteK: 33 }];
  if (p === "/v1/sdk/mouse/check") { state.mouseChecks++; return !state.authed ? [401, { error: "invalid or expired session" }] : state.mouseAnswer || [200, MOUSE_OK]; }
  if (p === "/v1/sdk/keystroke/check") { state.ksChecks++; return state.ksPlan.length ? state.ksPlan.shift() : KS_OK; }
  if (p === "/v1/sdk/keystroke/contribute") { if (body.dryRun) state.probes++; return [200, { ok: true, dryRun: !!body.dryRun, eligible: false }]; }
  if (p === "/v1/sdk/passkey/auth/options") return [200, { challengeId: "c", challenge: "x" }];
  if (p === "/v1/sdk/passkey/auth/complete") { state.verifies++; return [200, { verified: true }]; }
  return [200, {}];
}
const MOUSE_OK = { ok: true, checked: true, warmup: false, isSuspicious: false, requiresPasskeyChallenge: false, windowCount: 60, lowWindows: 5,
  bufferMax: 60, lockAt: 33, meanScore: 0.7, riskToken: "rt" };
// ---- 6-9: checks answered without a verdict, as the gateway passes them on
const KS_OK = [200, { ok: true, checked: true, warmup: false, isSuspicious: false, requiresPasskeyChallenge: false, scoredWindowCount: 20, modelConfidence: 0.95,
  riskToken: "rt", typingEvaluation: { windowCount: 24, modelAvailable: true } }];
// a warm-up packet whose scored windows are low: ca-service asks for no passkey in warm-up, so only the SDK's probation
// after a step-up challenges it (maybeChallenge)
const KS_PROBE = [200, { ok: true, checked: true, warmup: true, isSuspicious: true, requiresPasskeyChallenge: false, scoredWindowCount: 3, modelConfidence: 0.2,
  riskToken: "rt", typingEvaluation: { windowCount: 3, modelAvailable: true } }];
const DOWN = [503, { ok: false, error: "model_unavailable", retryable: true }];                      // the model did not score in time
const DOWN_CA = [503, { checked: false, ok: false, error: "model_unavailable", retryable: true }];   // the same, as ca-service's sendError words it
const NO_CA = [502, { error: "upstream_unreachable" }];                                              // the gateway, with ca-service down
// the organisation's settings for 6-9: typing on, the adaptive popup on, a sample of one window (so a clean run of three
// verdicts sends its dry run at once)
const GW_TYPING = { keystroke: "on", adaptiveEnabled: true, adaptiveConfidenceMin: 0.8, sampleWindowCount: 1 };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-signout-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, "--no-first-run", "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
let v; for (let i = 0; i < 60 && !v; i++) { try { v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(250); } }
const ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 1; const pend = new Map(), handlers = [];
ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result || { error: m.error }); pend.delete(m.id); } else if (m.method) handlers.forEach((h) => h(m)); });
const send = (method, params = {}, s) => new Promise((r) => { const i = id++; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId: s })); });
const ev = async (s, expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s); return r.result ? r.result.value : undefined; };
const waitFor = async (s, expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(s, expr)) return true; await sleep(150); } return false; };
const SH = "document.getElementById('continuum-guard-host') && document.getElementById('continuum-guard-host').shadowRoot";
// The step-up modal is the first overlay the SDK adds (the onboarding wizard is the second).
const MODAL = `(() => { const r = ${SH}; const m = r && r.querySelectorAll('.ov')[0]; if (!m) return null;
  return { shown: m.style.display === 'flex', title: m.querySelector('.t').textContent, text: m.querySelector('.d').textContent,
    button: m.querySelector('.b').textContent, error: m.querySelector('.e').style.display !== 'none' ? m.querySelector('.e').textContent : '' }; })()`;
const ROWS = `(() => { const r = ${SH}; return r ? [...r.querySelectorAll('.st')].map((x) => x.textContent) : []; })()`;
const clickModal = (s) => ev(s, `(${SH}).querySelectorAll('.ov')[0].querySelector('.b').click()`);

const token = "x." + Buffer.from(JSON.stringify({ sub: "signout-test-user" })).toString("base64url") + ".y";
const STUB = `<script>window.SimpleWebAuthnBrowser = { startAuthentication: async () => ({ id: "cred", response: {} }), startRegistration: async () => ({}) };</script>`;
const page = (gateway, keystroke = "off") => `<!doctype html><meta charset="utf-8"><title>sign-out test</title><body style="height:2000px"><p>A page.</p>
  <textarea id="host" name="message" rows="6" cols="60"></textarea>${STUB}
  ${gateway ? `<script src="/guard.js" data-site-key="SK_SIGNOUT" data-session="${token}" data-mouse="on" data-keystroke="${keystroke}"></script>`
    : `<script src="/guard.js" data-mouse="on" data-keystroke="on"></script>`}`;
let html = page(false);

let pos = { x: 640, y: 450 }, seed = 11;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
async function move(s, n) {
  for (let i = 0; i < n; i++) {
    const a = rnd() * 2 * Math.PI, d = 4 + Math.floor(rnd() * 26);
    let x = pos.x + d * Math.cos(a), y = pos.y + d * Math.sin(a);
    if (x < 50 || x > 1230) x = pos.x - d * Math.cos(a);
    if (y < 50 || y > 850) y = pos.y - d * Math.sin(a);
    pos = { x, y };
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(pos.x), y: Math.round(pos.y) }, s);
    if (i % 4 === 0) await sleep(4);
  }
  await sleep(1900);   // one check every 1.6 s
}
async function type(s, text) {
  for (const ch of text) {
    const code = ch === " " ? 32 : ch.toUpperCase().charCodeAt(0);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, windowsVirtualKeyCode: code }, s);
    await sleep(5);
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: ch, windowsVirtualKeyCode: code }, s);
    await sleep(5);
  }
  await sleep(800);
}
// 6-9: one key at a time until a typing check goes out (the key that makes a new window sends one at once), then its
// answer is drawn. No key follows meanwhile (the next one would turn the row to "analyzing…"), so the row read next is
// that answer's.
const TEXT = "the quick brown fox jumps over the lazy dog and then it runs far away into the green field ";
let typedAt = 0;
async function typeUntilCheck(s, max = 120) {
  const from = state.ksChecks;
  await ev(s, "document.getElementById('host').focus(); true");   // a step-up's button had the focus
  for (let i = 0; i < max && state.ksChecks === from; i++) {
    const ch = TEXT[typedAt++ % TEXT.length], code = ch === " " ? 32 : ch.toUpperCase().charCodeAt(0);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, windowsVirtualKeyCode: code }, s);
    await sleep(5);
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: ch, windowsVirtualKeyCode: code }, s);
    for (let w = 0; w < 16 && state.ksChecks === from; w++) await sleep(5);
  }
  await sleep(700);
  return state.ksChecks > from;
}
async function moveUntilCheck(s, rounds = 16) {
  const from = state.mouseChecks;
  for (let i = 0; i < rounds && state.mouseChecks === from; i++) await move(s, 200);
  return state.mouseChecks > from;
}
// one row of the panel (0: typing, 1: the mouse): its words and its colour (ok, col, warn, bad, or mut: neutral)
const ROW = (i) => `(() => { const st = (${SH}).querySelectorAll('.st')[${i}]; return st ? { text: st.textContent, cls: st.className.replace(/^st\\s*/, '') } : null; })()`;
// The passkey step-up (guard.js stepUp): the modal's button, the stub's assertion and the gateway's "verified" clear the
// lock and start the probation.
async function verify(s) {
  const n = state.verifies;
  await clickModal(s);
  await waitFor(s, `((${MODAL}) || {}).shown === false`, 5000);
  await sleep(300);
  return state.verifies > n;
}
async function stepUpNow(s, modality) {
  await ev(s, `window.Continuum.requireStepUp(${JSON.stringify(modality)}); true`);
  await waitFor(s, `((${MODAL}) || {}).shown === true`, 3000);
  return verify(s);
}

try {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId: s } = await send("Target.attachToTarget", { targetId, flatten: true });
  handlers.push((m) => {
    if (m.method !== "Fetch.requestPaused" || m.sessionId !== s) return;
    const { requestId, request } = m.params, url = new URL(request.url);
    const reply = (code, type, text) => send("Fetch.fulfillRequest", { requestId, responseCode: code, responseHeaders: [{ name: "Content-Type", value: type }], body: Buffer.from(text).toString("base64") }, s);
    if (url.pathname === "/__signout_test.html") return reply(200, "text/html; charset=utf-8", html);
    if (url.pathname === "/login.html") return reply(200, "text/html; charset=utf-8", "<!doctype html><title>sign in</title><p>Sign in</p>");
    if (url.pathname === "/guard.js") return reply(200, "application/javascript", GUARD);
    if (SDK_FILES[url.pathname]) return reply(200, "application/javascript", fs.readFileSync(path.join(ROOT, SDK_FILES[url.pathname]), "utf8"));
    let body = {}; try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { /* not JSON */ }
    const [code, out] = api(url.pathname, body);
    reply(code, "application/json", JSON.stringify(out));
  });
  // every request to the origin is answered here (a favicon too): nothing reaches a server that may run on that port
  await send("Fetch.enable", { patterns: [{ urlPattern: ORIGIN + "/*" }] }, s);
  await send("Runtime.enable", {}, s); await send("Page.enable", {}, s);
  const load = async (over, gateway = false, keystroke) => {
    state = fresh(over); html = page(gateway, keystroke);
    await send("Page.navigate", { url: ORIGIN + "/__signout_test.html" }, s);
    await waitFor(s, `!!(${SH}) && !!(${SH}).querySelector('.panel')`, 20000);
    await sleep(1500);
    await ev(s, `(() => { try { localStorage.setItem('continuumGuardMouse', '1'); } catch (e) {} return true; })()`);
  };

  // ---- 1. signed in
  await load();
  // since 2026-11-30 steady sweeps make no window (sdk/js/mouse-features.js isSteadySweep): this walk's steps are of
  // uniform size (4-29 px, variability about 0.44), so part of its windows count as sweeps and its first 60 windows take
  // more steps than they did
  for (let i = 0; i < 14 && state.mouseChecks === 0; i++) await move(s, 200);
  await move(s, 120);
  const rows1 = await ev(s, ROWS), m1 = await ev(s, MODAL);
  ok("1. signed in: mouse checks run and the panel shows the vote", state.mouseChecks > 0 && rows1.some((r) => /low · locks at 33/.test(r)), `${state.mouseChecks} checks, ${JSON.stringify(rows1)}`);
  ok("…nothing says signed out, and no modal", !rows1.some((r) => /signed out/.test(r)) && !(m1 && m1.shown), JSON.stringify(m1));

  // ---- 2. the sign-in ends during use
  state.authed = false;
  const before = state.mouseChecks;
  await move(s, 150);
  const rows2 = await ev(s, ROWS), m2 = await ev(s, MODAL);
  ok("2. the sign-in ends: the next mouse check gets 401 and the panel says so", state.mouseChecks === before + 1 && rows2.some((r) => /mouse: signed out — sign in again/.test(r)),
    `${state.mouseChecks - before} check(s) after, ${JSON.stringify(rows2)}`);
  ok("…the modal says the session has ended and offers the sign-in page", !!m2 && m2.shown && m2.title === "Signed out" && /session has ended/.test(m2.text) && m2.button === "Sign in again",
    JSON.stringify(m2));
  const after = state.mouseChecks;
  await move(s, 300);
  ok("…no further check is sent", state.mouseChecks === after, `${state.mouseChecks - after} more`);
  ok("…the page is not reported as locked by a step-up", (await ev(s, "window.Continuum.isLocked()")) === false);
  await clickModal(s);
  ok("…and its button opens the sign-in page", await waitFor(s, "location.pathname === '/login.html'", 5000), await ev(s, "location.pathname"));

  // ---- 3. the sign-in ended before a step-up (no check noticed it yet)
  await load();
  state.authed = false;
  await ev(s, `window.Continuum.requireStepUp("mouse")`);
  const m3a = await ev(s, MODAL);
  ok("3. a mouse step-up opens the passkey modal", !!m3a && m3a.shown && m3a.title === "Identity check required" && m3a.button === "Verify with passkey", JSON.stringify(m3a));
  await clickModal(s);
  await sleep(800);
  const m3 = await ev(s, MODAL);
  ok("…'Verify' finds the sign-in gone: 'Signed out', with the sign-in button", !!m3 && m3.shown && m3.title === "Signed out" && m3.button === "Sign in again", JSON.stringify(m3));
  ok("…no passkey is asked for", state.options === 0, `${state.options} options requests`);
  ok("…and 'userId required' never appears", !/userId required/.test(JSON.stringify(m3)), m3 && m3.error);

  // ---- 4. a typing check
  await load();
  await ev(s, "document.getElementById('host').focus()");
  await type(s, "the quick brown fox jumps over the lazy dog and then it runs far away into the green field ");
  const ksBefore = state.ksChecks;
  state.authed = false;
  await type(s, "and the dog sleeps all day long in the warm sun near the old house by the river bank ");
  const rows4 = await ev(s, ROWS), m4 = await ev(s, MODAL);
  ok("4. a typing check after the sign-in ended: the panel says signed out", state.ksChecks > ksBefore && rows4.some((r) => /keystroke: signed out — sign in again/.test(r)),
    `${state.ksChecks - ksBefore} check(s), ${JSON.stringify(rows4)}`);
  ok("…and the modal offers the sign-in page", !!m4 && m4.shown && m4.title === "Signed out", JSON.stringify(m4));

  // ---- 5. gateway mode is unchanged
  await load({}, true);
  // since 2026-11-30 steady sweeps make no window (sdk/js/mouse-features.js isSteadySweep): this walk's steps are of
  // uniform size (4-29 px, variability about 0.44), so part of its windows count as sweeps and its first 60 windows take
  // more steps than they did
  for (let i = 0; i < 14 && state.mouseChecks === 0; i++) await move(s, 200);
  state.authed = false;
  const g0 = state.mouseChecks;
  await move(s, 150);
  const rows5 = await ev(s, ROWS), m5 = await ev(s, MODAL);
  ok("5. gateway mode: a 401 on its own session does not show 'signed out'", state.mouseChecks > g0 && !rows5.some((r) => /signed out/.test(r)) && !(m5 && m5.shown && m5.title === "Signed out"),
    `${state.mouseChecks - g0} check(s), ${JSON.stringify(rows5)}`);
  ok("…nor \"watching\": the 401 carries no verdict, and the row says it was not checked", rows5.includes("mouse: not checked (error 401)") && !rows5.some((r) => /watching/.test(r)),
    JSON.stringify(rows5));

  // ---- 6. typing: a check answered 503 model_unavailable, on probation after a step-up
  await load({ gwConfig: GW_TYPING }, true, "on");
  await ev(s, "document.getElementById('host').focus()");
  ok("6. a step-up starts the probation", await stepUpNow(s, "keystroke"), `${state.verifies} verification(s)`);
  state.ksPlan.push(DOWN, KS_PROBE);
  const c6 = await typeUntilCheck(s), r6 = await ev(s, ROW(0)), m6 = await ev(s, MODAL);
  ok("6. typing, a check answered 503 model_unavailable: the row says it was not checked, in the neutral colour, without a score",
    c6 && !!r6 && r6.text === "keystroke: not checked (model unavailable)" && r6.cls === "mut", `${state.ksChecks} check(s), ${JSON.stringify(r6)}`);
  ok("…not \"verified\", and no passkey prompt", !!r6 && !/verified/.test(r6.text) && !(m6 && m6.shown), JSON.stringify({ r6, m6 }));
  const c6b = await typeUntilCheck(s), r6b = await ev(s, ROW(0)), m6b = await ev(s, MODAL);
  ok("…probation goes on: the next packet, suspicious with scored windows, asks for the passkey at once",
    c6b && !!m6b && m6b.shown && !!r6b && /rhythm mismatch/.test(r6b.text) && (await ev(s, "window.Continuum.isLocked()")) === true, JSON.stringify({ r6b, m6b }));
  ok("…and the passkey clears it", await verify(s), `${state.verifies} verification(s)`);
  // three clean verdicts in a row (ADAPT_CLEAN_RUN) send the adaptive popup's dry run; a 503 is not one
  state.ksPlan.push(KS_OK, KS_OK, DOWN);
  for (let i = 0; i < 3; i++) await typeUntilCheck(s);
  const r6c = await ev(s, ROW(0));
  ok("…verified, verified, 503: \"not checked\", and no clean run of three is counted (no dry run)",
    !!r6c && r6c.text === "keystroke: not checked (model unavailable)" && state.probes === 0, `${JSON.stringify(r6c)}, ${state.probes} dry run(s)`);
  await typeUntilCheck(s);
  const r6d = await ev(s, ROW(0));
  ok("…the verdict after the 503 shows \"verified\"", !!r6d && r6d.text === "keystroke: verified · 95%" && r6d.cls === "ok", JSON.stringify(r6d));
  await typeUntilCheck(s);
  ok("…two clean verdicts after the 503 are not a clean run of three", state.probes === 0, `${state.probes} dry run(s)`);
  await typeUntilCheck(s);
  ok("…the third is: the popup asks the server about its sample", state.probes === 1, `${state.probes} dry run(s)`);

  // ---- 7. the mouse: a check answered 503 model_unavailable, on probation after a step-up
  ok("7. a step-up starts the probation again", await stepUpNow(s, "mouse"), `${state.verifies} verification(s)`);
  state.mouseAnswer = DOWN;
  const c7 = await moveUntilCheck(s), r7 = await ev(s, ROW(1));
  ok("7. the mouse, a check answered 503 model_unavailable: the row says it was not checked, in the neutral colour",
    c7 && !!r7 && r7.text === "mouse: not checked (model unavailable)" && r7.cls === "mut", `${state.mouseChecks} check(s), ${JSON.stringify(r7)}`);
  ok("…not \"watching\"", !!r7 && !/watching|low · locks at/.test(r7.text), JSON.stringify(r7));
  state.ksPlan.push(KS_PROBE);
  const c7b = await typeUntilCheck(s), m7b = await ev(s, MODAL);
  ok("…probation goes on: the next typing packet, suspicious with scored windows, asks for the passkey at once",
    c7b && !!m7b && m7b.shown && (await ev(s, "window.Continuum.isLocked()")) === true, JSON.stringify(m7b));
  ok("…and the passkey clears it", await verify(s), `${state.verifies} verification(s)`);
  state.mouseAnswer = null;
  const c7c = await moveUntilCheck(s), r7c = await ev(s, ROW(1));
  ok("…the next mouse verdict shows the usual row", c7c && !!r7c && r7c.text === "mouse: 5/60 low · locks at 33" && r7c.cls === "ok", JSON.stringify(r7c));

  // ---- 8. ca-service's own 503 (with checked: false) and the gateway's 502 when ca-service is down
  state.ksPlan.push(DOWN_CA, NO_CA);
  await typeUntilCheck(s);
  const r8 = await ev(s, ROW(0));
  ok("8. typing, ca-service's own 503 (checked: false; it showed \"gathering…\"): \"not checked (model unavailable)\"",
    !!r8 && r8.text === "keystroke: not checked (model unavailable)" && r8.cls === "mut", JSON.stringify(r8));
  await typeUntilCheck(s);
  const r8b = await ev(s, ROW(0));
  ok("…the gateway's 502 with ca-service down (it showed \"verified\"): \"not checked (error 502)\"",
    !!r8b && r8b.text === "keystroke: not checked (error 502)" && r8b.cls === "mut", JSON.stringify(r8b));
  state.mouseAnswer = DOWN_CA;
  await moveUntilCheck(s);
  const r8c = await ev(s, ROW(1));
  ok("…the mouse, ca-service's own 503 (it showed \"move to check\"): \"not checked (model unavailable)\"",
    !!r8c && r8c.text === "mouse: not checked (model unavailable)" && r8c.cls === "mut", JSON.stringify(r8c));
  state.mouseAnswer = NO_CA;
  await moveUntilCheck(s);
  const r8d = await ev(s, ROW(1));
  ok("…the mouse, the gateway's 502 (it showed \"watching\"): \"not checked (error 502)\"",
    !!r8d && r8d.text === "mouse: not checked (error 502)" && r8d.cls === "mut", JSON.stringify(r8d));

  // ---- 9. in Arabic
  await load({ gwConfig: { ...GW_TYPING, panelLanguage: "ar", panelTheme: "light", managed: ["panelLanguage", "panelTheme"] } }, true, "on");
  await waitFor(s, "!!window.continuumGuardAR", 5000);
  await ev(s, "document.getElementById('host').focus()");
  state.ksPlan.push(DOWN, NO_CA);
  await typeUntilCheck(s);
  const r9 = await ev(s, ROW(0));
  await typeUntilCheck(s);
  const r9b = await ev(s, ROW(0));
  ok("9. in Arabic, both new phrases are translated and no English is left on the row",
    !!r9 && r9.text === "الكتابة: غير مفحوص (النموذج غير متاح)" && !!r9b && r9b.text === "الكتابة: غير مفحوص (خطأ 502)" && ![r9.text, r9b.text].some((x) => /[A-Za-z]/.test(x)),
    JSON.stringify([r9, r9b]));
} catch (e) {
  ok("run completed", false, e.message);
} finally {
  ws.close(); chrome.kill(); await sleep(400); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a lock on Windows */ }
}
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
