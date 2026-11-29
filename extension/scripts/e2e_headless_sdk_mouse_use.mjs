// End-to-end check of a mouse enrolment with half of its samples from ordinary use (2026-11-27), in real headless Chrome.
//
// A profile made in one sitting on the pad turned its own user down, so the pad gives four samples and the server takes
// the other four from the windows the page's checks carry while there is no model (ca-service lib/mouse.js collectUse).
// The SDK on a page served at the gateway's own origin, with its working copy (sdk/guard.js, sdk/js/*) in place of the
// deployed one, and every /v1/sdk/ call answered by this script as the server answers since that day. A robot does the
// pad's tasks and then moves about, as a person using the page.
//   A. a first enrolment from the panel: the pad asks for four samples and closes; the page says what comes next; the
//      mouse row and a small card show the collection from use as the checks go; the card can be hidden and comes back
//      when the samples are ready; the passkey not given confirms nothing; given, its step-up token goes with the
//      confirmation, the model is built, and the checks are scored
//   B. a page opened in the middle (the samples of use partly there, or all waiting): no pad, the card says where it is
//   C. the onboarding (eager): the pad by itself, the last screen says the mouse model is still learning; opened again
//      later, no window at all
//   D. a lock in the middle: the card goes, and after the passkey the collection starts again from nothing
//   E. "Add samples" on a trained profile: the passkey, then no pad: the samples come from use while the profile goes on
//      judging, and the passkey again adds them
//   F. the reset from the "+ train" window brings the pad back
//   G. Arabic: the card and the windows show no English
//   H. for the extension's enrolment page: Continuum.mouseEnrolment() and confirmMouseSamples()
//   I. the organisation turns the mouse off in its console: a page open at that moment says so at its next check (no
//      switch, no "+") and sends nothing more; a page opened with it off says so from the start; a pad open at that
//      moment closes; Arabic
//   J. a console change reaches an open page at once, with no reload: the mouse on again (when the page comes back into
//      view), the language (at the next check), the colours (on a page left alone, within ten seconds), the mouse off
//      again (at once, with no check)
// The old order of things (a server that takes eight pad samples) is checked by e2e_headless_sdk_mouse.mjs.
//
//   node extension/scripts/e2e_headless_sdk_mouse_use.mjs [screenshot dir]     (GUARD_FILE=<path> tests another copy of guard.js)
import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.argv[2] || path.join(os.tmpdir(), "continuum-mouse-use");
fs.mkdirSync(SHOTS, { recursive: true });
const GW = process.env.CONTINUUM_GATEWAY || "http://localhost:8080", PORT = 9374;
const CHROME = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
const GUARD = fs.readFileSync(process.env.GUARD_FILE || path.join(ROOT, "sdk", "guard.js"), "utf8");
const SDK_FILES = { "/js/mouse-features.js": "sdk/js/mouse-features.js", "/js/keystroke-tracker.js": "sdk/js/keystroke-tracker.js", "/js/guard-ar.js": "sdk/js/guard-ar.js",
  "/vendor/simplewebauthn/index.umd.min.js": "sdk/vendor/simplewebauthn/index.umd.min.js" };
const KINDS = ["dots", "chips", "word", "phrase", "slider", "seek", "line", "menu", "drop"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + n + (d ? " — " + d : "")); if (!c) bad++; };

// ---- what the "server" says, set by each step
let state, look = { lang: "en", theme: "light" };
const fresh = (over) => ({ pad: 0, useAdded: 0, distinct: 0, seen: new Set(), enrolled: false, training: false, trainingPollsLeft: 2, statusPolls: 0, enrolls: [],
  checks: 0, scored: 0, verifies: 0, confirms: [], topUps: [], topUpOpen: false, topUpAdded: 0, committed: 0, resets: 0, locked: false, lockAtCheck: 0, locks: 0,
  onboardingMode: "lazy", ...over });
