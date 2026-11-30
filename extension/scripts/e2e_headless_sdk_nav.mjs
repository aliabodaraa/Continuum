// End-to-end check of the SDK across the pages of a site (2026-11-29), in real headless Chrome. Owner: on the demo app the
// mouse's warming started again at every page and the panel went away for a moment at every click; they should be one
// and continuous between pages. Every page loads the SDK anew, so a page now leaves the next page of the same tab its
// mouse steps (|dx|, |dy| only) and how its panel looked, in sessionStorage (guard.js handOver, takeCarry, paintSnapshot).
//
// Everything is simulated by this script: the demo app's pages at http://demo.test (the SDK in its demo mode, from the
// working copy sdk/guard.js and sdk/js/*), an organisation's pages at http://shop.test (gateway mode, a site key), and
// every /api/ and /v1/sdk/ answer. The passkey library is a stand-in. Nothing real is reached and nothing is stored.
// The mouse is real input (Input.dispatchMouseEvent) and its windows are the real ones (sdk/js/mouse-features.js).
//   1. the first page of a tab: the panel is drawn before the SDK's scripts arrive (they are held back here), with its
//      entrance; checks start after a full buffer
//   2. the next page: the panel is there when the SDK's script runs, before its scripts and settings arrive, with no
//      entrance and with the last page's words; the mouse row never says "warming"; no check before new movement; the
//      first check goes out after a few steps of the new page's movement (it took ~640 before), and its windows are the
//      last page's plus new ones
//   3. what was handed over: steps (pairs of non-negative numbers) and nothing typed; the typing row starts again
//   4. a lock: nothing is handed over while locked; after the passkey the buffer starts from nothing, and no window
//      from before the lock is sent again on any later page; after the unlock the new movement goes on between pages
//   5. stale movement (more than 30 s old) is not taken over; nor after 15 s on a page without the SDK; nor on the page
//      reached from the sign-in page; nor by another user; and steps taken over but not followed by movement within 30 s
//      are let go before they could be checked
//   6. a lock and an unlock in ANOTHER tab of the site: this tab's next page takes nothing over
//   7. a top-up opened ("Add samples", with the passkey): its guided tasks on screen (since 2026-11-30), the next page
//      takes over no step from this one
//   8. the organisation's Arabic and dark colours: the next page's panel is Arabic and dark from its first frame; a
//      panel the organisation hides is never shown on the next page
//   9. gateway mode: the same user's next page goes on; another user's page does not
//
//   node extension/scripts/e2e_headless_sdk_nav.mjs        (GUARD_FILE=<path> tests another copy of guard.js)
import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = 9390;
const CHROME = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
const GUARD = fs.readFileSync(process.env.GUARD_FILE || path.join(ROOT, "sdk", "guard.js"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const T0 = Date.now(), at = () => `[${Math.round((Date.now() - T0) / 1000)} s] `;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + at() + n + (d ? " — " + d : "")); if (!c) bad++; };
const step = (n) => console.log("        " + at() + n);

// ---- the simulated servers; each step sets them
const state = { userId: 7, locked: false, lockNext: false, topUpOpen: false, verifies: 0, look: { lang: "en", theme: "light", panel: "show" },
  hold: {}, checks: [], gwSub: {} };
const MOUSE_OK = { ok: true, checked: true, warmup: false, isSuspicious: false, suspiciousStreak: 0, strikesToLock: 1, requiresPasskeyChallenge: false,
  windowCount: 60, lowWindows: 3, bufferMax: 60, lockAt: 33, meanScore: 0.8, riskToken: "rt" };
// what the demo app's gate answers a locked session (app.js)
const LOCKED = { error: "Passkey verification required before continuing", continuousAuthLocked: true, requiresPasskeyChallenge: true };
const CONFIG = () => ({ windowSize: 50, windowStride: 10, recentWindowCount: 20, sampleWindowCount: 20, checkMinTextChars: 80, adaptiveEnabled: false,
  panel: state.look.panel, keystroke: "on", mouse: "on", onboardingMode: "eager", excludeFieldTypes: ["hidden"],
  panelLanguage: state.look.lang, panelTheme: state.look.theme, managed: ["panelLanguage", "panelTheme", "panel"] });
