// End-to-end check of the extension while half of a mouse enrolment comes from ordinary use (2026-11-27), in real
// headless Chrome with the working copy of the extension loaded. A gateway is simulated by this script (every request to
// http://gw.test is answered here as the server answers since that day; the enrolment page and the SDK are the working
// copy), so nothing real is touched. The user has done the pad's four samples; the rest is his ordinary use of websites.
//   1. the gateway's enrolment page, opened with the pad done: it says the rest comes from ordinary use, and the worker
//      then knows where the enrolment stands
//   2. on a website: the page's mouse checks carry the movement, the server counts the samples, the popup's status and
//      the toolbar follow; nothing is called a missing profile, and no pad sample is sent
//   3. the samples are ready: a small request for the passkey appears on the page, covering and blocking nothing;
//      "Later" takes it away on that page and on a page opened afterwards, and it is back ten minutes later
//   4. its button opens the gateway's page, which asks for the passkey; the confirmation goes with that passkey's own
//      step-up token; the model is built; the request is gone and the website's checks are scored
//   5. (2026-11-30) a top-up open on the server: its samples are the SDK's guided tasks, so though the website's scored
//      answers carry it, the extension shows nothing of it (no request on the page, nothing in the popup's status)
//   6. a website's own SDK marks its page (data-continuum-samples on <html>) while it records a top-up's tasks there.
//      Any script can write that mark, so the extension honours it only while the server says the top-up is open
//      (review of 2026-12-01), and fails closed:
//      6.1 the mark with no top-up open: the checks go on (the server was asked)
//      6.2 the mark with a top-up open: no check from the page, and its buffer dropped; the pause ends at the top-up's
//          `until` although the mark stays, and the checks come back from new movement
//      6.3 the server's status failing: no pause
//      6.4 a reload in the middle of a top-up: the new page asks again and pauses only while the top-up is open; the
//          top-up closed meanwhile, the page that pauses finds out within the half-minute re-check and checks again;
//          a page loaded after it closed does not pause
//
//   node extension/scripts/e2e_headless_ext_mouse_use.mjs
import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXT = path.join(ROOT, "extension");
const GW = "http://gw.test", SITE = "http://site.test", PORT = 9378;
const CHROME = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + n + (d ? " — " + d : "")); if (!c) bad++; };

// ---- the simulated gateway: the pad's four samples are on file, the server collects the rest from the checks
const state = { useAdded: 0, distinct: 0, seen: new Set(), enrolled: false, training: false, trainingPollsLeft: 2, checks: 0, scored: 0, enrolls: 0, verifies: 0, confirms: [], sessions: 0,
  // a trained profile's top-up (the SDK's tasks): open until topUpUntil; statusFail: the mouse status answers 500;
  // statusCalls: how many times the mouse status was asked
  topUpOpen: false, topUpUntil: 0, scoredInTopUp: 0, statusFail: false, statusCalls: 0 };
const topUpNow = () => (state.enrolled && state.topUpOpen && state.topUpUntil > Date.now()
  ? { open: true, until: state.topUpUntil, added: 0, needed: 4, ready: false, mode: "work", sampleWindows: 55 } : null);