const phase = () => (state.enrolled ? "enrolled" : state.training ? "training" : state.pad < 4 ? "pad" : state.useAdded >= 4 ? "confirm" : "use");
// the version of the organisation's settings: changes with the console's choices
const settingsVersion = () => [state.orgMouse || "on", look.lang, look.theme].join("|");
// the server's collection: each distinct window once, a sample every 55
function collect(windows, key) {
  for (const w of windows || []) { const k = JSON.stringify(w); if (!state.seen.has(k)) { state.seen.add(k); state.distinct++; } }
  state[key] = Math.min(4, Math.floor(state.distinct / 55));
  return { added: state[key], needed: 4, pendingWindows: state[key] >= 4 ? 0 : state.distinct % 55, sampleWindows: 55 };
}
const dropCollected = () => { state.seen = new Set(); state.distinct = 0; state.useAdded = 0; state.topUpAdded = 0; };
function api(p, method, body) {
  if (p === "/v1/sdk/onboarding") return { passkey: true, keystroke: true, keystrokeTraining: false, mouse: state.enrolled, mousePhase: phase(), mouseUse: { added: state.useAdded, needed: 4 } };
  if (p === "/v1/sdk/lock/status") return { locked: state.locked };
  if (p === "/v1/sdk/keystroke/config") return { windowSize: 50, windowStride: 10, recentWindowCount: 20, sampleWindowCount: 20, sampleFloorWindows: 3,
    checkMinTextChars: 80, adaptiveEnabled: false, panel: "show", keystroke: "off", mouse: state.orgMouse === "off" ? "off" : "on", onboardingMode: state.onboardingMode,
    excludeFieldTypes: ["hidden"], panelLanguage: look.lang, panelTheme: look.theme,
    managed: ["panelLanguage", "panelTheme", "onboarding"].concat(state.orgMouse ? ["mouse"] : []) };   // the console's choices
  // the organisation turned the mouse off in its console: ca-service refuses every mouse route (server.js channelOn)
  const mouseRefused = { __status: 409, ok: false, checked: false, error: "mouse_disabled", note: "mouse protection is turned off for this organisation" };
  if (p === "/v1/sdk/keystroke/status") return { trained: true, adaptiveEnabled: false };
  if (p === "/v1/sdk/mouse/status") {
    state.statusPolls++;
    if (state.training && state.trainingPollsLeft-- <= 0) { state.training = false; state.enrolled = true; }
    return { enrolled: state.enrolled, training: state.training, phase: phase(), padSamples: 4, useNeeded: 4, useAdded: state.enrolled ? 0 : state.useAdded,
      usePendingWindows: state.distinct % 55, samplesOnFile: Math.min(8, state.pad), samplesRequired: 8, sampleWindows: 55, totalWindows: state.pad * 55, needWindows: 440,
      voteN: 60, voteK: 33, topUpSamples: 4, topUpAdded: state.topUpAdded, topUpOpen: state.topUpOpen };
  }
  // the passkey (the page's WebAuthn library is a stand-in here); a verified passkey lifts a lock
  if (p === "/v1/sdk/passkey/auth/options") return { challengeId: "c1", challenge: "x" };
  if (p === "/v1/sdk/passkey/auth/complete") { state.verifies++; state.locked = false; return { verified: true, stepUpToken: "step-" + state.verifies }; }
  if (p === "/v1/sdk/mouse/enroll") {
    state.enrolls.push({ windows: body.windows || [], topUpToken: body.topUpToken || null });
    if (state.orgMouse === "off") return { ...mouseRefused };
    if (state.enrolled) return { __status: 409, ok: false, error: "already_enrolled" };
    if (state.pad >= 4) return { __status: 409, ok: false, error: "pad_full", phase: phase(), padSamples: 4, use: { added: state.useAdded, needed: 4 } };
    state.pad++;
    return { ok: true, trained: false, phase: state.pad >= 4 ? "use" : "pad", samplesOnFile: state.pad, samplesRequired: 8, padSamples: 4,
      use: { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 }, useMinutes: 12, sampleWindows: 55, totalWindows: state.pad * 55 };
  }
  if (p === "/v1/sdk/mouse/check") {
    state.checks++;
    if (state.orgMouse === "off") return { ...mouseRefused };
    if (state.locked) return { __status: 423, ok: false, checked: true, locked: true, warmup: false, isSuspicious: true, requiresPasskeyChallenge: true };
    if (state.lockAtCheck && state.checks >= state.lockAtCheck) {   // the server locks the account (the other channel, say): what was collected is dropped
      state.lockAtCheck = 0; state.locked = true; state.locks++; dropCollected();
      return { __status: 423, ok: false, checked: true, locked: true, warmup: false, isSuspicious: true, requiresPasskeyChallenge: true };
    }
    if (!state.enrolled) {
      const ph = phase();
      if (ph === "use" || ph === "confirm") {
        const use = ph === "use" ? collect(body.windows, "useAdded") : { added: 4, needed: 4, pendingWindows: 0, sampleWindows: 55 };
        return { ok: true, checked: false, enrolled: false, learning: true, phase: use.added >= 4 ? "confirm" : "use", use };
      }
      return { __status: 422, ok: false, error: "No mouse model — enroll first.", enrolled: false, phase: ph };
    }
    state.scored++;
    const out = { ok: true, checked: true, warmup: false, isSuspicious: false, suspiciousStreak: 0, strikesToLock: 1, requiresPasskeyChallenge: false,
      windowCount: 60, lowWindows: 3, bufferMax: 60, lockAt: 33, meanScore: 0.8 };
    if (state.topUpOpen) { const use = collect(body.windows, "topUpAdded"); out.topUp = { open: true, ...use, ready: use.added >= 4 }; }
    return out;
  }
  // "Add samples": the passkey's step-up token opens the top-up at the server, which then collects from the checks
  if (p === "/v1/sdk/mouse/topup") {
    state.topUps.push(body.stepUpToken || null);
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    if (!state.enrolled) return { __status: 409, ok: false, error: "not_enrolled" };
    dropCollected(); state.topUpOpen = true;
    return { ok: true, topUpToken: "grant-" + state.verifies, expiresInMs: 3600000, maxSamples: 8, open: true, topUp: { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 } };
  }
  // the end: only with the step-up token of a passkey verified after the samples
  if (p === "/v1/sdk/mouse/topup/confirm") {
    state.confirms.push(body.stepUpToken || null);
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    const have = state.enrolled ? state.topUpAdded : state.useAdded;
    if (have < 4 || (!state.enrolled && state.pad < 4)) return { __status: 409, ok: false, error: "topup_incomplete", topUp: { added: have, needed: 4 } };
    state.committed += 4; dropCollected(); state.topUpOpen = false; state.training = true; state.trainingPollsLeft = 2;
    if (!state.enrolled) state.pad = 8;
    return { ok: true, trained: state.enrolled, training: true };
  }
  if (p === "/v1/sdk/mouse/reset") {
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    state.resets++; state.pad = 0; state.enrolled = false; state.training = false; state.topUpOpen = false; dropCollected();
    return { ok: true };
  }
  return {};
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-mouse-use-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, "--no-first-run", "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
let v; for (let i = 0; i < 60 && !v; i++) { try { v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(250); } }
const ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 1; const pend = new Map(), handlers = [];
ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result || { error: m.error }); pend.delete(m.id); } else if (m.method) handlers.forEach((h) => h(m)); });
const send = (method, params = {}, s) => new Promise((r) => { const i = id++; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId: s })); });
const ev = async (s, expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s); return r.result ? r.result.value : undefined; };
const waitFor = async (s, expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(s, expr)) return true; await sleep(150); } return false; };
const SH = "document.getElementById('continuum-guard-host') && document.getElementById('continuum-guard-host').shadowRoot";
const OPEN = `[...((${SH}) ? (${SH}).querySelectorAll('.ov') : [])].find((o) => o.style.display === 'flex')`;   // the popup on screen
const WIZ = `(() => { const ov = ${OPEN}; const t = ov && ov.querySelector('.card .t');
  return t ? { title: t.textContent, pad: !!ov.querySelector('#cpad'), reset: !!ov.querySelector('#mreset') } : null; })()`;