function api(p, body, page) {
  if (p === "/api/mouse/check" || p === "/v1/sdk/mouse/check") {
    state.checks.push({ page, windows: (body.windows || []).map((w) => JSON.stringify(w)) });
    if (state.lockNext) { state.lockNext = false; state.locked = true; }
    return state.locked ? [423, LOCKED] : [200, MOUSE_OK];
  }
  switch (p) {
    // ---- the demo app (demo mode)
    case "/api/auth/me": return [200, { userId: state.userId, username: "tester", passkeySetupRequired: false, passkeysRegistered: true, continuousAuthLocked: state.locked,
      typingStatus: { trained: true }, isAdmin: false }];
    case "/api/text/config": return [200, CONFIG()];
    case "/api/text/typing-status": return [200, { trained: true, training: false, sampleCount: 5, adaptiveEnabled: false }];
    case "/api/mouse/status": return [200, { enrolled: true, training: false, phase: "enrolled", samplesOnFile: 8, samplesRequired: 8, sampleWindows: 55,
      topUpOpen: state.topUpOpen, topUpSamples: 4, topUpAdded: 0 }];
    case "/api/text/check": return state.locked ? [423, LOCKED] : [200, { ok: true, checked: true, warmup: true, typingEvaluation: { windowCount: 3, modelAvailable: true }, modelConfidence: 0.9 }];
    case "/api/webauthn/auth/options": return [200, { challengeId: "c", challenge: "x" }];
    case "/api/webauthn/auth/complete": state.verifies++; state.locked = false; return [200, { ok: true, mouseUseSample: { offer: false } }];
    case "/api/mouse/topup": state.topUpOpen = true; return [200, { ok: true, open: true, expiresInMs: 3600000, topUp: { open: true, until: Date.now() + 3600000, added: 0, needed: 4, ready: false, mode: "work" } }];
    // ---- the gateway (an organisation's pages)
    case "/v1/sdk/onboarding": return [200, { passkey: true, keystroke: true, keystrokeTraining: false, mouse: true, mousePhase: "enrolled" }];
    case "/v1/sdk/lock/status": return [200, { locked: false }];
    case "/v1/sdk/keystroke/config": return [200, CONFIG()];
    case "/v1/sdk/keystroke/status": return [200, { trained: true, adaptiveEnabled: false }];
    case "/v1/sdk/mouse/status": return [200, { enrolled: true, training: false, phase: "enrolled", samplesOnFile: 8, samplesRequired: 8, sampleWindows: 55 }];
  }
  return [200, {}];
}
const WEBAUTHN = "window.SimpleWebAuthnBrowser = { startAuthentication: async () => ({ id: 'cred', response: {} }), startRegistration: async () => ({}) };";
const token = (sub) => "x." + Buffer.from(JSON.stringify({ sub })).toString("base64url") + ".y";
const page = (host, name) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${name}</title>
  <body style="margin:0;min-height:1400px;font:15px system-ui;background:#f8fafc"><nav style="padding:16px"><a href="/a.html">a</a> · <a href="/b.html">b</a></nav>
  <main style="padding:16px"><h2>Page ${name}</h2><textarea id="ta" rows="5" cols="60"></textarea></main>
  ${host === "shop.test" ? `<script src="/guard.js" data-site-key="SK_NAV" data-session="${token(state.gwSub[name] || "shop-user-1")}" data-keystroke="on" data-mouse="optional"></script>`
    : `<script src="/guard.js?v=21" data-keystroke="on" data-mouse="optional"></script>`}</body></html>`;
function file(host, p) {
  if (/^\/[a-e]\.html$/.test(p)) return page(host, p[1]);
  if (p === "/login.html") return "<!doctype html><title>sign in</title><p>Sign in</p>";
  if (p === "/plain.html") return "<!doctype html><title>plain</title><p>A page of the site without the SDK.</p>";
  if (p === "/guard.js") return "window.__T && (window.__T.guard = performance.now());\n" + GUARD;
  if (p === "/js/keystroke-tracker.js") return "window.__T && (window.__T.deps = performance.now());\n" + fs.readFileSync(path.join(ROOT, "sdk/js/keystroke-tracker.js"), "utf8");
  if (p === "/js/mouse-features.js" || p === "/js/guard-ar.js") return fs.readFileSync(path.join(ROOT, "sdk", p), "utf8");
  if (p === "/vendor/simplewebauthn/index.umd.min.js") return WEBAUTHN;
  return null;
}
// In every new document, before its own scripts: what the last page left (before the SDK takes it out), and when the
// panel appears, how it looks then, and every text the mouse row shows afterwards.
const PROBE = `(() => { const T = window.__T = { ms: [] };
  try { T.ssPanel = sessionStorage.getItem("continuumGuardPanel"); T.ssCarry = sessionStorage.getItem("continuumGuardCarry"); } catch (e) {}
  const watch = () => { const h = document.getElementById("continuum-guard-host"); const r = h && h.shadowRoot; const p = r && r.querySelector(".panel");
    if (!p || T.panel != null) return !!p;
    T.panel = performance.now(); T.anim = p.getAnimations().length; T.opacity = getComputedStyle(p).opacity; T.shown = getComputedStyle(p).display !== "none";
    const cg = r.querySelector(".cg"); T.dir = cg.getAttribute("dir"); T.theme = cg.getAttribute("data-theme"); T.label = r.querySelector(".lbl").textContent;
    const rec = () => { const st = r.querySelectorAll(".st"); const m = st[1] ? st[1].textContent : ""; if (T.ms[T.ms.length - 1] !== m) T.ms.push(m);
      if (getComputedStyle(p).display !== "none") T.everShown = true; };
    rec(); new MutationObserver(rec).observe(r, { subtree: true, childList: true, characterData: true, attributes: true });
    return true; };
  const mo = new MutationObserver(() => { if (watch()) mo.disconnect(); }); mo.observe(document, { childList: true, subtree: true }); })();`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-nav-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, "--no-first-run", "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
let v; for (let i = 0; i < 60 && !v; i++) { try { v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(250); } }
const ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 1; const pend = new Map(), handlers = [], errors = [], sessions = new Set();
ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result || { error: m.error }); pend.delete(m.id); } else if (m.method) handlers.forEach((h) => h(m)); });
// Every command is answered within 30 s, or it counts as failed (a stuck command must not hold the run).
const send = (method, params = {}, s) => new Promise((r) => {
  const i = id++, t = setTimeout(() => { if (pend.has(i)) { pend.delete(i); console.log("        " + at() + "no answer to " + method); r({ error: { message: "timeout " + method } }); } }, 30000);
  pend.set(i, (x) => { clearTimeout(t); r(x); }); ws.send(JSON.stringify({ id: i, method, params, sessionId: s }));
});
const ev = async (s, expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s); return r.result ? r.result.value : undefined; };
const waitFor = async (s, expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(s, expr)) return true; await sleep(100); } return false; };
const SH = "document.getElementById('continuum-guard-host') && document.getElementById('continuum-guard-host').shadowRoot";
const ROWS = `(() => { const r = ${SH}; return r ? [...r.querySelectorAll('.st')].map((x) => x.textContent) : []; })()`;
const MODAL = `(() => { const r = ${SH}; const m = r && r.querySelector('.ov'); return !!m && m.style.display === 'flex'; })()`;
handlers.push((m) => {
  if (m.method === "Runtime.exceptionThrown" && sessions.has(m.sessionId)) errors.push(((m.params.exceptionDetails || {}).exception || {}).description || (m.params.exceptionDetails || {}).text);
  if (m.method !== "Fetch.requestPaused" || !sessions.has(m.sessionId)) return;
  const s = m.sessionId, { requestId, request } = m.params, url = new URL(request.url);
  const reply = (code, type, text) => send("Fetch.fulfillRequest", { requestId, responseCode: code, responseHeaders: [{ name: "Content-Type", value: type }], body: Buffer.from(text).toString("base64") }, s);
  if (url.host !== "demo.test" && url.host !== "shop.test") return reply(404, "text/plain", "");   // nothing leaves this script
  const f = file(url.host, url.pathname), ref = (request.headers && (request.headers.Referer || request.headers.referer)) || "";
  const go = () => {
    if (f != null) return reply(200, url.pathname.endsWith(".html") ? "text/html; charset=utf-8" : "application/javascript; charset=utf-8", f);
    let body = {}; try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { /* not JSON */ }
    const [code, json] = api(url.pathname, body, ref ? new URL(ref).host + new URL(ref).pathname : "");
    reply(code, "application/json", JSON.stringify(json));
  };
  const hold = state.hold[url.pathname] || 0;   // a script or an answer held back, to see what the panel does meanwhile
  if (hold) setTimeout(go, hold); else go();
});
const targetOf = {};
async function tab() {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId: s } = await send("Target.attachToTarget", { targetId, flatten: true });
  sessions.add(s); targetOf[s] = targetId;
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, s);
  await send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE }, s);
  await send("Runtime.enable", {}, s); await send("Page.enable", {}, s);
  return s;
}
// A page opened as a link does (the referrer is the page before), then the guard started (Continuum.onReady).
async function go(s, url, how = "link") {
  if (how === "link") await ev(s, `location.href = ${JSON.stringify(url)}, true`); else await send("Page.navigate", { url }, s);
  if (!(await waitFor(s, `location.href === ${JSON.stringify(url)} && !!window.__T && window.__T.panel != null && !!window.Continuum`, 20000))) step("no panel on " + url + " (at " + (await ev(s, "location.href")) + ")");
  await ev(s, "window.Continuum && window.Continuum.onReady(() => { window.__ready = true; }), true");
  if (!(await waitFor(s, "window.__ready === true", 20000))) step("the guard did not start on " + url);
  await sleep(300);
  return JSON.parse(await ev(s, "JSON.stringify(window.__T)"));
}
let pos = { x: 640, y: 450 }, seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
// A random walk of steps of 4-29 px in every direction, one event per step. gap: ms between two moves; at 30 ms (more
// than a frame) Chrome merges none of them, so n moves are n events (fast moves are often merged when it is busy).
async function move(s, n, gap = 0) {
  for (let i = 0; i < n; i++) {
    const a = rnd() * 2 * Math.PI, d = 4 + Math.floor(rnd() * 26);
    let x = pos.x + d * Math.cos(a), y = pos.y + d * Math.sin(a);
    if (x < 50 || x > 1230) x = pos.x - d * Math.cos(a);
    if (y < 50 || y > 850) y = pos.y - d * Math.sin(a);
    pos = { x, y };
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(pos.x), y: Math.round(pos.y) }, s);
    if (gap) await sleep(gap); else if (i % 4 === 0) await sleep(4);
  }
}
const checksOn = (p) => state.checks.filter((c) => c.page === p);
// Movement until the page has sent a check (a full buffer), then a pause in which its last movement is checked.
async function fill(s, p) {
  const n0 = checksOn(p).length;
  for (let i = 0; i < 6 && checksOn(p).length === n0; i++) {
    await move(s, 300, 17);   // about a frame apart: few merged
    for (let w = 0; w < 12 && checksOn(p).length === n0; w++) await sleep(200);   // a check interval is 1.6 s
  }
  await move(s, 40, 17); await sleep(2000);
  return checksOn(p).length > n0;
}
// Ten moves at a time (none merged), each followed by more than one check interval, until the page sends a check: the
// moves it took.
async function stepsToCheck(s, p, max) {
  const n0 = checksOn(p).length; let steps = 0;
  while (checksOn(p).length === n0 && steps < max) { await move(s, 10, 30); steps += 10; await sleep(1800); }
  return checksOn(p).length > n0 ? steps : null;
}
const latin = (x) => /[A-Za-z]{2,}/.test(String(x || "").replace(/Continuum/g, ""));

try {
  const s = await tab();
  const D = "http://demo.test";

  // ---- 1. the first page of a tab
  step("1. the first page of a tab");
  state.hold = { "/js/keystroke-tracker.js": 1500 };
  let T = await go(s, D + "/a.html", "navigate");
  ok("1. the first page of a tab: the panel is drawn before the SDK's scripts arrive (held back 1.5 s here)", T.panel != null && T.deps != null && T.deps - T.panel > 1000,
    `panel at ${Math.round(T.panel)} ms, scripts at ${Math.round(T.deps)} ms`);
  ok("…with its entrance, as before (nothing to go on from)", T.anim >= 1 && T.ssCarry == null && T.ssPanel == null, `animations ${T.anim}`);
  state.hold = {};
  await ev(s, "localStorage.setItem('continuumGuardMouse', '1'), true");
  ok("…its checks start once its buffer is full", await fill(s, "demo.test/a.html"), `${checksOn("demo.test/a.html").length} checks`);
  await ev(s, "document.getElementById('ta').focus(), true");
  for (const ch of "the quick brown fox jumps over the lazy dog") {   // typed on A: none of it may be handed over
    const code = ch === " " ? 32 : ch.toUpperCase().charCodeAt(0);
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, windowsVirtualKeyCode: code }, s); await sleep(6);
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: ch, windowsVirtualKeyCode: code }, s); await sleep(6);
  }
  await sleep(500);
  const rowsA = await ev(s, ROWS), lastA = checksOn("demo.test/a.html").slice(-1)[0];
  const sentA = new Set(state.checks.flatMap((c) => c.windows));

  // ---- 2. the next page
  step("2. the next page");
  state.hold = { "/js/keystroke-tracker.js": 1500, "/api/text/config": 1500 };
  T = await go(s, D + "/b.html");
  state.hold = {};
  ok("2. the next page: the panel is there as soon as the SDK's script runs, before its scripts and its settings arrive", T.panel - T.guard < 60 && T.deps - T.panel > 1000,
    `script ran at ${Math.round(T.guard)} ms, panel at ${Math.round(T.panel)} ms, scripts at ${Math.round(T.deps)} ms`);
  ok("…in place, with no entrance (nothing fades in)", T.anim === 0 && T.opacity === "1", `animations ${T.anim}, opacity ${T.opacity}`);
  ok("…showing the last page's mouse verdict", T.ms[0] === rowsA[1], `first "${T.ms[0]}", page A ended on "${rowsA[1]}"`);
  ok("…and the mouse row never says it is warming up", T.ms.length > 0 && !T.ms.some((x) => /warming/.test(x)), JSON.stringify(T.ms));
  const n0 = checksOn("demo.test/b.html").length;
  await sleep(2500);
  ok("…no check before the page's own movement", checksOn("demo.test/b.html").length === n0, `${checksOn("demo.test/b.html").length - n0} sent`);
  const stepsB = await stepsToCheck(s, "demo.test/b.html", 100);
  ok("…its first check goes out after a few steps of its own movement (from nothing it takes ~640)", stepsB != null && stepsB <= 100, `${stepsB} steps`);
  const b1 = checksOn("demo.test/b.html")[0] || { windows: [] };
  const fromA = b1.windows.filter((w) => lastA.windows.includes(w)).length, fresh = b1.windows.filter((w) => !sentA.has(w)).length;
  ok("…and its windows are page A's last ones with new ones after them", b1.windows.length === 60 && fromA >= 50 && fresh >= 1 && fromA + fresh === 60,
    `${b1.windows.length} windows: ${fromA} from page A's last check, ${fresh} new`);
  ok("…its row shows the verdict", /low · locks at 33/.test((await ev(s, ROWS))[1]), (await ev(s, ROWS))[1]);

  // ---- 3. what was handed over
  step("3. what was handed over");
  const carried = JSON.parse(T.ssCarry || "null"), snap = JSON.parse(T.ssPanel || "null");
  const keysOk = !!carried && Object.keys(carried).every((k) => ["v", "uid", "fv", "at", "epoch", "last", "pct", "steps"].includes(k));
  const stepsOk = !!carried && Array.isArray(carried.steps) && carried.steps.length >= 640 && carried.steps.every((x) => Array.isArray(x) && x.length === 2 && x.every((n) => typeof n === "number" && n >= 0));
  ok("3. handed over: mouse steps only, pairs of non-negative numbers (|dx|, |dy|), for the last 60 windows", keysOk && stepsOk,
    carried ? `${carried.steps.length} steps; fields ${Object.keys(carried).join(",")}` : "nothing");
  const all = (T.ssCarry || "") + (T.ssPanel || "");
  ok("…and nothing typed: no key code, none of the words typed on page A", !!snap && !/keyCode|quick|brown|lazy/i.test(all), all.slice(0, 160));
  ok("…typing starts again on the new page (its keys are not handed over)", /type 80 characters to start/.test((await ev(s, ROWS))[0]), (await ev(s, ROWS))[0]);

  // ---- 4. a lock
  step("4. a lock");
  const preLock = new Set(state.checks.flatMap((c) => c.windows));
  state.lockNext = true;
  await move(s, 40);
  ok("4. a lock on page B (its check refused 423): the passkey prompt", await waitFor(s, MODAL, 6000));
  T = await go(s, D + "/c.html");
  ok("…the page left while locked handed no step over", T.ssCarry == null, String(T.ssCarry).slice(0, 80));
  ok("…the next page opens locked, with the prompt", await waitFor(s, MODAL, 5000));
  await ev(s, `(${SH}).querySelector('.ov .b').click(), true`);
  await waitFor(s, `!(${MODAL})`, 6000); await sleep(600);
  ok("…one passkey clears it", state.verifies === 1 && !state.locked && !(await ev(s, MODAL)), `${state.verifies} verification(s)`);
  await move(s, 100, 30); await sleep(2000);
  const rowsC = await ev(s, ROWS);
  ok("…and the buffer starts from nothing: no check after 100 steps, the row counts its own windows", checksOn("demo.test/c.html").length === 0 && /warming ([0-9])\/60/.test(rowsC[1]),
    `${checksOn("demo.test/c.html").length} checks; ${rowsC[1]}`);
  const filledC = await fill(s, "demo.test/c.html");
  const c1 = checksOn("demo.test/c.html")[0] || { windows: [] };
  ok("…its first check holds no window from before the lock", filledC && c1.windows.length === 60 && !c1.windows.some((w) => preLock.has(w)), `${c1.windows.filter((w) => preLock.has(w)).length} old`);
  const lastC = checksOn("demo.test/c.html").slice(-1)[0];
  T = await go(s, D + "/d.html");
  const stepsD = await stepsToCheck(s, "demo.test/d.html", 100);
  const d1 = checksOn("demo.test/d.html")[0] || { windows: [] };
  ok("…the movement after the unlock goes on to the next page", stepsD != null && d1.windows.filter((w) => lastC.windows.includes(w)).length >= 50, `${stepsD} steps`);
  ok("…and no window from before the lock is ever sent again", !state.checks.filter((c) => /\/(c|d)\.html$/.test(c.page)).some((c) => c.windows.some((w) => preLock.has(w))));

  // ---- 5. what is not taken over
  step("5. what is not taken over");
  await sleep(32000);   // no movement for longer than CARRY_IDLE_MS (30 s)
  T = await go(s, D + "/e.html");
  await move(s, 100, 30); await sleep(2000);
  ok("5. movement more than 30 s old is not taken over: the next page starts from nothing", T.ms.some((x) => /warming up/.test(x)) && checksOn("demo.test/e.html").length === 0,
    `${JSON.stringify(T.ms)}; ${checksOn("demo.test/e.html").length} checks`);
  await fill(s, "demo.test/e.html");
  await ev(s, "location.href = '/plain.html', true");
  await waitFor(s, "location.pathname === '/plain.html'", 5000);
  await sleep(16000);   // longer than CARRY_NAV_MS (15 s) between the two pages of the SDK
  const ap0 = checksOn("demo.test/a.html").length;
  T = await go(s, D + "/a.html");
  await move(s, 100, 30); await sleep(2000);
  ok("…nor after more than 15 s on a page without the SDK (and the panel comes in as on a first page)", T.ms.some((x) => /warming up/.test(x)) && T.anim >= 1
    && checksOn("demo.test/a.html").length === ap0, `${JSON.stringify(T.ms)}; entrance ${T.anim}; ${checksOn("demo.test/a.html").length - ap0} checks`);
  await fill(s, "demo.test/a.html");
  await ev(s, "location.href = '/login.html', true");
  await waitFor(s, "location.pathname === '/login.html'", 5000);
  T = await go(s, D + "/b.html");
  const bn0 = checksOn("demo.test/b.html").length;
  await move(s, 100, 30); await sleep(2000);
  ok("…nor on the page reached from the sign-in page (a sign-out and a sign-in in between)", T.ms.some((x) => /warming up/.test(x)) && T.anim >= 1 && checksOn("demo.test/b.html").length === bn0,
    `${JSON.stringify(T.ms)}; entrance ${T.anim}; ${checksOn("demo.test/b.html").length - bn0} checks`);
  await fill(s, "demo.test/b.html");
  state.userId = 8;
  T = await go(s, D + "/c.html");
  const cn0 = checksOn("demo.test/c.html").length;
  await move(s, 100, 30); await sleep(2000);
  ok("…nor by another user", T.ms.some((x) => /warming up/.test(x)) && checksOn("demo.test/c.html").length === cn0, `${JSON.stringify(T.ms)}`);
  state.userId = 7;
  // taken over, then the page is left untouched for longer than CARRY_IDLE_MS: its first check would be mostly old
  // movement, so the page goes on from its own steps alone
  await go(s, D + "/d.html");
  await fill(s, "demo.test/d.html");
  T = await go(s, D + "/e.html");
  const took = T.ms.length > 0 && !T.ms.some((x) => /warming/.test(x));
  await sleep(31000);
  const en0 = checksOn("demo.test/e.html").length;
  await move(s, 100, 30); await sleep(2000);
  const rowE = (await ev(s, ROWS))[1];
  ok("…and steps taken over but not followed by movement within 30 s are let go: no check, the page counts its own windows", took
    && checksOn("demo.test/e.html").length === en0 && /warming [0-9]\/60/.test(rowE), `taken ${took}; ${checksOn("demo.test/e.html").length - en0} checks; ${rowE}`);

  // ---- 6. a lock and an unlock in another tab of the site
  step("6. a lock and an unlock in another tab of the site");
  T = await go(s, D + "/d.html");
  await fill(s, "demo.test/d.html");
  const s2 = await tab();
  step("second tab open");
  await go(s2, D + "/e.html", "navigate");
  await ev(s2, "window.Continuum.requireStepUp('mouse'), true");
  const locked2 = await waitFor(s2, MODAL, 4000);
  await ev(s2, `(${SH}).querySelector('.ov .b').click(), true`);
  const unlocked2 = await waitFor(s2, `!(${MODAL})`, 6000);
  step(`second tab: locked ${locked2}, unlocked ${unlocked2}`);
  sessions.delete(s2); await send("Target.closeTarget", { targetId: targetOf[s2] });
  await send("Page.bringToFront", {}, s);   // a tab in the background has its timers slowed
  T = await go(s, D + "/a.html");
  const an0 = checksOn("demo.test/a.html").length;
  await move(s, 100, 30); await sleep(2000);
  ok("6. a lock and an unlock in another tab: this tab's next page takes nothing over", T.ms.some((x) => /warming up/.test(x)) && checksOn("demo.test/a.html").length === an0,
    `${JSON.stringify(T.ms)}; ${checksOn("demo.test/a.html").length - an0} checks`);

  // ---- 7. a top-up opened
  step("7. a top-up opened");
  await fill(s, "demo.test/a.html");
  await ev(s, `(${SH}).querySelector('button[title="Add mouse samples"]').click(), true`);
  await waitFor(s, `!!(${SH}).querySelector('#madd')`, 6000);
  await ev(s, `(${SH}).querySelector('#madd').click(), true`);
  // the top-up's guided tasks (the work session as a top-up) open on this page
  const opened = await waitFor(s, `!!(${SH}).querySelector('#cwork[data-topup="mouse"]')`, 6000);
  T = await go(s, D + "/b.html");
  const bt0 = checksOn("demo.test/b.html").length;
  await move(s, 100, 30); await sleep(2000);
  ok("7. a top-up opened with the passkey: the next page takes over no step from before it", opened && state.topUpOpen && T.ssCarry == null && checksOn("demo.test/b.html").length === bt0,
    `opened ${opened}; handed over ${String(T.ssCarry).slice(0, 60)}`);
  state.topUpOpen = false;

  // ---- 8. the organisation's look
  step("8. the organisation's look");
  state.look = { lang: "ar", theme: "dark", panel: "show" };
  await go(s, D + "/c.html");
  await fill(s, "demo.test/c.html");
  state.hold = { "/api/text/config": 1500, "/js/guard-ar.js": 1500, "/js/keystroke-tracker.js": 1500 };
  T = await go(s, D + "/d.html");
  state.hold = {};
  ok("8. Arabic and dark (the organisation's choice): the next page's panel is so from its first frame, before its settings and the Arabic arrive",
    T.dir === "rtl" && T.theme === "dark" && T.label === "الكتابة" && !latin(T.ms[0]) && T.anim === 0, `${T.dir} ${T.theme} "${T.label}" "${T.ms[0]}"`);
  state.look = { lang: "en", theme: "light", panel: "hide" };
  await go(s, D + "/e.html");
  state.hold = { "/api/text/config": 1500, "/js/keystroke-tracker.js": 1500 };
  T = await go(s, D + "/a.html");
  state.hold = {};
  ok("…a panel the organisation hides is never shown on the next page", T.shown === false && !T.everShown, `shown at first ${T.shown}, ever ${!!T.everShown}`);
  state.look = { lang: "en", theme: "light", panel: "show" };

  // ---- 9. gateway mode
  step("9. gateway mode");
  const G = "http://shop.test";
  state.gwSub = { a: "shop-user-1", b: "shop-user-1", c: "shop-user-2" };
  await go(s, G + "/a.html", "navigate");
  await ev(s, "localStorage.setItem('continuumGuardMouse', '1'), true");
  await go(s, G + "/a.html", "navigate");
  const filledG = await fill(s, "shop.test/a.html");
  const lastG = checksOn("shop.test/a.html").slice(-1)[0] || { windows: [] };
  T = await go(s, G + "/b.html");
  const rowG0 = (await ev(s, ROWS))[1], handedG = JSON.parse(T.ssCarry || "null");
  const stepsG = await stepsToCheck(s, "shop.test/b.html", 100);
  const g1 = checksOn("shop.test/b.html")[0] || { windows: [] };
  ok("9. gateway mode: the same user's next page goes on from the last one", stepsG != null && g1.windows.filter((w) => lastG.windows.includes(w)).length >= 50 && T.anim === 0,
    `${stepsG} steps; page a filled ${filledG} (${checksOn("shop.test/a.html").length} checks); handed over ${handedG ? handedG.steps.length + " steps of " + handedG.uid
      + ", movement " + (Date.now() - handedG.last) + " ms ago" : "nothing"}; row at start "${rowG0}", now "${(await ev(s, ROWS))[1]}"; texts ${JSON.stringify(T.ms)}`);
  await fill(s, "shop.test/b.html");
  T = await go(s, G + "/c.html");
  await move(s, 100, 30); await sleep(2000);
  ok("…another user's page does not", T.ms.some((x) => /warming up/.test(x)) && checksOn("shop.test/c.html").length === 0, `${JSON.stringify(T.ms)}`);

  ok("no script error on any page", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  ok("run completed", false, e && e.stack);
} finally {
  ws.close(); chrome.kill(); await sleep(400); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a lock on Windows */ }
}
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