const phase = () => (state.enrolled ? "enrolled" : state.training ? "training" : state.useAdded >= 4 ? "confirm" : "use");
const onboarding = () => ({ passkey: true, keystroke: true, keystrokeTraining: false, mouse: state.enrolled, mousePhase: phase(), mouseUse: { added: state.useAdded, needed: 4 } });
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const TOKEN = "x." + b64u({ sub: 77, sk: "SK_EXT" }) + ".y";
function api(p, method, body) {
  if (p === "/v1/sdk/session") { state.sessions++; return { token: TOKEN, userId: 77, onboarding: onboarding() }; }
  if (p === "/v1/sdk/onboarding") return onboarding();
  if (p === "/v1/sdk/lock/status") return { locked: false };
  if (p === "/v1/sdk/keystroke/config") return { windowSize: 50, windowStride: 10, recentWindowCount: 20, sampleWindowCount: 20, sampleFloorWindows: 3,
    checkMinTextChars: 80, adaptiveEnabled: false, panel: "show", keystroke: "on", mouse: "on", onboardingMode: "eager", managed: [], excludeFieldTypes: ["hidden"] };
  if (p === "/v1/sdk/keystroke/status") return { trained: true, adaptiveEnabled: false };
  if (p === "/v1/sdk/keystroke/check") return { ok: true, checked: false };
  if (p === "/v1/sdk/mouse/status") {
    state.statusCalls++;
    if (state.statusFail) return { __status: 500, error: "internal" };
    if (state.training && state.trainingPollsLeft-- <= 0) { state.training = false; state.enrolled = true; }
    const tu = topUpNow();
    return { enrolled: state.enrolled, training: state.training, phase: phase(), padSamples: 4, useNeeded: 4, useAdded: state.enrolled ? 0 : state.useAdded, usePendingWindows: state.distinct % 55,
      samplesOnFile: state.enrolled ? 8 : 4, samplesRequired: 8, sampleWindows: 55, voteN: 60, voteK: 33, topUpSamples: 4, topUpAdded: 0,
      topUpOpen: !!tu, topUpUntil: tu ? new Date(tu.until).toISOString() : null, topUp: tu, topUpMode: "work" };
  }
  if (p === "/v1/sdk/mouse/enroll") { state.enrolls++; return { __status: 409, ok: false, error: "pad_full", phase: phase() }; }
  if (p === "/v1/sdk/mouse/check") {
    state.checks++;
    if (state.enrolled) {
      state.scored++;
      // a top-up open (the SDK's guided tasks): its answers carry it, as ca-service's do
      const tu = topUpNow(), topUp = tu ? { topUp: { ...tu, added: 4, ready: true } } : {};
      if (tu) state.scoredInTopUp++;
      return { ok: true, checked: true, warmup: false, isSuspicious: false, requiresPasskeyChallenge: false, windowCount: 60, lowWindows: 4, bufferMax: 60, lockAt: 33, meanScore: 0.8, riskToken: "rt", ...topUp };
    }
    if (state.training) return { __status: 422, ok: false, error: "No mouse model — enroll first.", enrolled: false, phase: "training" };
    if (state.useAdded < 4) {
      for (const w of body.windows || []) { const k = JSON.stringify(w); if (!state.seen.has(k)) { state.seen.add(k); state.distinct++; } }
      state.useAdded = Math.min(4, Math.floor(state.distinct / 55));
    }
    return { ok: true, checked: false, enrolled: false, learning: true, phase: phase(), use: { added: state.useAdded, needed: 4, pendingWindows: state.useAdded >= 4 ? 0 : state.distinct % 55, sampleWindows: 55 } };
  }
  if (p === "/v1/sdk/passkey/auth/options") return { challengeId: "c" + state.verifies, challenge: "x" };
  if (p === "/v1/sdk/passkey/auth/complete") { state.verifies++; return { verified: true, stepUpToken: "step-" + state.verifies }; }
  if (p === "/v1/sdk/mouse/topup/confirm") {
    state.confirms.push(body.stepUpToken || null);
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    if (state.useAdded < 4) return { __status: 409, ok: false, error: "topup_incomplete", topUp: { added: state.useAdded, needed: 4 } };
    state.training = true; state.trainingPollsLeft = 2;
    return { ok: true, trained: false, training: true };
  }
  return {};
}
const SITE_PAGE = `<!doctype html><meta charset="utf-8"><title>a website</title><body style="height:2000px;margin:0"><p>An ordinary website.</p></body>`;
const WEBAUTHN_STUB = "window.SimpleWebAuthnBrowser = { startAuthentication: async () => ({ id: 'cred', response: {} }), startRegistration: async () => ({}) };";
function serve(url) {
  const u = new URL(url), p = u.pathname;
  const file = (rel, type) => ({ code: 200, type, body: fs.readFileSync(path.join(ROOT, rel), "utf8") });
  if (u.origin === SITE) return p === "/page.html" ? { code: 200, type: "text/html; charset=utf-8", body: SITE_PAGE } : { code: 404, type: "text/plain", body: "" };
  if (u.hostname === "fonts.googleapis.com") return { code: 200, type: "text/css", body: "" };
  if (p === "/connect.html") return file("services/gateway/public/connect.html", "text/html; charset=utf-8");
  if (p.startsWith("/ui/")) return file("services/gateway/public" + p, p.endsWith(".css") ? "text/css" : "application/javascript");
  if (p === "/guard.js") return file("sdk/guard.js", "application/javascript");
  if (p.startsWith("/js/")) return file("sdk" + p, "application/javascript");
  if (p === "/vendor/simplewebauthn/index.umd.min.js") return { code: 200, type: "application/javascript", body: WEBAUTHN_STUB };
  return null;
}

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-ext-mouse-use-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profileDir}`, `--load-extension=${EXT}`,
  `--disable-extensions-except=${EXT}`, "--window-size=1280,900", "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
let v; for (let i = 0; i < 60 && !v; i++) { try { v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(250); } }
const ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 1; const pend = new Map(), errors = [];
const sessions = new Map();   // sessionId -> targetInfo
const send = (method, params = {}, s) => new Promise((r) => { const i = id++; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId: s })); });
const reply = (s, requestId, code, type, body) => send("Fetch.fulfillRequest", { requestId, responseCode: code, body: Buffer.from(body).toString("base64"),
  responseHeaders: [{ name: "Content-Type", value: type }, { name: "Access-Control-Allow-Origin", value: "*" },
    { name: "Access-Control-Allow-Headers", value: "*" }, { name: "Access-Control-Allow-Methods", value: "*" }] }, s);
async function prepare(s, info, waiting) {
  sessions.set(s, info);
  await send("Fetch.enable", { patterns: [{ urlPattern: GW + "/*" }, { urlPattern: SITE + "/*" }, { urlPattern: "https://fonts.googleapis.com/*" }] }, s);
  await send("Runtime.enable", {}, s);
  if (waiting) await send("Runtime.runIfWaitingForDebugger", {}, s);
}
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result || { error: m.error }); pend.delete(m.id); return; }
  if (m.method === "Target.attachedToTarget") { prepare(m.params.sessionId, m.params.targetInfo, m.params.waitingForDebugger); return; }
  if (m.method === "Runtime.exceptionThrown") { errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); return; }
  if (m.method !== "Fetch.requestPaused") return;
  const { requestId, request } = m.params;
  if (request.method === "OPTIONS") { reply(m.sessionId, requestId, 204, "text/plain", ""); return; }
  const f = serve(request.url);
  if (f) { reply(m.sessionId, requestId, f.code, f.type, f.body); return; }
  let body = {}; try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { /* not JSON */ }
  const out = api(new URL(request.url).pathname, request.method, body) || {}, code = out.__status || 200;
  delete out.__status;
  reply(m.sessionId, requestId, code, "application/json", JSON.stringify(out));
});
const ev = async (s, expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s); return r.result ? r.result.value : undefined; };
const waitFor = async (s, expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await ev(s, expr)) return true; } catch { /* navigating */ } await sleep(200); } return false; };
const findSession = (pred) => { for (const [s, t] of sessions) if (pred(t)) return s; return null; };
async function waitSession(pred, ms = 15000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const s = findSession(pred); if (s) return s; await sleep(200); } return null; }

let pos = { x: 640, y: 450 }, seed = 3;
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
  await sleep(1000);
}
const SH = "document.getElementById('continuum-guard-host') && document.getElementById('continuum-guard-host').shadowRoot";
const isEnrolPage = (t) => t.type === "page" && t.url.startsWith(GW + "/connect.html");
const TOAST = `(() => { const t = document.getElementById('__cgUseToast'); if (!t) return null; const r = t.getBoundingClientRect();
  return { title: t.children[0].textContent, text: t.children[1].textContent, go: t.querySelector('#__cgUseGo').textContent, later: t.querySelector('#__cgUseLater').textContent,
    width: Math.round(r.width), height: Math.round(r.height), top: Math.round(r.top), right: Math.round(window.innerWidth - r.right) }; })()`;
const moveUntil = async (s, cond, n = 700, rounds = 30) => { for (let i = 0; i < rounds && !cond(); i++) await Promise.race([move(s, n), sleep(20000)]); return !!cond(); };

try {
  // the extension's worker, then a signed-in account whose pad is done (as after the pad on the gateway's page)
  let swT = null;
  for (let i = 0; i < 80 && !swT; i++) { const { targetInfos } = await send("Target.getTargets"); swT = targetInfos.find((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://")); if (!swT) await sleep(250); }
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { sessionId: sw0 } = await send("Target.attachToTarget", { targetId: swT.targetId, flatten: true });
  await prepare(sw0, swT, false);
  await ev(sw0, `new Promise((r) => chrome.storage.local.set({ cg_account: { gateway: "${GW}", siteKey: "SK_EXT", kind: "personal", label: "test",
    userId: 77, refreshToken: "rt", onboarding: { passkey: true, keystroke: true, mouse: false, mousePhase: "pad" }, linkedAt: new Date().toISOString() } }, () => r(true)))`);
  await sleep(500);
  const worker = () => findSession((t) => t.type === "service_worker") || sw0;
  const status = async () => JSON.parse((await ev(worker(), "JSON.stringify(statusObj(1))").catch(() => null)) || "{}");

  // ---- 1. the gateway's enrolment page, with the pad done
  await ev(worker(), "openEnrol(), true");
  const enrol1 = await waitSession(isEnrolPage);
  const said = enrol1 && (await waitFor(enrol1, "document.getElementById('title') && document.getElementById('title').textContent === 'The pad is done'", 20000));
  const lead1 = enrol1 ? await ev(enrol1, "document.getElementById('lead').textContent") : "";
  ok("1. the enrolment page with the pad done says the rest comes from ordinary use, and shows no pad", said && /use your browser as usual/.test(lead1)
    && !(await ev(enrol1, `!!(${SH}) && !!(${SH}).querySelector('#cpad')`)) && state.enrolls === 0, lead1.slice(0, 120));
  await sleep(1200);
  const st1 = await status();
  ok("…and the worker knows where the enrolment stands", !!st1.mouseUse && st1.mouseUse.kind === "enrol" && st1.mouseUse.added === 0 && st1.account.onboarding.mousePhase === "use" && st1.notEnrolled === null,
    JSON.stringify(st1.mouseUse) + " " + JSON.stringify(st1.account && st1.account.onboarding));
  const { targetInfos: tA } = await send("Target.getTargets");
  const enrolTarget = tA.find(isEnrolPage);
  if (enrolTarget) await send("Target.closeTarget", { targetId: enrolTarget.targetId });
  for (const [s, t] of sessions) if (isEnrolPage(t)) sessions.delete(s);

  // ---- 2. on a website
  await send("Target.createTarget", { url: SITE + "/page.html" });
  let site = await waitSession((t) => t.type === "page" && t.url.startsWith(SITE));
  await waitFor(site, "document.readyState === 'complete'", 10000);
  await sleep(1500);
  const one = await moveUntil(site, () => state.useAdded >= 1);
  await sleep(600);
  const st2 = await status();
  ok("2. on a website the mouse checks carry the movement and the server counts the samples", one && state.checks > 0 && !!st2.mouseUse && st2.mouseUse.added >= 1 && st2.mouseUse.ask === false,
    `${state.checks} checks, ${state.useAdded} samples; ${JSON.stringify(st2.mouseUse)}`);
  ok("…it is not called a missing profile, the toolbar says it is learning, and no page asks for anything yet", st2.notEnrolled === null && /learning from your use [1-3]\/4/.test((st2.bars || {}).mouse || "")
    && (await ev(site, TOAST)) === null && state.enrolls === 0, `${st2.notEnrolled}; bar: ${(st2.bars || {}).mouse}`);

  // ---- 3. the samples are ready
  const all = await moveUntil(site, () => state.useAdded >= 4);
  const asked = await waitFor(site, `!!(${TOAST})`, 8000);
  const toast = await ev(site, TOAST);
  ok("3. with four samples the page shows a small request for the passkey", all && asked && !!toast && /mouse samples are ready/.test(toast.title) && toast.go === "Confirm with passkey" && toast.later === "Later",
    JSON.stringify(toast));
  ok("…at the top right (16 px from the edge, beside the scrollbar), small, and the page under it still works", !!toast && toast.width <= 330 && toast.height < 200 && toast.top <= 20 && toast.right <= 40
    && (await ev(site, "document.elementFromPoint(300, 400) === document.body || document.body.contains(document.elementFromPoint(300, 400))")), JSON.stringify(toast));
  const st3 = await status();
  ok("…the popup's status says the samples wait", !!st3.mouseUse && st3.mouseUse.ready === true && st3.mouseUse.ask === true && /confirm with your passkey/.test((st3.bars || {}).mouse || ""), JSON.stringify(st3.mouseUse));
  await ev(site, "document.getElementById('__cgUseLater').click(), true");
  await sleep(700);
  ok("…\"Later\" takes it away", (await ev(site, TOAST)) === null && (await status()).mouseUse.ask === false && (await status()).mouseUse.ready === true);
  await send("Page.navigate", { url: SITE + "/page.html?again" }, site);
  await waitFor(site, "document.readyState === 'complete' && location.search === '?again'", 10000);
  await sleep(1500);
  ok("…and a page opened afterwards does not ask either", (await ev(site, TOAST)) === null);
  await ev(worker(), "useSnoozeUntil = Date.now() - 1, persistProgress(true), broadcastAll({ type: 'cg:mouse-use', mouseUse: mouseUseInfo() }), true");
  ok("…ten minutes later the request is back", await waitFor(site, `!!(${TOAST})`, 6000));

  // ---- 4. its button, the passkey, the model
  await ev(site, "document.getElementById('__cgUseGo').click(), true");
  const enrol2 = await waitSession(isEnrolPage);
  const last = enrol2 && (await waitFor(enrol2, "document.getElementById('title') && document.getElementById('title').textContent === 'One last step'", 20000));
  const WIN = `(${SH}) && [...(${SH}).querySelectorAll('.ov')].find((o) => o.style.display === 'flex' && /Your samples are ready/.test(o.textContent))`;
  const win = enrol2 && (await waitFor(enrol2, `!!(${WIN})`, 10000));
  ok("4. the request's button opens the gateway's page, which asks for the passkey", !!enrol2 && last && win && (await ev(site, TOAST)) === null, `page ${!!enrol2}, title ${last}, window ${win}`);
  ok("…nothing was confirmed yet", state.confirms.length === 0 && !state.training && !state.enrolled);
  if (enrol2) await ev(enrol2, `(${SH}).querySelector('#mconf').click(), true`);
  const done = enrol2 && (await waitFor(enrol2, "document.getElementById('title').textContent === \"You're all set\"", 25000));
  ok("…the confirmation goes with that passkey's own step-up token, and the model is built", done && state.verifies === 1 && state.confirms.length === 1 && state.confirms[0] === "step-1" && state.enrolled,
    `confirmed with ${JSON.stringify(state.confirms)}, enrolled ${state.enrolled}`);
  await sleep(1200);
  const st4 = await status();
  ok("…the worker is told: the mouse is enrolled and nothing waits", !!st4.account && st4.account.onboarding.mouse === true && st4.mouseUse === null, JSON.stringify(st4.account && st4.account.onboarding) + " " + JSON.stringify(st4.mouseUse));
  // the user closes the enrolment page and is back on the website (a tab behind another one takes no input)
  const { targetInfos: tB } = await send("Target.getTargets");
  for (const t of tB.filter(isEnrolPage)) await send("Target.closeTarget", { targetId: t.targetId });
  for (const [s2, t] of sessions) if (isEnrolPage(t)) sessions.delete(s2);
  await send("Page.bringToFront", {}, site);
  await sleep(500);
  const scored0 = state.scored;
  const judged = await moveUntil(site, () => state.scored > scored0);
  await sleep(600);
  const st5 = await status();
  ok("…and the website's checks are scored from here on", judged && !!st5.mouseVerdict && st5.mouseVerdict.status === "genuine" && (await ev(site, TOAST)) === null, JSON.stringify(st5.mouseVerdict));
  ok("…the extension sent no pad sample of its own at any point", state.enrolls === 0, `${state.enrolls} sent`);

  // ---- 5. a top-up open on the server: the SDK's tasks, nothing the extension shows
  state.topUpOpen = true; state.topUpUntil = Date.now() + 3600000;
  const sin0 = state.scoredInTopUp;
  const judged5 = await moveUntil(site, () => state.scoredInTopUp > sin0 + 1);
  await sleep(800);
  const st6 = await status();
  ok("5. a top-up open on the server (its four even ready): the website's scored answers carry it, and the extension shows nothing of it",
    judged5 && st6.mouseUse === null && !!st6.mouseVerdict && st6.mouseVerdict.status === "genuine" && /it's you/.test((st6.bars || {}).mouse || "") && (await ev(site, TOAST)) === null,
    `${state.scoredInTopUp - sin0} scored; ${JSON.stringify(st6.mouseUse)}; bar ${(st6.bars || {}).mouse}`);
  state.topUpOpen = false;

  // ---- 6. a website's own SDK marks its page while it records a top-up's tasks there: honoured only with the server's word
  const mark = (on) => ev(site, on ? "document.documentElement.setAttribute('data-continuum-samples', 'mouse'), true" : "document.documentElement.removeAttribute('data-continuum-samples'), true");
  const freshPage = async (tag) => {   // the same website again, a new page: its content script starts from nothing
    await send("Page.navigate", { url: SITE + "/page.html?" + tag }, site);
    await waitFor(site, `document.readyState === 'complete' && location.search === '?${tag}'`, 10000);
    await sleep(1500);
  };
  const fill = async () => { const f0 = state.checks; return moveUntil(site, () => state.checks > f0); };   // a full buffer: the page checks
  const checksDuring = async (n) => { const c = state.checks; await move(site, n); await sleep(2200); return state.checks - c; };

  // 6.1 the mark with no top-up open: the checks go on
  state.topUpOpen = false;
  await freshPage("m1");
  const full1 = await fill();
  const q1 = state.statusCalls;
  await mark(true);
  await sleep(2500);   // the page sees the mark at its next tick (every 1.6 s) and the worker asks the server
  const more1 = await checksDuring(900);
  ok("6.1 the page's mark with no top-up open on the server: the server is asked, and the mouse checks go on", full1 && state.statusCalls > q1 && more1 > 0,
    `${state.statusCalls - q1} status asks; ${more1} checks while marked`);

  // 6.2 the mark with a top-up open: paused, and the pause ends at the top-up's end although the mark stays
  await freshPage("m2");
  const full2 = await fill();
  state.topUpOpen = true; state.topUpUntil = Date.now() + 25000;
  await mark(true);
  await sleep(2500);
  const c2 = state.checks;
  let during2 = 0;
  while (Date.now() < state.topUpUntil - 2500) { during2 += await checksDuring(300); }
  ok("6.2 the mark with a top-up open on the server: no mouse check from the page until the top-up's end", full2 && state.checks === c2 && during2 === 0,
    `${state.checks - c2} checks while paused`);
  while (Date.now() < state.topUpUntil + 500) await sleep(250);
  const after2 = await checksDuring(90);
  ok("…what the page held was dropped: a few steps after the end make no check (its buffer starts from nothing)", after2 === 0, `${after2} checks after 90 steps`);
  const t2 = Date.now(), back2 = await moveUntil(site, () => state.checks > c2);
  ok("…and with the mark still there, the checks come back after the top-up's end, from new movement", back2 && (await ev(site, "document.documentElement.hasAttribute('data-continuum-samples')")) === true,
    `${state.checks - c2} checks, ${Date.now() - t2} ms of movement after the end`);
  state.topUpOpen = false;

  // 6.3 the server's status failing: no pause
  await freshPage("m3");
  const full3 = await fill();
  state.topUpOpen = true; state.topUpUntil = Date.now() + 120000; state.statusFail = true;
  const q3 = state.statusCalls;
  await mark(true);
  await sleep(2500);
  const more3 = await checksDuring(900);
  ok("6.3 the server's mouse status failing (a top-up open or not): no pause, the checks go on", full3 && state.statusCalls > q3 && more3 > 0,
    `${state.statusCalls - q3} failed status asks; ${more3} checks while marked`);
  state.statusFail = false; state.topUpOpen = false;

  // 6.4 a reload in the middle of a top-up
  state.topUpOpen = true; state.topUpUntil = Date.now() + 300000;
  await freshPage("m4");
  await fill();
  await mark(true);
  await sleep(2500);
  const p4 = await checksDuring(900);
  await freshPage("m4b");   // the reload: the new page starts without the mark until its SDK sets it again
  const full4 = await fill();
  const q4 = state.statusCalls;
  await mark(true);
  await sleep(2500);
  const c4 = state.checks, p4b = await checksDuring(900);
  ok("6.4 a reload in the middle of a top-up: the new page asks the server again and pauses while the top-up is open", p4 === 0 && full4 && state.statusCalls > q4 && p4b === 0,
    `paused before the reload ${p4 === 0}; ${state.statusCalls - q4} asks on the new page; ${p4b} checks while marked`);
  state.topUpOpen = false;   // confirmed, or ended, on the server while the page still carries the mark
  const t4 = Date.now(), back4 = await moveUntil(site, () => state.checks > c4, 700, 40);
  ok("…the top-up closed meanwhile: the page that pauses finds out at its re-check (every 30 s) and checks again", back4 && Date.now() - t4 < 60000,
    `${state.checks - c4} checks, ${Date.now() - t4} ms after the top-up closed`);
  await freshPage("m4c");
  const full4c = await fill();
  await mark(true);
  await sleep(2500);
  const more4c = await checksDuring(900);
  ok("…and a page loaded after the top-up closed does not pause for the mark", full4c && more4c > 0, `${more4c} checks while marked`);
  await mark(false);
  ok("no script error in the extension or the pages", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  ok("run completed", false, e.message);
} finally {
  ws.close(); chrome.kill(); await sleep(400); try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* a lock on Windows */ }
}
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