const wiz = (s) => ev(s, WIZ);
const ROWS = `(() => { const r = ${SH}; return r ? [...r.querySelectorAll('.st')].map((x) => x.textContent) : []; })()`;   // the panel's two lines
const clickIn = (s, sel) => ev(s, `(() => { const b = (${SH}).querySelector(${JSON.stringify(sel)}); if (b) b.click(); return !!b; })()`);
// The task on the pad: its kind, its number, and where its start (data-tk-a) and end (data-tk-b) are on the page.
const TASK = `(() => { const sh = ${SH}; const pad = sh && sh.querySelector('#cpad'); const st = pad && pad.querySelector('.tk-stage'); if (!st) return null;
  const c = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }; };
  const all = (q) => [...st.querySelectorAll(q)].map(c);
  return { kind: st.getAttribute('data-kind'), seq: st.getAttribute('data-seq'), a: c(st.querySelector('[data-tk-a]')), b: c(st.querySelector('[data-tk-b]')),
    words: all('.tk-w'), chips: all('.tk-chip'), dot: c(st.querySelector('.pt')), say: pad.querySelector('.tk-say').textContent,
    pips: pad.querySelectorAll('.tk-n i.on').length, text: pad.textContent + ' ' + (sh.querySelector('#mdiag') || {}).textContent + ' ' + (sh.querySelector('.msamp') || {}).textContent }; })()`;
const RESET_SHOWN = `(() => { const r = (${SH}).querySelector('#mresetrow'); return !!r && getComputedStyle(r).display !== 'none'; })()`;
async function shot(s, name) {
  const r = await ev(s, `(() => { const ov = ${OPEN}; const c = ov && ov.querySelector('.card'); if (!c) return null; const b = c.getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; })()`);
  const p = await send("Page.captureScreenshot", r ? { format: "png", clip: { ...r, scale: 1 } } : { format: "png" }, s);
  if (p && p.data) fs.writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from(p.data, "base64"));
}

const token = "x." + Buffer.from(JSON.stringify({ sub: "mouse-test-user" })).toString("base64url") + ".y";
// data-mouse="optional" as on the demo site's pages: the console's choice overrides it only when it is "managed"
const html = `<!doctype html><meta charset="utf-8"><title>mouse test</title><body style="height:2000px"><p>An organisation's page.</p>
  <script src="/guard.js" data-site-key="SK_MOUSE_TEST" data-session="${token}" data-mouse="optional"></script>`;

let pos = { x: 640, y: 450 }, seed = 1;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
// A random walk of steps of 4-29 px in every direction inside the window, one event per step: movement, no task.
async function move(s, n) {
  for (let i = 0; i < n; i++) {
    const a = rnd() * 2 * Math.PI, d = 4 + Math.floor(rnd() * 26);
    let x = pos.x + d * Math.cos(a), y = pos.y + d * Math.sin(a);
    if (x < 50 || x > 1230) x = pos.x - d * Math.cos(a);   // turn back at the edges, so every step moves
    if (y < 50 || y > 850) y = pos.y - d * Math.sin(a);
    pos = { x, y };
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(pos.x), y: Math.round(pos.y) }, s);
    if (i % 4 === 0) await sleep(4);
  }
  await sleep(900);   // the recorder looks every 400 ms; a save and its answer
}
// Movement until the guard has sent a check, at most `rounds` times `n` steps; returns the checks sent since `from`.
// A fixed amount is sometimes too little: Chrome merges mouse moves when it is busy (of 1500 sent the page saw 926 in
// one run, 2026-11-26), and after a pause the guard starts from nothing and needs 60 windows, 640 steps, for a check.
// A guard that stays paused sends none however long this moves.
async function moveUntilChecked(s, from, n = 800, rounds = 6) {
  for (let i = 0; i < rounds && state.checks <= from; i++) await move(s, n);
  return state.checks - from;
}
// ---- the robot: real mouse input, as a person would do each task
const mouse = (s, type, extra = {}) => send("Input.dispatchMouseEvent", { type, x: Math.round(pos.x), y: Math.round(pos.y), ...extra }, s);
async function glide(s, x, y, held) {   // to (x, y) in steps of 5-13 px, a little off the straight line
  const sx = pos.x, sy = pos.y, n = Math.max(2, Math.round(Math.hypot(x - sx, y - sy) / (5 + rnd() * 8)));
  for (let i = 1; i <= n; i++) {
    const f = i / n, j = i < n ? 3 : 0;
    pos = { x: sx + (x - sx) * f + (rnd() - 0.5) * j, y: sy + (y - sy) * f + (rnd() - 0.5) * j };
    await mouse(s, "mouseMoved", held ? { button: "left", buttons: 1 } : {});
    if (i % 4 === 0) await sleep(4);
  }
}
const press = (s, n = 1) => mouse(s, "mousePressed", { button: "left", buttons: 1, clickCount: n });
const release = (s, n = 1) => mouse(s, "mouseReleased", { button: "left", buttons: 0, clickCount: n });
const click = async (s) => { await press(s); await sleep(30); await release(s); };
const drag = async (s, a, b) => { await glide(s, a.x, a.y); await press(s); await sleep(30); await glide(s, b.x, b.y, true); await sleep(30); await release(s); };
// Does the task on the pad; returns its kind once the pad has moved on to the next one, null otherwise.
async function doTask(s, before) {
  const k = await ev(s, TASK);
  if (!k || !k.kind) { await sleep(150); return null; }
  if (before) await before(k);
  if (k.kind === "dots") { for (let i = 0; i < 3; i++) { const d = ((await ev(s, TASK)) || {}).dot; if (!d) break; await glide(s, d.x, d.y); await click(s); await sleep(40); } }
  else if (k.kind === "chips") { for (const c of k.chips) { await glide(s, c.x, c.y); await click(s); await sleep(30); } }
  else if (k.kind === "word") { await glide(s, k.a.x, k.a.y); await press(s, 1); await release(s, 1); await sleep(40); await press(s, 2); await release(s, 2); }
  else if (k.kind === "phrase" || k.kind === "slider" || k.kind === "drop") await drag(s, k.a, k.b);
  else if (k.kind === "seek") { await glide(s, k.b.x, k.b.y); await click(s); }
  else if (k.kind === "line") { for (const w of k.words) await glide(s, w.x, w.y); }
  else if (k.kind === "menu") { await glide(s, k.a.x, k.a.y); await click(s); await sleep(150); const m = await ev(s, TASK); if (m && m.b) { await glide(s, m.b.x, m.b.y); await click(s); } }   // the pad may have closed meanwhile (a saved sample ended the flow)
  const moved = await waitFor(s, `(() => { const k = ${TASK}; return !k || k.seq !== ${JSON.stringify(k.seq)}; })()`, 3000);
  return moved ? k.kind : null;
}
// Does tasks until the SDK has sent `n` samples in all; returns how many tasks it took.
async function work(s, n, max = 40) {
  let did = 0;
  for (let i = 0; i < max && state.enrolls.length < n; i++) { if (await doTask(s)) did++; if (!(await ev(s, TASK))) break; }
  await sleep(900);
  return did;
}

try {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId: s } = await send("Target.attachToTarget", { targetId, flatten: true });
  handlers.push((m) => {
    if (m.method !== "Fetch.requestPaused" || m.sessionId !== s) return;
    const { requestId, request } = m.params, url = new URL(request.url);
    const reply = (code, type, text) => send("Fetch.fulfillRequest", { requestId, responseCode: code, responseHeaders: [{ name: "Content-Type", value: type }], body: Buffer.from(text).toString("base64") }, s);
    if (url.pathname === "/__mouse_test.html") return reply(200, "text/html; charset=utf-8", html);
    if (url.pathname === "/guard.js") return reply(200, "application/javascript; charset=utf-8", GUARD);
    // the passkey prompt itself cannot run in headless Chrome: the library that shows it answers, or refuses as a cancel does
    if (url.pathname === "/vendor/simplewebauthn/index.umd.min.js") return reply(200, "application/javascript; charset=utf-8",
      "window.__passkey = 'ok'; window.SimpleWebAuthnBrowser = { startAuthentication: async () => { if (window.__passkey !== 'ok') throw new Error('The operation was cancelled'); return { id: 'cred', response: {} }; }, startRegistration: async () => ({}) };");
    if (SDK_FILES[url.pathname]) return reply(200, "application/javascript; charset=utf-8", fs.readFileSync(path.join(ROOT, SDK_FILES[url.pathname]), "utf8"));
    let body = {}; try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { /* not JSON */ }
    const out = api(url.pathname, request.method, body) || {}, code = out.__status || 200;
    delete out.__status;
    // as ca-service since 2026-11-29: the settings, the checks, the samples and the statuses carry the version of the
    // organisation's settings they were made with
    if (/^\/v1\/sdk\/(keystroke\/(config|check|status)|mouse\/(check|enroll|status))$/.test(url.pathname)) out.settingsVersion = settingsVersion();
    reply(code, "application/json", JSON.stringify(out));
  });
  await send("Fetch.enable", { patterns: [{ urlPattern: GW + "/__mouse_test.html*" }, { urlPattern: GW + "/guard.js*" }, { urlPattern: GW + "/js/*" },
    { urlPattern: GW + "/vendor/*" }, { urlPattern: GW + "/v1/sdk/*" }] }, s);
  await send("Runtime.enable", {}, s); await send("Page.enable", {}, s);
  const errors = [];
  handlers.push((m) => { if (m.sessionId === s && m.method === "Runtime.exceptionThrown") errors.push(((m.params.exceptionDetails || {}).exception || {}).description || (m.params.exceptionDetails || {}).text || "error"); });
  const ADD = 'button[title="Add mouse samples"], button[title="أضف عيّنات فأرة"]';
  const load = async (over) => {
    state = fresh(over);
    await send("Page.navigate", { url: GW + "/__mouse_test.html" }, s);
    await waitFor(s, `!!(${SH}) && !!(${SH}).querySelector(${JSON.stringify(ADD)})`, 20000);
    await sleep(1500);   // config, onboarding and the lock status come before the guard starts
  };
  const openPad = async () => { await clickIn(s, ADD); return waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 5000); };
  const head = () => ev(s, `((${SH}).querySelector('#mhead') || {}).textContent`);
  const pips = () => ev(s, `(${SH}).querySelectorAll('.mpip').length`);
  // the small card of the collection from use: null when it is not on screen
  const CARD = `(() => { const r = ${SH}; const c = r && r.querySelector('#cgmuse'); if (!c || getComputedStyle(c).display === 'none') return null;
    const shown = (e) => !!e && getComputedStyle(e).display !== 'none', lb = c.querySelector('.lb');
    return { title: c.querySelector('.ltt').textContent, text: c.querySelector('.lm').textContent, bar: c.querySelector('.lp>i').style.width,
      go: shown(lb) && shown(c.querySelector('.go')) ? c.querySelector('.go').textContent : null, gh: shown(lb) ? c.querySelector('.gh').textContent : null,
      err: shown(c.querySelector('.le')) ? c.querySelector('.le').textContent : '', dir: getComputedStyle(c).direction }; })()`;
  const card = () => ev(s, CARD);
  const mouseRow = async () => ((await ev(s, ROWS)) || []).pop() || "";
  const wizText = () => ev(s, `(() => { const ov = ${OPEN}; const c = ov && ov.querySelector('.card'); return c ? c.textContent : ''; })()`);
  const shownIn = (sel) => ev(s, `(() => { const e = (${SH}).querySelector(${JSON.stringify(sel)}); return !!e && getComputedStyle(e).display !== 'none'; })()`);
  const MSW = `[...(${SH}).querySelectorAll('.tgl')].pop()`;   // the panel's mouse switch
  // Movement until `cond()` holds, at most `rounds` times `n` steps (Chrome merges mouse moves when it is busy).
  const moveUntil = async (cond, n = 800, rounds = 14) => { for (let i = 0; i < rounds && !cond(); i++) await move(s, n); await sleep(400); return !!cond(); };
  const cardShot = async (name) => { const p = await send("Page.captureScreenshot", { format: "png" }, s); if (p && p.data) fs.writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from(p.data, "base64")); };

  // ---- A. a first enrolment from the panel
  await load();
  const padOpen = await openPad();
  ok("A. no model: the pad asks for its own share, four samples", padOpen && (await head()) === "Sample 1 of 4" && (await pips()) === 4, `${await head()}, ${await pips()} pips`);
  await shot(s, "en-pad-of-four");
  await work(s, 4, 90);
  const padDone = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'The pad is done ✓' && !(${WIZ}).pad`, 8000);
  ok("…after the fourth the pad closes and the window says what comes next, and how long (the server's pace)", padDone && state.enrolls.length === 4 && state.pad === 4
    && /other 4 samples from your normal mouse movement/.test(await wizText()) && /about 12 minutes/.test(await wizText()),
    `${state.enrolls.length} samples sent; ${(await wizText()).slice(0, 160)}`);
  await shot(s, "en-pad-done");
  await clickIn(s, "#mgot");
  await sleep(400);
  const rowA = await mouseRow(), cardA = await card();
  ok("…the mouse switch is on, its row says it is learning from use, and no window is left", (await ev(s, `(${MSW}).getAttribute('aria-checked')`)) === "true" && /learning from your use 0\/4/.test(rowA) && !(await wiz(s)), rowA);
  ok("…a small card says the same: sample 1 of 4, carry on as usual", !!cardA && cardA.title === "Learning your mouse movement" && /sample 1 of 4/.test(cardA.text) && cardA.gh === "Hide" && cardA.go === null, JSON.stringify(cardA));
  await cardShot("en-card-learning");
  const checksA = state.checks;
  const one = await moveUntil(() => state.useAdded >= 1);
  await sleep(1800);
  const cardA1 = await card(), rowA1 = await mouseRow();
  ok("…its checks carry the movement, and the server's count shows on the row and the card", one && state.checks > checksA && /learning from your use [1-3]\/4/.test(rowA1) && !!cardA1 && /sample [2-4] of 4/.test(cardA1.text),
    `${state.checks - checksA} checks, ${state.useAdded} samples; row: ${rowA1}; card: ${cardA1 && cardA1.text}`);
  ok("…and no more pad samples are sent", state.enrolls.length === 4, `${state.enrolls.length} sent`);
  await clickIn(s, "#cgmuse .gh");
  await sleep(300);
  ok("…\"Hide\" takes the card away while the collection goes on", (await card()) === null && /learning from your use/.test(await mouseRow()));
  // "+ train" meanwhile: where it stands, with the reset, no pad
  await clickIn(s, ADD);
  await waitFor(s, `!!(${WIZ})`, 5000);
  const wA = await wiz(s);
  ok("…\"+ train\" meanwhile shows where it stands, with the reset and no pad", !!wA && wA.title === "Your mouse model is learning from your use" && !wA.pad && wA.reset && /Samples of your normal use: [1-3] of 4/.test(await wizText()) && !(await shownIn("#mconf")),
    JSON.stringify(wA) + " " + (await wizText()).slice(0, 80));
  await clickIn(s, "#mdone");
  const all = await moveUntil(() => state.useAdded >= 4, 800, 30);
  await sleep(1800);
  const cardA4 = await card(), rowA4 = await mouseRow();
  ok("…with four samples the card comes back by itself and asks for the passkey", all && !!cardA4 && cardA4.title === "Your samples are ready" && cardA4.go === "Confirm with passkey" && /only if all the mouse movement since the pad was yours/.test(cardA4.text),
    JSON.stringify(cardA4));
  ok("…the row says so too, and the model is not built yet", /samples ready — confirm/.test(rowA4) && state.confirms.length === 0 && !state.training && !state.enrolled, rowA4);
  await cardShot("en-card-ready");
  await ev(s, "window.__passkey = 'cancel'; true");
  await clickIn(s, "#cgmuse .go");
  await sleep(1200);
  const cardAc = await card();
  ok("…the passkey not given: the server is not asked, and the card says why", state.confirms.length === 0 && !!cardAc && cardAc.title === "Your samples are ready" && !!cardAc.err, JSON.stringify(cardAc));
  await ev(s, "window.__passkey = 'ok'; true");
  await clickIn(s, "#cgmuse .go");
  const building = await waitFor(s, `(${CARD}) && (${CARD}).title === 'Building your mouse model…'`, 6000);
  ok("…the passkey given: its step-up token goes with the confirmation and the model is being built", building && state.verifies === 1 && state.confirms.length === 1 && state.confirms[0] === "step-1" && state.committed === 4,
    `confirmed with ${JSON.stringify(state.confirms)}; card: ${JSON.stringify(await card())}`);
  const built = await waitFor(s, `!(${CARD}) && window.Continuum.mouseEnrolment().phase === 'enrolled'`, 20000);
  ok("…then the card goes and the mouse is watched", built && state.enrolled && /watching|low/.test(await mouseRow()), `row: ${await mouseRow()}`);
  const scoredA = state.scored;
  const judged = await moveUntil(() => state.scored > scoredA);
  await sleep(1800);
  ok("…and its checks are scored from here on", judged && /low · locks at 33/.test(await mouseRow()), `${state.scored - scoredA} scored; row: ${await mouseRow()}`);
  ok("…the whole enrolment sent four pad samples and no fifth", state.enrolls.length === 4, `${state.enrolls.length} sent`);

  // ---- B. a page opened in the middle
  await load({ pad: 4, useAdded: 2, distinct: 110 });
  const cardB = await card();
  ok("B. a page opened in the middle: no pad, no window, and the card says where it stands", !(await wiz(s)) && !!cardB && /sample 3 of 4/.test(cardB.text) && /learning from your use 2\/4/.test(await mouseRow()),
    `${JSON.stringify(cardB)}; row: ${await mouseRow()}`);
  await clickIn(s, ADD);
  await waitFor(s, `!!(${WIZ})`, 5000);
  ok("…\"+ train\" opens no pad either", ((await wiz(s)) || {}).title === "Your mouse model is learning from your use" && !((await wiz(s)) || {}).pad && state.enrolls.length === 0, JSON.stringify(await wiz(s)));
  await clickIn(s, "#mdone");
  await load({ pad: 4, useAdded: 4, distinct: 220 });
  const cardB4 = await card();
  ok("…opened when the samples all wait: the card asks for the passkey at once, with no movement needed", !!cardB4 && cardB4.title === "Your samples are ready" && cardB4.go === "Confirm with passkey" && state.checks === 0, JSON.stringify(cardB4));
  await clickIn(s, "#cgmuse .gh");
  await sleep(300);
  ok("…\"Later\" takes it away, and the row still says the samples wait", (await card()) === null && /samples ready — confirm/.test(await mouseRow()), await mouseRow());
  await clickIn(s, ADD);
  await waitFor(s, `!!(${WIZ})`, 5000);
  ok("…and \"+ train\" then offers the confirmation", ((await wiz(s)) || {}).title === "Your samples are ready" && (await shownIn("#mconf")), JSON.stringify(await wiz(s)));
  await clickIn(s, "#mconf");
  const builtB = await waitFor(s, `window.Continuum.mouseEnrolment().phase === 'enrolled'`, 20000);
  ok("…which builds the model with its own passkey", builtB && state.confirms[0] === "step-1" && state.committed === 4, `confirmed with ${JSON.stringify(state.confirms)}`);

  // ---- C. the onboarding
  await load({ onboardingMode: "eager" });
  const padC = await waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 8000);
  ok("C. the onboarding opens the pad by itself, for four samples", padC && (await head()) === "Sample 1 of 4", String(await head()));
  await work(s, 4, 90);
  const endC = await waitFor(s, `(${WIZ}) && (${WIZ}).title === "You're verified"`, 8000);
  ok("…its last screen says the mouse model is still learning from use", endC && /still learning from your normal use of the site/.test(await wizText()), (await wizText()).slice(0, 160));
  await shot(s, "en-onboarding-end");
  await clickIn(s, "#cd");
  await sleep(600);
  const cardC = await card();
  ok("…and then the page is free, with the card", !(await wiz(s)) && !!cardC && cardC.title === "Learning your mouse movement" && state.enrolls.length === 4, JSON.stringify(cardC));
  await load({ onboardingMode: "eager", pad: 4, useAdded: 1, distinct: 55 });
  ok("…opened again later: no window at all, the collection goes on", !(await wiz(s)) && !!(await card()) && /sample 2 of 4/.test(((await card()) || {}).text || ""), JSON.stringify(await card()));
  const checksC = state.checks;
  ok("…and its checks go on", await moveUntil(() => state.checks > checksC), `${state.checks - checksC} checks`);

  // ---- D. a lock in the middle
  await load({ pad: 4, useAdded: 2, distinct: 110, lockAtCheck: 1 });
  const lockedD = await moveUntil(() => state.locks > 0);
  const modalD = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Identity check required'`, 6000);
  ok("D. a lock in the middle: the passkey prompt is up and the card is gone", lockedD && modalD && (await card()) === null, JSON.stringify(await wiz(s)));
  await ev(s, `(() => { const ov = ${OPEN}; const b = ov && ov.querySelector('.b'); if (b) b.click(); return !!b; })()`);
  const unlockedD = await waitFor(s, `!(${WIZ}) && !!(${CARD})`, 8000);
  const cardD = await card();
  ok("…after the passkey the collection starts again from nothing", unlockedD && !!cardD && /sample 1 of 4/.test(cardD.text) && /learning from your use 0\/4/.test(await mouseRow()) && state.useAdded === 0,
    `${JSON.stringify(cardD)}; row: ${await mouseRow()}`);
  const againD = await moveUntil(() => state.useAdded >= 1);
  ok("…and goes on from fresh movement", againD, `${state.useAdded} samples`);

  // ---- E. "Add samples" on a trained profile
  await load({ pad: 8, enrolled: true });
  for (let i = 0; i < 4 && state.scored === 0; i++) {
    if ((await ev(s, `(${MSW}).getAttribute('aria-checked')`)) !== "true") await ev(s, `(${MSW}).click(), true`);
    await move(s, 1300);
    await sleep(1800);
  }
  await clickIn(s, ADD);
  await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your mouse movement is trained'`, 8000);
  ok("E. a trained profile offers samples of normal use", /add 4 samples of your normal use/.test(await wizText()), (await wizText()).slice(0, 160));
  await clickIn(s, "#madd");
  const openE = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Adding samples from your use'`, 8000);
  ok("…\"Add samples\" asks for the passkey, opens the top-up at the server, and shows no pad", openE && state.verifies === 1 && state.topUps[0] === "step-1" && state.topUpOpen && !((await wiz(s)) || {}).pad,
    `${JSON.stringify(await wiz(s))}; opened with ${JSON.stringify(state.topUps)}`);
  await shot(s, "en-topup-from-use");
  await clickIn(s, "#mgot");
  await sleep(400);
  const cardE = await card();
  ok("…the card counts the extra samples", !!cardE && cardE.title === "Adding samples from your use" && /sample 1 of 4/.test(cardE.text), JSON.stringify(cardE));
  const scoredE = state.scored;
  const allE = await moveUntil(() => state.topUpAdded >= 4, 800, 30);
  await sleep(1800);
  const cardE4 = await card();
  ok("…they come from the checks, which the profile goes on judging", allE && state.scored > scoredE && /low · locks at 33/.test(await mouseRow()) && state.enrolls.length === 0,
    `${state.scored - scoredE} scored checks, ${state.enrolls.length} pad samples; row: ${await mouseRow()}`);
  ok("…with four the card asks for the passkey again, and the model is as it was", !!cardE4 && cardE4.title === "Your samples are ready" && /since you pressed “Add samples”/.test(cardE4.text) && state.confirms.length === 0 && state.committed === 0,
    JSON.stringify(cardE4));
  await clickIn(s, ADD);
  await waitFor(s, `!!(${WIZ})`, 5000);
  ok("…\"+ train\" meanwhile shows the same, no pad", ((await wiz(s)) || {}).title === "Your samples are ready" && !((await wiz(s)) || {}).pad && (await shownIn("#mconf")), JSON.stringify(await wiz(s)));
  await clickIn(s, "#mdone");
  await clickIn(s, "#cgmuse .go");
  const updating = await waitFor(s, `(${CARD}) && (${CARD}).title === 'Updating your mouse model…'`, 6000);
  const doneE = await waitFor(s, `!(${CARD})`, 20000);
  ok("…the second passkey adds them and the model is rebuilt", updating && doneE && state.verifies === 2 && state.confirms[0] === "step-2" && state.committed === 4 && !state.topUpOpen,
    `confirmed with ${JSON.stringify(state.confirms)}, ${state.committed} added`);

  // ---- F. the reset from the "+ train" window
  await load({ pad: 4, useAdded: 1, distinct: 55 });
  await clickIn(s, ADD);
  await waitFor(s, `(${WIZ}) && (${WIZ}).reset`, 5000);
  await clickIn(s, "#mreset");
  await waitFor(s, `!!(${SH}).querySelector('#cfmYes')`, 4000);
  await clickIn(s, "#cfmYes");
  const padF = await waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 8000);
  ok("F. the reset (with the passkey) brings the pad back, and the card goes", padF && state.resets === 1 && (await head()) === "Sample 1 of 4" && (await card()) === null && /not enrolled/.test(await mouseRow()),
    `${state.resets} reset, ${await head()}, row: ${await mouseRow()}`);
  await ev(s, `(() => { const ov = ${OPEN}; const x = ov && ov.querySelector('.wizx'); if (x) x.click(); return !!x; })()`);

  // ---- G. Arabic
  look = { lang: "ar", theme: "dark" };
  const latin = (t) => ((t || "").replace(/continuum/gi, "").match(/[A-Za-z]{2,}[A-Za-z ]*/) || [""])[0];
  await load({ pad: 4, useAdded: 1, distinct: 55 });
  if ((await ev(s, `(${MSW}).getAttribute('aria-checked')`)) !== "true") { await ev(s, `(${MSW}).click(), true`); await sleep(500); }
  const cardG = await card(), rowG = await mouseRow();
  ok("G. Arabic: the card and the row show no English, right to left", !!cardG && cardG.dir === "rtl" && !latin(cardG.title + " " + cardG.text + " " + cardG.gh) && !latin(rowG) && /2/.test(cardG.text),
    `${JSON.stringify(cardG)}; row: ${rowG}; English: "${latin((cardG ? cardG.title + cardG.text + cardG.gh : "") + rowG)}"`);
  await cardShot("ar-card-learning");
  await clickIn(s, ADD);
  await waitFor(s, `!!(${WIZ})`, 5000);
  ok("…the \"+ train\" window too", !latin(await wizText()), `"${latin(await wizText())}"`);
  await shot(s, "ar-learning-window");
  await clickIn(s, "#mdone");
  await load({ pad: 4, useAdded: 4, distinct: 220 });
  const cardG4 = await card();
  ok("…and the request for the passkey", !!cardG4 && !latin(cardG4.title + " " + cardG4.text + " " + cardG4.go + " " + cardG4.gh), JSON.stringify(cardG4));
  await cardShot("ar-card-ready");
  await load();
  await openPad();
  await work(s, 4, 90);
  await waitFor(s, `(${WIZ}) && !(${WIZ}).pad`, 8000);
  ok("…and the window after the pad", !latin(await wizText()) && state.enrolls.length === 4, `"${latin(await wizText())}"`);
  await shot(s, "ar-pad-done");
  look = { lang: "en", theme: "light" };

  // ---- H. for the extension's enrolment page
  await load({ pad: 4, useAdded: 4, distinct: 220 });
  const apiH = await ev(s, "JSON.stringify(window.Continuum.mouseEnrolment())");
  ok("H. Continuum.mouseEnrolment() says the samples wait for the passkey", JSON.parse(apiH || "{}").phase === "confirm" && JSON.parse(apiH || "{}").added === 4, apiH);
  await ev(s, "window.Continuum.confirmMouseSamples(() => { window.__enrolledCb = true; }); true");
  const winH = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your samples are ready'`, 5000);
  await clickIn(s, "#mconf");
  const cbH = await waitFor(s, "window.__enrolledCb === true", 20000);
  const goneH = await waitFor(s, `!(${WIZ})`, 3000);   // the window closes at its next repaint (every 0.6 s)
  ok("…confirmMouseSamples() opens the window, and its callback fires once the model is built", winH && cbH && state.enrolled && goneH, `window ${winH}, callback ${cbH}, closed ${goneH}`);
  await load();
  ok("…and with the pad still to do it says so", JSON.parse((await ev(s, "JSON.stringify(window.Continuum.mouseEnrolment())")) || "{}").phase === "pad");

  // ---- I. the organisation turns the mouse off in its console (owner, 2026-11-29: the panel went on looking as if the
  //      mouse were watched)
  const ROW_M = `(() => { const r = ${SH}; if (!r) return null; const rows = r.querySelectorAll('.row'); const m = rows[rows.length - 1]; if (!m) return null;
    const shown = (e) => !!e && getComputedStyle(e).display !== 'none';
    return { text: m.querySelector('.st').textContent, cls: m.className, sw: shown(m.querySelector('.tgl')), add: shown(m.querySelector('.add')) }; })()`;
  const rowM = () => ev(s, ROW_M);
  const isOff = (r) => !!r && /off for this site|متوقف لهذا الموقع/.test(r.text) && / mut/.test(r.cls) && !r.sw && !r.add;
  const panelShot = async (name) => {
    const r = await ev(s, `(() => { const p = (${SH}).querySelector('.panel'); if (!p) return null; const b = p.getBoundingClientRect(); return { x: b.left - 6, y: b.top - 6, width: b.width + 12, height: b.height + 12 }; })()`);
    const p = await send("Page.captureScreenshot", r ? { format: "png", clip: { ...r, scale: 2 } } : { format: "png" }, s);
    if (p && p.data) fs.writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from(p.data, "base64"));
  };
  // while a page is open: its next check is refused (mouse_disabled), and from then the panel says the mouse is off
  await load({ pad: 8, enrolled: true });
  for (let i = 0; i < 4 && state.scored === 0; i++) {
    if ((await ev(s, `(${MSW}).getAttribute('aria-checked')`)) !== "true") await ev(s, `(${MSW}).click(), true`);
    await move(s, 1300);
    await sleep(1800);
  }
  const beforeI = await rowM();
  await panelShot("en-panel-org-mouse-on");
  state.orgMouse = "off";   // the console's switch
  const refusedI = await moveUntilChecked(s, state.checks);
  await sleep(600);
  const afterI = await rowM();
  await panelShot("en-panel-org-mouse-off-live");
  const c1 = state.checks;
  await move(s, 1600); await sleep(1800);
  ok("I. the organisation turns the mouse off while the page is open: at its next check the panel says the mouse is off, with no switch and no \"+\"",
    state.scored > 0 && !!beforeI && beforeI.sw && beforeI.add && !/off/.test(beforeI.text) && refusedI > 0 && isOff(afterI),
    `before ${JSON.stringify(beforeI)}; after ${JSON.stringify(afterI)}`);
  ok("…and sends no more checks", state.checks === c1, `${state.checks - c1} sent after`);
  ok("…without changing the user's own choice on the switch", (await ev(s, "localStorage.getItem('continuumGuardMouse')")) === "1");
  // a page opened with it off: so from the start, and nothing is sent
  await load({ pad: 8, enrolled: true, orgMouse: "off" });
  const loadI = await rowM();
  await move(s, 1600); await sleep(1800);
  ok("…a page opened with it off says so from the start and sends nothing", isOff(loadI) && state.checks === 0, `${JSON.stringify(loadI)}; ${state.checks} checks`);
  await panelShot("en-panel-org-mouse-off-load");
  // the pad open at that moment: its sample is refused, the pad closes and the panel says so
  await load();
  const padI = await openPad();
  state.orgMouse = "off";
  await work(s, 1, 40);
  await sleep(600);
  ok("…a pad open at that moment closes at its next sample, and the panel says the mouse is off", padI && state.enrolls.length >= 1 && !(await wiz(s)) && isOff(await rowM()),
    `${state.enrolls.length} sent; window ${JSON.stringify(await wiz(s))}; row ${JSON.stringify(await rowM())}`);
  // in Arabic
  look = { lang: "ar", theme: "light" };
  await load({ pad: 8, enrolled: true, orgMouse: "off" });
  const arI = await rowM();
  ok("…in Arabic too", isOff(arI) && !latin(arI.text), JSON.stringify(arI));
  await panelShot("ar-panel-org-mouse-off");
  look = { lang: "en", theme: "light" };

  // ---- J. a console change reaches an open page at once, with no reload (owner, 2026-11-29)
  // the mouse turned on again: the page follows when it comes back into view (a focus, here)
  await ev(s, "localStorage.setItem('continuumGuardMouse', '1'), true");
  await load({ pad: 8, enrolled: true, orgMouse: "off" });
  const offJ = await rowM();
  state.orgMouse = undefined;
  await ev(s, "window.dispatchEvent(new Event('focus')), true");
  await waitFor(s, `(() => { const r = ${ROW_M}; return !!r && !/off for this site/.test(r.text) && r.sw; })()`, 5000);
  const onJ = await rowM();
  const cJ = state.checks;
  const sentJ = await moveUntilChecked(s, cJ);
  ok("J. the organisation turns the mouse on again: an open page follows at once, without a reload, and checks again",
    isOff(offJ) && !!onJ && !isOff(onJ) && onJ.sw && onJ.add && sentJ > 0, `before ${JSON.stringify(offJ)}; after ${JSON.stringify(onJ)}; ${sentJ} checks`);
  await panelShot("en-panel-org-mouse-on-again");
  // a change made while the mouse is watched reaches the page at its next check: here the panel's language
  look = { lang: "ar", theme: "light" };
  const cJ2 = state.checks;
  await moveUntilChecked(s, cJ2);
  const arJ = await waitFor(s, `(() => { const r = ${ROW_M}; return !!r && /الفأرة/.test(r.text); })()`, 5000);
  ok("…a change made while the mouse is watched reaches the page at its next check (the language here)", arJ && !latin((await rowM()).text), JSON.stringify(await rowM()));
  // on a page left alone (no check, no focus), within ten seconds: the colours here
  look = { lang: "ar", theme: "dark" };
  const darkJ = await waitFor(s, `(${SH}).querySelector('.cg').getAttribute('data-theme') === 'dark'`, 13000);
  ok("…and on a page left alone, within ten seconds (the colours here)", darkJ, String(await ev(s, `(${SH}).querySelector('.cg').getAttribute('data-theme')`)));
  await panelShot("ar-dark-panel-followed-the-console");
  // the mouse turned off again while watched, then the page reloaded: still off; no stale state
  look = { lang: "en", theme: "light" };
  state.orgMouse = "off";
  await ev(s, "window.dispatchEvent(new Event('focus')), true");
  const offJ2 = await waitFor(s, `(() => { const r = ${ROW_M}; return !!r && /off for this site/.test(r.text) && !r.sw; })()`, 5000);
  const cJ3 = state.checks;
  await move(s, 1600); await sleep(1800);
  ok("…turned off again in the console: the page shows it at once (no check needed) and sends nothing", offJ2 && state.checks === cJ3, `${state.checks - cJ3} checks; ${JSON.stringify(await rowM())}`);

  ok("no script error on the page in the whole run", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  ok("run completed", false, e.message);
} finally {
  ws.close(); chrome.kill(); await sleep(400); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a lock on Windows */ }
}
console.log("screenshots: " + SHOTS);
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
