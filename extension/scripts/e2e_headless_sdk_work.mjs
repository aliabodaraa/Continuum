// End-to-end check of the mouse enrolment's work session (2026-11-29), in real headless Chrome.
//
// The second half of a first mouse enrolment is no longer the user's ordinary use, collected from his checks: right after
// the pad, in the same sitting, four realistic tasks (a shop, a mail inbox, a news article, account settings) give one
// sample each (sdk/guard.js mouseWorkFlow), then the passkey confirms them and the model is built. The SDK on a page
// served at the gateway's own origin, with its working copy (sdk/guard.js, sdk/js/*) in place of the deployed one, and
// every /v1/sdk/ call answered by this script as the server answers with MOUSE_ENROL_FROM=work (the interface of
// 2026-11-29: phases pad, work, confirm, training, enrolled; a work sample is sent with source "work"). A robot does the
// pad's tasks (lib/pad-robot.mjs) and then each task's goals through the session's test hooks (data-wk-*), moving as a
// person does in its timing; whether its movement is natural is not what this measures (that is measured on people).
//   A. the onboarding (eager), English, light: the pad's four samples, then the work session: its cover, the four tasks in
//      their order, a sample each with source "work" and 55 windows taken evenly across the task; then the passkey (not
//      given: nothing confirmed; given: its step-up token goes with the confirmation), the build, the last screen, and
//      the mouse watched
//   B. Arabic, dark: the session opened in phase "work" (the pad done), right to left, no English but the brand, the
//      four tasks done, the passkey, the model
//   C. a refused sample (too uniform): the same task starts again, drawn anew, and says why
//   D. "Skip this goal" after 45 s on one goal: the goal is struck out and another takes its place
//   E. a reload in phase "work": the session resumes at the next task
//   F. the panel in phase "work": the mouse row says the enrolment continues and a click on it opens the session; a check
//      answered "work" (the enrolment begun again elsewhere) stops the checks and says the same
//   G. "Later" at the passkey: the card asks for it, with the work session's words; the samples having waited too long,
//      the session opens again and says why
//   H. a lock while a sample is sent: the session gives way to the passkey prompt and comes back after it
//   I. the pad's last sample sent from another window: the pad's next sample opens the session (pad_full)
//   J. a reset elsewhere while a task is on screen: its sample is refused (work_not_open) and the pad is back
//   K. Continuum.mouseEnrolment() for the extension's enrolment page
//   L. the samples in and the model being built (phase "training", whatever the counts): never the pad or a task, the
//      build; also when a task's sample is answered work_full in that phase, and (in I) a pad sample pad_full in it
//   M. a small window: the session fills it and scrolls inside, the page does not overflow; its task can be done
// The review of 2026-11-29 (its probe's scenarios P1-P4 kept here as regression checks):
//   N. the article: "nine thousand", the number alone, answers how many cars cross the bridge
//   T. the article: the opening's sentence up to its date ("The bridge finally opened in October 1961") is its answer too
//   O. (P1) the session closed with "Continue later" while its model is being built: once built, the row leaves
//      "building", the mouse is switched on and its checks are scored
//   P. (P2) a lock while the work session's samples wait for the passkey, then the passkey: the row says the session is
//      to do again (a link), and no check overwrites it
//   Q. (P3) locked at load in phase "work", a page that asks for the session from onReady (connect.html): nothing over
//      the passkey prompt; after it the onboarding's session, one only, whose end calls the page back once and starts the
//      guard; with typing still to enrol, the typing wizard is not replaced
//   R. (P4) the mouse off for the site: Continuum.mouseEnrolment() says "off" and confirmMouseSamples opens nothing;
//      turned off while the onboarding's session is on screen, the onboarding goes on without a model (turned on
//      again, the work session is still to do)
//   S. phase "work" at load: mouseEnrolment() counts the samples on file (from the status); the next page of the tab
//      draws the row as a link before its own settings arrive
//   U. (2026-11-30) "+" on a trained profile: the passkey, the work session's four tasks as a top-up (each sample exactly
//      { windows: 55, source: "work" }, counted in the server's topUp), the passkey again, the rebuild while the present
//      model stays in use, done; a refused sample redone; closed midway and opened again within the hour after a reload,
//      it goes on with no passkey; the page's checks pause during the tasks and are scored meanwhile, with nothing of the
//      top-up shown; samples that waited too long start the tasks again; the top-up's hour over, the trained window says
//      so; Arabic. No dialog, card or row of the top-up from ordinary use (27-30 Nov) anywhere.
// A server whose second half is ordinary use (secondHalf "use", or none) keeps that flow: e2e_headless_sdk_mouse_use.mjs.
//
//   node extension/scripts/e2e_headless_sdk_work.mjs [screenshot dir]     (GUARD_FILE=<path> tests another copy of guard.js;
//   WORK_ONLY=A,C runs only those parts)
import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
import { padRobot } from "./lib/pad-robot.mjs";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.argv[2] || path.join(os.tmpdir(), "continuum-mouse-work");
fs.mkdirSync(SHOTS, { recursive: true });
const GW = process.env.CONTINUUM_GATEWAY || "http://localhost:8080", PORT = 9431;
const CHROME = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
const GUARD = fs.readFileSync(process.env.GUARD_FILE || path.join(ROOT, "sdk", "guard.js"), "utf8");
const SDK_FILES = { "/js/mouse-features.js": "sdk/js/mouse-features.js", "/js/keystroke-tracker.js": "sdk/js/keystroke-tracker.js", "/js/guard-ar.js": "sdk/js/guard-ar.js",
  "/vendor/simplewebauthn/index.umd.min.js": "sdk/vendor/simplewebauthn/index.umd.min.js" };
const TASKS = ["shop", "mail", "article", "settings"];
const UNIFORM = "Move between the targets at your natural speed — this movement is too uniform to learn from.";
const ONLY = String(process.env.WORK_ONLY || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean), want = (k) => !ONLY.length || ONLY.includes(k);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + n + (d ? " — " + d : "")); if (!c) bad++; };

// ---- what the "server" says (ca-service with MOUSE_ENROL_FROM=work, through the gateway), set by each step
let state, look = { lang: "en", theme: "light" };
// ks: typing "on" or "off" for the site, ksTrained: whether its model exists; mouseOff: the organisation turned the mouse off
// (every mouse route refuses, as ca-service's channelOn); slowConfig: the settings come this many ms late
const fresh = (over) => ({ pad: 0, work: 0, enrolled: false, training: false, trainingPollsLeft: 2, enrolls: [], workSamples: [], workWins: [], workEnds: [], checks: 0, scored: 0,
  verifies: 0, confirms: [], committed: 0, resets: 0, locked: false, refuse: [], lockAtWork: false, expire: false, onboardingMode: "eager",
  ks: "off", ksTrained: true, mouseOff: false, slowConfig: 0,
  // a trained profile's top-up (the interface of 2026-11-30): open for an hour after the passkey (topUpUntil), its work
  // samples counted in topUpAdded; topUps: the step-up tokens it was opened with; topUpBodies: the keys of each work
  // sample's body; topUpExpire: its samples waited too long (removed at the confirmation, the top-up still open)
  topUpOpen: false, topUpUntil: 0, topUpAdded: 0, topUps: [], topUpBodies: [], topUpExpire: false, ...over });
const topUpOf = () => ({ open: true, until: state.topUpUntil, added: state.topUpAdded, needed: 4, ready: state.topUpAdded >= 4, mode: "work", sampleWindows: 55 });
const phase = () => (state.enrolled ? "enrolled" : state.training ? "training" : state.pad < 4 ? "pad" : state.work < 4 ? "work" : "confirm");
const settingsVersion = () => [look.lang, look.theme, state.mouseOff ? "m-off" : "m-on"].join("|");
// the session's fingerprint of a window (sdk/guard.js wkHash: FNV-1a of its JSON)
const fnv = (w) => { const s = JSON.stringify(w); let x = 2166136261; for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; } return x.toString(16); };
const mouseRefused = () => ({ __status: 409, ok: false, checked: false, error: "mouse_disabled", note: "mouse protection is turned off for this organisation" });
function api(p, method, body) {
  if (p === "/v1/sdk/onboarding") return { passkey: true, keystroke: state.ksTrained, keystrokeTraining: false, mouse: state.enrolled, mousePhase: phase(), mouseUse: { added: phase() === "confirm" ? 4 : 0, needed: 4 } };
  if (p === "/v1/sdk/lock/status") return { locked: state.locked };
  if (p === "/v1/sdk/keystroke/config") return { windowSize: 50, windowStride: 10, recentWindowCount: 20, sampleWindowCount: 20, sampleFloorWindows: 3,
    checkMinTextChars: 80, adaptiveEnabled: false, panel: "show", keystroke: state.ks, mouse: state.mouseOff ? "off" : "on", onboardingMode: state.onboardingMode,
    excludeFieldTypes: ["hidden"], panelLanguage: look.lang, panelTheme: look.theme, managed: ["panelLanguage", "panelTheme", "onboarding", "mouse"] };
  if (p === "/v1/sdk/keystroke/status") return { trained: state.ksTrained, sampleCount: state.ksTrained ? 5 : 0, adaptiveEnabled: false };
  if (p === "/v1/sdk/keystroke/check") return { ok: true, checked: false };
  // (the status is not refused: ca-service's status route has no channelOn)
  if (state.mouseOff && /^\/v1\/sdk\/mouse\/(enroll|check|topup|topup\/confirm)$/.test(p)) { if (p === "/v1/sdk/mouse/enroll") state.enrolls.push({ n: (body.windows || []).length, source: body.source || null }); return mouseRefused(); }
  if (p === "/v1/sdk/mouse/status") {
    if (state.training && state.trainingPollsLeft-- <= 0) { state.training = false; state.enrolled = true; }
    const ph = phase(), onFile = state.enrolled || state.training ? 8 : state.pad;
    const tu = state.enrolled && state.topUpOpen && state.topUpUntil > Date.now();
    return { enrolled: state.enrolled, training: state.training, phase: ph, padSamples: 4, useNeeded: 4, useAdded: ph === "confirm" ? 4 : 0, usePendingWindows: 0,
      useMinutesPerSample: 3, samplesOnFile: onFile, samplesRequired: 8, sampleWindows: 55, totalWindows: onFile * 55, needWindows: 440, voteN: 60, voteK: 33,
      topUpSamples: 4, topUpAdded: tu ? state.topUpAdded : 0, topUpOpen: tu, topUpUntil: tu ? new Date(state.topUpUntil).toISOString() : null, topUp: tu ? topUpOf() : null, topUpMode: "work",
      secondHalf: "work", workAdded: state.enrolled || state.training ? 0 : state.work, workNeeded: 4 };
  }
  // "Add samples" on a trained profile: the passkey's step-up token opens the top-up for an hour; what waited is dropped
  if (p === "/v1/sdk/mouse/topup") {
    state.topUps.push(body.stepUpToken || null);
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    if (!state.enrolled) return { __status: 409, ok: false, error: "not_enrolled" };
    state.topUpOpen = true; state.topUpUntil = Date.now() + 3600000; state.topUpAdded = 0;
    return { ok: true, topUpToken: "grant-" + state.verifies, expiresInMs: 3600000, maxSamples: 8, open: true, topUp: topUpOf() };
  }
  // the passkey (the page's WebAuthn library is a stand-in here); a verified passkey lifts a lock
  if (p === "/v1/sdk/passkey/auth/options") return { challengeId: "c1", challenge: "x" };
  if (p === "/v1/sdk/passkey/auth/complete") { state.verifies++; state.locked = false; return { verified: true, stepUpToken: "step-" + state.verifies }; }
  if (p === "/v1/sdk/mouse/enroll") {
    const windows = Array.isArray(body.windows) ? body.windows : [], work = body.source === "work";
    state.enrolls.push({ n: windows.length, source: body.source === undefined ? null : body.source, at: Date.now() });
    if (state.locked) return { __status: 423, ok: false, locked: true, error: "account_locked", requiresPasskeyChallenge: true };
    // a trained profile's top-up, while it is open: a work sample of exactly 55 windows waits in it, four at most
    if (state.enrolled && work && state.topUpOpen && state.topUpUntil > Date.now()) {
      state.topUpBodies.push(Object.keys(body).filter((k) => !k.startsWith("__")).sort().join(","));
      if (state.topUpAdded >= 4) return { __status: 409, ok: false, error: "topup_full", topUp: topUpOf(), note: "This top-up has its samples." };
      // the server locks the account (the other channel, say): the top-up stays open, what waited is dropped
      if (state.lockAtWork) { state.lockAtWork = false; state.locked = true; state.topUpAdded = 0; return { __status: 423, ok: false, locked: true, error: "account_locked", requiresPasskeyChallenge: true }; }
      if (windows.length !== 55) return { __status: 422, ok: false, error: `A work sample is 55 windows; this one has ${windows.length}.` };
      if (state.refuse.length) return { __status: 422, ok: false, error: state.refuse.shift() };
      state.topUpAdded++; state.workSamples.push(windows); state.workWins.push(body.__win || 0); state.workEnds.push(body.__ends || "");
      // as ca-service's: no `work` and no `phase` here, unlike a first enrolment's task
      return { ok: true, trained: true, topUp: topUpOf(), message: `Saved extra task ${state.topUpAdded} of 4.`, samplesOnFile: 8, samplesRequired: 8, sampleWindows: 55, sessionWindows: 55 };
    }
    if (state.enrolled) return { __status: 409, ok: false, error: "already_enrolled" };
    if (work) {
      const ph = phase();
      if (ph === "pad") return { __status: 409, ok: false, error: "work_not_open", phase: "pad", padSamples: 4, samplesOnFile: state.pad };
      // all four wait (confirm), or they are in and the model is being built (training): the phase says which
      if (ph !== "work") return { __status: 409, ok: false, error: "work_full", phase: ph, work: { added: 4, needed: 4 } };
      // the server locks the account (the other channel, say): what waits is dropped
      if (state.lockAtWork) { state.lockAtWork = false; state.locked = true; state.work = 0; return { __status: 423, ok: false, locked: true, error: "account_locked", requiresPasskeyChallenge: true }; }
      // a work sample is exactly a sample's windows (the model uses the newest 440, so more would push pad windows out)
      if (windows.length !== 55) return { __status: 422, ok: false, error: `A work sample is 55 windows; this one has ${windows.length}.` };
      if (state.refuse.length) return { __status: 422, ok: false, error: state.refuse.shift() };
      state.work++; state.workSamples.push(windows); state.workWins.push(body.__win || 0); state.workEnds.push(body.__ends || "");
      return { ok: true, trained: false, phase: state.work < 4 ? "work" : "confirm", work: { added: state.work, needed: 4 }, secondHalf: "work", padSamples: 4,
        samplesRequired: 8, sampleWindows: 55, message: `Saved work sample ${state.work} of 4.` };
    }
    if (state.pad >= 4) return { __status: 409, ok: false, error: "pad_full", phase: phase(), padSamples: 4, work: { added: state.training ? 4 : state.work, needed: 4 },
      use: { added: 0, needed: 4 }, secondHalf: "work", note: "The pad's samples are on file. The work session comes next." };
    state.pad++;
    return { ok: true, trained: false, phase: state.pad >= 4 ? "work" : "pad", samplesOnFile: state.pad, samplesRequired: 8, padSamples: 4, secondHalf: "work",
      work: { added: 0, needed: 4 }, use: { added: 0, needed: 4, pendingWindows: 0, sampleWindows: 55 }, useMinutes: 0, sampleWindows: 55, totalWindows: state.pad * 55,
      message: state.pad >= 4 ? "Saved sample 4 of 4. A short work session comes next." : `Saved sample ${state.pad} of 4.` };
  }
  if (p === "/v1/sdk/mouse/check") {
    state.checks++;
    if (state.locked) return { __status: 423, ok: false, checked: true, locked: true, warmup: false, isSuspicious: true, requiresPasskeyChallenge: true };
    if (!state.enrolled) {
      const ph = phase();
      if (ph === "confirm") return { ok: true, checked: false, enrolled: false, learning: true, phase: "confirm", use: { added: 4, needed: 4, pendingWindows: 0, sampleWindows: 55 } };
      return { __status: 422, ok: false, error: "No mouse model — enroll first.", enrolled: false, phase: ph };
    }
    state.scored++;
    // a top-up open: its answers carry it (as ca-service's), which the page must not take for anything to show
    if (state.topUpOpen && state.topUpUntil > Date.now()) state.scoredInTopUp = (state.scoredInTopUp || 0) + 1;
    return { ok: true, checked: true, warmup: false, isSuspicious: false, suspiciousStreak: 0, strikesToLock: 1, requiresPasskeyChallenge: false,
      windowCount: 60, lowWindows: 3, bufferMax: 60, lockAt: 33, meanScore: 0.8, ...(state.topUpOpen && state.topUpUntil > Date.now() ? { topUp: topUpOf() } : {}) };
  }
  // the end: only with the step-up token of a passkey verified after the samples
  if (p === "/v1/sdk/mouse/topup/confirm") {
    state.confirms.push(body.stepUpToken || null);
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    if (state.enrolled) {
      // a trained profile's top-up: its four, added to the profile, and the model rebuilt (it stays enrolled meanwhile)
      if (state.topUpExpire) { state.topUpExpire = false; state.topUpAdded = 0; }   // they waited longer than an hour and were removed
      const open = state.topUpOpen && state.topUpUntil > Date.now();
      if (!open || state.topUpAdded < 4) return { __status: 409, ok: false, error: "topup_incomplete", topUp: { added: open ? state.topUpAdded : 0, needed: 4 }, note: "A top-up is 4 tasks." };
      state.committed += 4; state.topUpAdded = 0; state.topUpOpen = false; state.training = true; state.trainingPollsLeft = 2;
      return { __status: 202, ok: true, trained: true, training: true, samples: 4 };
    }
    if (state.expire) { state.expire = false; state.work = 0; }   // they waited longer than an hour and were removed
    if (phase() !== "confirm") return { __status: 409, ok: false, error: "topup_incomplete", phase: phase() === "pad" ? "pad" : "work", work: { added: state.work, needed: 4 } };
    state.committed += state.work; state.work = 0; state.training = true; state.trainingPollsLeft = 2;
    return { ok: true, trained: false, training: true, samplesOnFile: 8, samplesRequired: 8, message: "Building your mouse model from your samples: usually under a minute." };
  }
  if (p === "/v1/sdk/mouse/reset") {
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    state.resets++; state.pad = 0; state.work = 0; state.enrolled = false; state.training = false;
    return { ok: true };
  }
  return {};
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-mouse-work-"));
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
  return ov ? { title: t ? t.textContent : '', pad: !!ov.querySelector('#cpad'), work: !!ov.querySelector('#cwork') } : null; })()`;
const wiz = (s) => ev(s, WIZ);
const ROWS = `(() => { const r = ${SH}; return r ? [...r.querySelectorAll('.st')].map((x) => x.textContent) : []; })()`;
const clickIn = (s, sel) => ev(s, `(() => { const b = (${SH}).querySelector(${JSON.stringify(sel)}); if (b) b.click(); return !!b; })()`);
const robot = padRobot({ send, ev, waitFor, sleep, SH }), { TASK, doTask, glide, press, release, click, drag, rnd } = robot;
// The work session as the robot reads it: its screen (data-wk: cover, task, confirm, building), the task on screen and
// how many times it was drawn (seq), the goal being worked on, the goals, the windows so far and at the last sample.
const WORK = `(() => { const r = ${SH}; const c = r && r.querySelector('#cwork'); if (!c) return null; const g = c.querySelector('.wk-goal'), sk = c.querySelector('.wk-skip'), m = c.querySelector('.wk-msg');
  const cc = c.querySelector('.wk-cc'), card = c.closest('.card').getBoundingClientRect();
  return { mode: c.getAttribute('data-wk'), task: c.getAttribute('data-wk-task'), seq: c.getAttribute('data-wk-seq'), n: Number(c.getAttribute('data-wk-n')), cur: g.getAttribute('data-wk-cur') || '',
    goals: [...c.querySelectorAll('.wk-glist li')].map((li) => ({ id: li.getAttribute('data-wk-id'), cls: li.className, text: li.textContent })), w: Number(c.getAttribute('data-wk-w') || 0),
    win: Number(c.getAttribute('data-wk-win') || 0), msg: m && m.classList.contains('on') ? m.textContent : '', skip: getComputedStyle(sk).display !== 'none', pips: c.querySelectorAll('.wk-pips i.on').length,
    dir: getComputedStyle(c).direction, gnow: c.querySelector('.wk-gnow').textContent, gtask: c.querySelector('.wk-gtask').textContent, cover: cc ? cc.textContent : '',
    later: !!c.querySelector('[data-wk-later]'), err: (() => { const e = c.querySelector('.wk-cc .e'); return e && getComputedStyle(e).display !== 'none' ? e.textContent : ''; })(),
    size: { w: Math.round(card.width), h: Math.round(card.height), vw: innerWidth, vh: innerHeight }, names: [...c.querySelectorAll('.wk-pc h4')].map((x) => x.textContent).join('|') }; })()`;
const work = (s) => ev(s, WORK);
// a target of the session, scrolled into view as a person would scroll to it: its middle and size
const AT = (sel) => `(() => { const c = (${SH}).querySelector('#cwork'); const e = c && c.querySelector(${JSON.stringify(sel)}); if (!e) return null;
  e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); if (!r.width && !r.height) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: Math.max(8, Math.min(r.width, r.height)), on: e.getAttribute('aria-checked'), disabled: !!e.disabled }; })()`;
// a few things of the app to look over, as a person reads before choosing (no button held)
const LOOK = `(() => { const c = (${SH}).querySelector('#cwork'); const app = c && c.querySelector('.wk-app'); if (!app) return [];
  const all = [...app.querySelectorAll('.wk-pc, .wk-mrow, .wk-w, .wk-side a, .wk-stab, .wk-srow, .wk-fold, .wk-fh')].map((e) => e.getBoundingClientRect())
    .filter((r) => r.width > 4 && r.height > 4 && r.top > 0 && r.bottom < innerHeight - 4 && r.left > 0 && r.right < innerWidth - 4);
  const out = []; for (let i = 0; i < 4 && all.length; i++) { const r = all[Math.floor(Math.random() * all.length)]; out.push({ x: r.left + r.width * (0.25 + 0.5 * Math.random()), y: r.top + r.height / 2, w: Math.min(r.width, r.height) }); }
  return out; })()`;
// What the session shows, to look for English in Arabic: its text, and the words of its fields and buttons
const TEXT = `(() => { const c = (${SH}).querySelector('#cwork'); if (!c) return ''; let t = c.textContent;
  for (const e of c.querySelectorAll('[placeholder],[aria-label],[title]')) t += ' ' + (e.getAttribute('placeholder') || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '');
  return t; })()`;
// English left: two Latin letters in a row, apart from the brand and an e-mail address (an address is not a language)
const latin = (t) => ((t || "").replace(/continuum/gi, "").replace(/\S+@\S+\.\w+/g, "").match(/[A-Za-z]{2,}[A-Za-z ]*/) || [""])[0];
async function shot(s, name) { const p = await send("Page.captureScreenshot", { format: "png" }, s); if (p && p.data) fs.writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from(p.data, "base64")); }

const token = "x." + Buffer.from(JSON.stringify({ sub: "mouse-work-user" })).toString("base64url") + ".y";
const html = `<!doctype html><meta charset="utf-8"><title>mouse work test</title><body style="height:2000px"><p>An organisation's page.</p>
  <script src="/guard.js" data-site-key="SK_MOUSE_WORK" data-session="${token}" data-mouse="optional"></script>`;

try {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId: s } = await send("Target.attachToTarget", { targetId, flatten: true });
  handlers.push(async (m) => {
    if (m.method !== "Fetch.requestPaused" || m.sessionId !== s) return;
    const { requestId, request } = m.params, url = new URL(request.url);
    const reply = (code, type, text) => send("Fetch.fulfillRequest", { requestId, responseCode: code, responseHeaders: [{ name: "Content-Type", value: type }], body: Buffer.from(text).toString("base64") }, s);
    if (url.pathname === "/__mouse_work.html") return reply(200, "text/html; charset=utf-8", html);
    if (url.pathname === "/guard.js") return reply(200, "application/javascript; charset=utf-8", GUARD);
    // the passkey prompt itself cannot run in headless Chrome: the library that shows it answers, or refuses as a cancel does
    if (url.pathname === "/vendor/simplewebauthn/index.umd.min.js") return reply(200, "application/javascript; charset=utf-8",
      "window.__passkey = 'ok'; window.SimpleWebAuthnBrowser = { startAuthentication: async () => { if (window.__passkey !== 'ok') throw new Error('The operation was cancelled'); return { id: 'cred', response: {} }; }, startRegistration: async () => ({}) };");
    if (SDK_FILES[url.pathname]) return reply(200, "application/javascript; charset=utf-8", fs.readFileSync(path.join(ROOT, SDK_FILES[url.pathname]), "utf8"));
    let body = {}; try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { /* not JSON */ }
    // a work sample: how many windows its task held (the session's data-wk-win, set as it sends), read while it waits
    // and the fingerprints of the task's first and last windows (data-wk-ends)
    if (url.pathname === "/v1/sdk/mouse/enroll" && body.source === "work") {
      const at = await ev(s, `(() => { const c = (${SH}).querySelector('#cwork'); return c ? { win: c.getAttribute('data-wk-win'), ends: c.getAttribute('data-wk-ends') } : null; })()`) || {};
      body.__win = Number(at.win) || 0; body.__ends = at.ends || "";
    }
    // the settings late (to look at a page drawn from the last page's panel before its own settings arrive)
    if (url.pathname === "/v1/sdk/keystroke/config" && state.slowConfig) await sleep(state.slowConfig);
    const out = api(url.pathname, request.method, body) || {}, code = out.__status || 200;
    delete out.__status;
    if (/^\/v1\/sdk\/(keystroke\/(config|check|status)|mouse\/(check|enroll|status))$/.test(url.pathname)) out.settingsVersion = settingsVersion();
    reply(code, "application/json", JSON.stringify(out));
  });
  await send("Fetch.enable", { patterns: [{ urlPattern: GW + "/__mouse_work.html*" }, { urlPattern: GW + "/guard.js*" }, { urlPattern: GW + "/js/*" },
    { urlPattern: GW + "/vendor/*" }, { urlPattern: GW + "/v1/sdk/*" }] }, s);
  await send("Runtime.enable", {}, s); await send("Page.enable", {}, s);
  const errors = [];
  handlers.push((m) => { if (m.sessionId === s && m.method === "Runtime.exceptionThrown") errors.push(((m.params.exceptionDetails || {}).exception || {}).description || (m.params.exceptionDetails || {}).text || "error"); });
  const ADD = 'button[title="Add mouse samples"], button[title="أضف عيّنات فأرة"]';
  const load = async (over) => {
    state = fresh(over);
    await send("Page.navigate", { url: GW + "/__mouse_work.html" }, s);
    await waitFor(s, `!!(${SH}) && !!(${SH}).querySelector(${JSON.stringify(ADD)})`, 20000);
    await sleep(1500);   // config, onboarding and the lock status come before the guard (or the onboarding) starts
  };
  const at = (sel) => ev(s, AT(sel));
  const mouseRow = async () => ((await ev(s, ROWS)) || []).pop() || "";
  const ROW_M = `(() => { const r = ${SH}; const rows = r ? r.querySelectorAll('.row') : []; const m = rows[rows.length - 1]; return m ? { text: m.querySelector('.st').textContent, cls: m.className } : null; })()`;
  const CARD = `(() => { const r = ${SH}; const c = r && r.querySelector('#cgmuse'); if (!c || getComputedStyle(c).display === 'none') return null;
    return { title: c.querySelector('.ltt').textContent, text: c.querySelector('.lm').textContent, go: c.querySelector('.go').textContent }; })()`;
  const card = () => ev(s, CARD);
  const enrolment = async () => JSON.parse((await ev(s, "JSON.stringify(window.Continuum && window.Continuum.mouseEnrolment ? window.Continuum.mouseEnrolment() : null)")) || "null");

  // ---- the robot at work: each goal through the session's hooks, with some looking about first
  const clickAt = async (p) => { if (!p) return false; await glide(s, p.x, p.y, false, p.w); await click(s); await sleep(70); return true; };
  const dblAt = async (p) => { if (!p) return; await glide(s, p.x, p.y, false, p.w); await press(s, 1); await release(s, 1); await sleep(40); await press(s, 2); await release(s, 2); await sleep(80); };
  const dragTo = async (a, b) => { if (!a || !b) return; await drag(s, a, b); await sleep(90); };
  const lookAbout = async (n) => { const ps = (await ev(s, LOOK)) || []; for (const p of ps.slice(0, n)) await glide(s, p.x, p.y, false, p.w); };
  async function doGoal(task, goal) {
    if (task === "shop") {
      if (goal === "checkout") { await clickAt(await at('[data-wk-goal="cart"]')); await sleep(250); await clickAt(await at('[data-wk-goal="checkout"]')); return; }
      const x = await at('.wk-drawer:not([hidden]) [data-close]');   // the cart open over the grid: closed first
      if (x) { await clickAt(x); await sleep(150); }
      if (rnd() < 0.4) {   // now and then sorted first, as a shopper does
        await clickAt(await at('[data-dd="sort"] .wk-dd-b')); await sleep(150);
        await clickAt(await at('[data-dd="sort"] .wk-dd-o[data-v="lowhigh"]')); await sleep(150);
      }
      await clickAt(await at(`[data-wk-goal="${goal}"]`));
    } else if (task === "mail") {
      if (goal === "travel") {
        for (let k = 0; k < 4; k++) { const r = await at('[data-wk-goal="travel"]'); if (!r) break; await dragTo(r, await at('[data-wk-goal="travel-folder"]')); await sleep(200); }
      } else if (goal === "star" || goal === "mum") await clickAt(await at(`[data-wk-goal="${goal}"]`));
      else if (goal === "agenda" || goal === "archive") { await clickAt(await at(`[data-wk-goal="${goal}-row"]`)); await sleep(200); await clickAt(await at(`[data-wk-goal="${goal}"]`)); }
      else if (goal === "invoice") await dragTo(await at('[data-wk-goal="invoice"]'), await at('[data-wk-goal="bills-folder"]'));
    } else if (task === "article") {
      if (goal === "open" || goal === "cars") await dragTo(await at(`[data-wk-goal="${goal}-a"]`), await at(`[data-wk-goal="${goal}-b"]`));
      else if (goal === "eng" || goal === "began") await dblAt(await at(`[data-wk-goal="${goal}"]`));
      else if (goal === "ferry") await clickAt(await at('[data-wk-goal="ferry"]'));
    } else if (task === "settings") {
      const tab = async (k) => { await clickAt(await at(`[data-tab="${k}"]`)); await sleep(150); };
      const sw = async (k, want) => { const b = await at(`[data-sw="${k}"]`); if (b && (b.on === "true") !== want) { await clickAt(b); await sleep(150); } };
      if (goal === "weekly") { await tab("notif"); await sw("weekly", true); await clickAt(await at('[data-dd="time"] .wk-dd-b')); await sleep(150); await clickAt(await at('[data-wk-goal="weekly-time"]')); }
      else if (goal === "dmy") { await tab("lang"); await clickAt(await at('[data-wk-goal="dmy"]')); }
      else if (goal === "priv") { await tab("priv"); await sw("priv", true); await sw("online", false); }
      else if (goal === "green") { await tab("profile"); await clickAt(await at('[data-wk-goal="green"]')); }
      else if (goal === "quiet") {
        await tab("notif");
        const p = await ev(s, `(() => { const c = (${SH}).querySelector('#cwork'); const t = c.querySelector('[data-sld]'), k = c.querySelector('.wk-sldk'); if (!t || !k) return null;
          t.scrollIntoView({ block: 'nearest' }); const r = t.getBoundingClientRect(), kr = k.getBoundingClientRect(), rtl = getComputedStyle(t).direction === 'rtl';
          return { k: { x: kr.left + kr.width / 2, y: kr.top + kr.height / 2, w: 18 }, to: { x: rtl ? r.right - 0.8 * r.width : r.left + 0.8 * r.width, y: r.top + r.height / 2, w: 18 } }; })()`);
        if (p) await dragTo(p.k, p.to);
      }
      if (goal === "save" || ((await work(s)) || {}).cur === goal) { const b = await at('[data-wk-goal="save"]'); if (b && !b.disabled) await clickAt(b); }   // a goal that counts the values saved
    }
  }
  // Works on the task on screen until the session moves on (a sample was saved, or the task was drawn again); returns
  // the task as it began. `stopAt(st)`: stop early when it says so (a check of a test).
  // goalFn: does a goal its own way (else doGoal)
  async function doWork(stopAt, goalFn) {
    const st0 = await work(s);
    if (!st0 || st0.mode !== "task") return null;
    for (let i = 0; i < 60; i++) {
      const st = await work(s);
      if (!st || st.mode !== "task" || st.seq !== st0.seq) break;
      if (stopAt && stopAt(st)) return st0;
      if (!st.cur) { await lookAbout(4); await sleep(250); continue; }   // the goals done: working on until the sample
      await lookAbout(2 + Math.floor(rnd() * 3));
      await (goalFn ? goalFn(st0.task, st.cur) : doGoal(st0.task, st.cur));
      await sleep(250);
    }
    await waitFor(s, `(() => { const w = ${WORK}; return !w || w.mode !== 'task' || w.seq !== ${JSON.stringify(st0.seq)}; })()`, 10000);
    return st0;
  }
  // Does the pad's tasks until the server has `n` pad samples.
  async function padTo(n) { for (let i = 0; i < 120 && state.pad < n; i++) { if (!(await ev(s, TASK))) { await sleep(400); if (!(await ev(s, TASK))) break; } await doTask(s); } await sleep(900); }
  // How a sample was taken from its task: of its consecutive windows, how many follow each other in the stream (the next
  // starts 10 steps after this one). The first 55 windows of a task: nearly all 54 (not quite where the movement paused);
  // taken evenly across the task's n windows: at most adjacent(n), the pairs of the spread that are one window apart.
  const following = (w) => { let a = 0; for (let i = 0; i + 1 < w.length; i++) if (JSON.stringify(w[i + 1].slice(0, 40)) === JSON.stringify(w[i].slice(10))) a++; return a; };
  const adjacent = (n, k = 55) => { if (n <= k) return k - 1; const st = (n - 1) / (k - 1); let a = 0; for (let j = 0; j + 1 < k; j++) if (Math.round((j + 1) * st) - Math.round(j * st) === 1) a++; return a; };
  // Start (or Continue) on the cover, once its first moment is over (a click in it starts nothing: guard.js WORK_COVER_MS)
  const goOn = async () => { await sleep(1300); return clickIn(s, "#cwork [data-wk-go]"); };
  const startSession = async () => { await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 10000); await goOn(); return waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000); };

  // The tasks one after the other, with a screenshot of each once its first goal is done, and what each sample was (the
  // windows its task held when it was sent: state.workWins, read from the page while the request waits).
  async function runTasks(tag) {
    const out = [];
    for (let k = 0; k < 4; k++) {
      const st = await work(s);
      if (!st || st.mode !== "task") break;
      const before = state.workSamples.length, english = latin(await ev(s, TEXT));
      let pictured = false;
      await doWork((now) => { if (!pictured && now.goals.some((g) => /done/.test(g.cls))) { pictured = true; return true; } return false; });   // pause after the first goal
      await shot(s, `${tag}-${k + 1}-${st.task}`);
      const english2 = latin(await ev(s, TEXT));
      await doWork();
      const sample = state.workSamples[before] || null, sent = state.enrolls.filter((e) => e.source === "work"), ends = String(state.workEnds[before] || "").split(",");
      out.push({ task: st.task, n: st.n, goals: st.goals.length, dir: st.dir, size: st.size, english: english || english2, sample: !!sample, windows: sample ? sample.length : 0,
        source: sent.length ? sent[sent.length - 1].source : null, follow: sample ? following(sample) : -1, taskWindows: state.workWins[before] || 0,
        // the sample begins with the task's first window and ends with its last (their fingerprints, as the page made them)
        ends: !!sample && ends.length === 2 && fnv(sample[0]) === ends[0] && fnv(sample[sample.length - 1]) === ends[1] });
    }
    return out;
  }

  if (want("A")) {
  // ---- A. the onboarding, English, light
  await load();
  const padA = await waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 8000);
  const introA = await ev(s, `(() => { const d = (${SH}).querySelector('.mtop .d'); return d ? d.textContent : ''; })()`);
  ok("A. the onboarding opens the pad for its four samples, and says the work session follows it", padA && /Sample 1 of 4/.test(String(await ev(s, `((${SH}).querySelector('#mhead') || {}).textContent`)))
    && /short work session of four everyday tasks/.test(introA), introA.slice(0, 200));
  await padTo(4);
  const coverA = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 10000);
  const wA = await work(s);
  ok("…after the fourth pad sample the work session's cover is next, in the same window, as large as the page", coverA && !((await wiz(s)) || {}).pad && state.pad === 4
    && /A short working session/.test(wA.cover) && /Shop/.test(wA.cover) && /Mail/.test(wA.cover) && /Article/.test(wA.cover) && /Settings/.test(wA.cover) && wA.size.w >= wA.size.vw - 56 && wA.size.h >= wA.size.vh - 40,
    `${state.pad} pad samples; ${JSON.stringify(wA && { size: wA.size, cover: wA.cover.slice(0, 120) })}`);
  ok("…the pad sent four samples, none of them marked as work", state.enrolls.length === 4 && state.enrolls.every((e) => e.source === null && e.n === 55), JSON.stringify(state.enrolls.map((e) => [e.n, e.source])));
  const meA = await enrolment();
  ok("…Continuum.mouseEnrolment() says the work session is next", !!meA && meA.phase === "work" && meA.added === 0 && meA.needed === 4, JSON.stringify(meA));
  await shot(s, "work-en-light-0-cover");
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  const tA = await work(s);
  ok("…Start opens the first task, the shop: two goals and the checkout, nothing on the page highlighted", tA.task === "shop" && tA.n === 0 && tA.goals.length === 3 && tA.goals[2].id === "checkout" && tA.dir === "ltr"
    && /Task 1 of 4/.test(tA.gtask) && !(await ev(s, `!!(${SH}).querySelector('#cwork .wk-app .mark, #cwork .wk-app .sel, #cwork .wk-app .tk-w')`)), JSON.stringify(tA.goals));
  const resA = await runTasks("work-en-light");
  ok("…the four tasks come in their order, each its own app", resA.map((r) => r.task).join(",") === TASKS.join(",") && resA.every((r, k) => r.n === k), resA.map((r) => r.task + "/" + r.n).join(","));
  ok("…each gives one sample with source \"work\", of 55 windows", resA.length === 4 && resA.every((r) => r.sample && r.windows === 55 && r.source === "work") && state.work === 4,
    resA.map((r) => `${r.task}: ${r.windows} (${r.source})`).join("; "));
  // the first 55 windows of a task would end before its last window, and follow each other more often than a spread can
  ok("…taken evenly across the whole task: each sample begins with the task's first window and ends with its last, and is not 55 in a row",
    resA.every((r) => r.taskWindows > 55 && r.ends && r.follow <= adjacent(r.taskWindows)),
    resA.map((r) => `${r.task}: ${r.taskWindows} windows in the task, first and last ${r.ends ? "match" : "DIFFER"}, ${r.follow} of 54 following (a spread: ${adjacent(r.taskWindows)} at most)`).join("; "));
  const confA = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  const cA = await work(s);
  ok("…after the fourth: the passkey's step, with the work session's words, and no way round it in the onboarding", confA && /Your samples are ready/.test(cA.cover) && /only if you did the four tasks yourself/.test(cA.cover)
    && !cA.later && cA.pips === 4 && state.confirms.length === 0, cA && cA.cover.slice(0, 200));
  await shot(s, "work-en-light-5-confirm");
  await ev(s, "window.__passkey = 'cancel'; true");
  await clickIn(s, "#cwork [data-wk-confirm]");
  await sleep(1200);
  const cA2 = await work(s);
  ok("…the passkey not given: the server is not asked, and the step says why", cA2.mode === "confirm" && !!cA2.err && state.confirms.length === 0 && !state.training, JSON.stringify(cA2.err));
  await ev(s, "window.__passkey = 'ok'; true");
  await clickIn(s, "#cwork [data-wk-confirm]");
  const buildA = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'building'`, 6000);
  ok("…given: its step-up token goes with the confirmation, and the model is being built", buildA && state.confirms.length === 1 && state.confirms[0] === "step-" + state.verifies && state.committed === 4,
    `confirmed with ${JSON.stringify(state.confirms)}, ${state.verifies} passkeys`);
  await shot(s, "work-en-light-6-building");
  const endA = await waitFor(s, `(${WIZ}) && (${WIZ}).title === "You're verified"`, 25000);
  ok("…built: the onboarding's last screen", endA && state.enrolled && (await enrolment()).phase === "enrolled", JSON.stringify(await wiz(s)));
  await clickIn(s, "#cd");
  await sleep(600);
  const scoredA = state.scored;
  for (let i = 0; i < 6 && state.scored === scoredA; i++) await robot.move(s, 800);
  ok("…and the mouse is watched", state.scored > scoredA && !(await wiz(s)), `${state.scored - scoredA} scored checks; row: ${await mouseRow()}`);
  ok("…the whole enrolment: four pad samples and four work samples, nothing more", state.enrolls.filter((e) => e.source === null).length === 4 && state.enrolls.filter((e) => e.source === "work").length === 4,
    JSON.stringify(state.enrolls.map((e) => e.source)));

  }
  if (want("B")) {
  // ---- B. Arabic, dark: the session opened in phase "work"
  look = { lang: "ar", theme: "dark" };
  await load({ pad: 4 });
  const coverB = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 10000);
  const wB = await work(s);
  ok("B. Arabic: the onboarding in phase \"work\" opens the session itself, no pad, right to left, no English but the brand", coverB && wB.dir === "rtl" && !latin(await ev(s, TEXT)) && state.enrolls.length === 0,
    `${JSON.stringify(wB && { dir: wB.dir })}; English: "${latin(await ev(s, TEXT))}"`);
  await shot(s, "work-ar-dark-0-cover");
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  const resB = await runTasks("work-ar-dark");
  ok("…the four tasks, right to left, with no English on them", resB.length === 4 && resB.every((r) => r.dir === "rtl" && !r.english), resB.map((r) => `${r.task}: ${r.dir} "${r.english}"`).join("; "));
  ok("…each a sample with source \"work\" of 55 windows, from its task's first window to its last", resB.every((r) => r.sample && r.windows === 55 && r.source === "work" && r.ends && r.follow <= adjacent(r.taskWindows)) && state.work === 4,
    resB.map((r) => `${r.task}: ${r.windows} of ${r.taskWindows}, ends ${r.ends ? "match" : "DIFFER"}, ${r.follow} following (at most ${adjacent(r.taskWindows)})`).join("; "));
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  ok("…the passkey's step in Arabic", !latin(await ev(s, TEXT)), `"${latin(await ev(s, TEXT))}"`);
  await shot(s, "work-ar-dark-5-confirm");
  await clickIn(s, "#cwork [data-wk-confirm]");
  const endB = await waitFor(s, `(${WIZ}) && !(${WIZ}).work`, 25000);
  ok("…confirmed and built", endB && state.enrolled && state.confirms[0] === "step-1", JSON.stringify(state.confirms));
  look = { lang: "en", theme: "light" };

  }
  if (want("C")) {
  // ---- C. a refused sample
  await load({ pad: 4, refuse: [UNIFORM] });
  await startSession();
  const c0 = await work(s);
  await doWork();
  const c1 = await work(s);
  ok("C. a sample refused as too uniform: the same task again, drawn anew (another seq, another order), and the reason on screen",
    !!c1 && c1.mode === "task" && c1.task === "shop" && c1.n === 0 && c1.seq !== c0.seq && c1.names !== c0.names && /too uniform/.test(c1.msg) && /starts again with new content/.test(c1.msg) && state.work === 0,
    JSON.stringify(c1 && { task: c1.task, seq: [c0.seq, c1.seq], msg: c1.msg }));
  await shot(s, "work-en-light-refused");
  await doWork();
  const c2 = await work(s);
  ok("…done again, its sample is taken and the next task comes", state.work === 1 && !!c2 && c2.task === "mail" && c2.n === 1, JSON.stringify(c2 && { task: c2.task, n: c2.n }) + `, ${state.work} taken`);

  }
  if (want("D")) {
  // ---- D. skip
  await load({ pad: 4 });
  await startSession();
  const d0 = await work(s);
  ok("D. no skip at first", !d0.skip, JSON.stringify(d0.skip));
  console.log("  …   waiting 46 s on one goal (the skip comes after 45 s)");
  const t0 = Date.now(); while (Date.now() - t0 < 46000) { await robot.move(s, 60); await sleep(1500); }
  const d1 = await work(s);
  ok("…after 45 s on one goal, \"Skip this goal\"", d1.skip && d1.cur === d0.cur, JSON.stringify({ skip: d1.skip, cur: d1.cur }));
  await clickIn(s, "#cwork .wk-skip");
  await sleep(300);
  const d2 = await work(s);
  ok("…skipped: struck out, another goal in its place, the next one current", d2.goals.length === d0.goals.length + 1 && d2.goals.find((g) => g.id === d0.cur).cls === "skip" && d2.cur !== d0.cur,
    JSON.stringify(d2.goals.map((g) => g.id + ":" + g.cls)));
  await shot(s, "work-en-light-skip");
  await doWork();
  ok("…and the task is a sample without it (the checkout counts the goals not skipped)", state.work === 1, `${state.work} taken; ${JSON.stringify(state.enrolls.map((e) => e.source))}`);

  }
  if (want("E")) {
  // ---- E. a reload in phase "work"
  await load({ pad: 4, work: 2 });
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 10000);
  const e0 = await work(s);
  ok("E. a page opened in phase \"work\" with two samples on file: the cover says so, and goes on", /Done so far: 2 of 4/.test(e0.cover) && /Continue/.test(e0.cover) && e0.pips === 2, e0.cover.slice(0, 220));
  const meE = await enrolment();
  ok("…Continuum.mouseEnrolment() counts them", meE && meE.phase === "work" && meE.added === 2 && meE.needed === 4, JSON.stringify(meE));
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  const e1 = await work(s);
  ok("…at the next task: the third, the article", e1.task === "article" && e1.n === 2 && /Task 3 of 4/.test(e1.gtask), JSON.stringify({ task: e1.task, n: e1.n, gtask: e1.gtask }));

  }
  if (want("F")) {
  // ---- F. the panel in phase "work"
  await load({ pad: 4, work: 1, onboardingMode: "lazy" });
  const f0 = await ev(s, ROW_M);
  ok("F. the panel's mouse row in phase \"work\": the enrolment continues, and the row is a link; no window opens by itself", !!f0 && /enrolment continues/.test(f0.text) && / go/.test(f0.cls) && !(await wiz(s)) && state.checks === 0,
    JSON.stringify(f0));
  await ev(s, `(() => { const r = ${SH}; const rows = r.querySelectorAll('.row'); rows[rows.length - 1].querySelector('.st').click(); return true; })()`);
  const f1 = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 6000);
  await clickIn(s, "#cwork [data-wk-go]");   // at once: a click the hand was already making
  await sleep(200);
  ok("…a click on it opens the session where it was left; a click in the cover's first moment starts nothing", f1 && /Done so far: 1 of 4/.test(((await work(s)) || {}).cover || "")
    && ((await work(s)) || {}).mode === "cover", ((await work(s)) || {}).cover);
  const laterF = await ev(s, `((${SH}).querySelector('#cwork .wk-later') || {}).textContent`);
  await clickIn(s, "#cwork .wk-later");
  await sleep(400);
  ok("…\"Continue later\" (what is on file stays) closes it, and the row says so again", laterF === "Continue later" && !(await wiz(s)) && /enrolment continues/.test(((await ev(s, ROW_M)) || {}).text || ""),
    `${laterF}; ${JSON.stringify(await ev(s, ROW_M))}`);
  // a trained profile, then the enrolment begun again elsewhere: the next check is answered "work"
  await load({ pad: 8, enrolled: true, onboardingMode: "lazy" });
  for (let i = 0; i < 4 && state.scored === 0; i++) {
    if ((await ev(s, `[...(${SH}).querySelectorAll('.tgl')].pop().getAttribute('aria-checked')`)) !== "true") await ev(s, `[...(${SH}).querySelectorAll('.tgl')].pop().click(), true`);
    await robot.move(s, 1300); await sleep(1800);
  }
  state.enrolled = false; state.pad = 4; state.work = 0;
  const cF = state.checks;
  for (let i = 0; i < 8 && state.checks === cF; i++) await robot.move(s, 800);
  await sleep(600);
  const cF2 = state.checks;
  await robot.move(s, 1600); await sleep(2000);
  ok("…a check answered \"work\" (the enrolment begun again elsewhere): the checks stop and the row says the enrolment continues",
    state.scored > 0 && cF2 > cF && state.checks === cF2 && /enrolment continues/.test(await mouseRow()), `${state.checks - cF2} checks after; row: ${await mouseRow()}`);

  }
  if (want("G")) {
  // ---- G. "Later" at the passkey, then the samples gone
  await load({ pad: 4, work: 3, onboardingMode: "lazy" });
  await clickIn(s, ADD);
  await startSession();
  const g0 = await work(s);
  await doWork();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  const g1 = await work(s);
  ok("G. outside the onboarding the last task (settings) ends at the passkey's step too, which can wait (\"Later\")", g0.task === "settings" && g1.mode === "confirm" && g1.later && state.work === 4,
    JSON.stringify({ task: g0.task, mode: g1.mode, later: g1.later }));
  await clickIn(s, "#cwork [data-wk-later]");
  await sleep(1200);
  const cardG = await card();
  ok("…\"Later\": the small card asks for the passkey with the work session's words, and the row says the samples wait", !!cardG && cardG.title === "Your samples are ready" && /only if you did the four tasks yourself/.test(cardG.text)
    && /samples ready — confirm/.test(await mouseRow()), `${JSON.stringify(cardG)}; row: ${await mouseRow()}`);
  state.expire = true;
  await clickIn(s, "#cgmuse .go");
  const goneG = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  const g2 = await work(s);
  ok("…they had waited too long: the session opens again, from the first task, and says why", goneG && /waited too long and were removed/.test(g2.msg) && g2.pips === 0 && state.work === 0 && !(await card()),
    JSON.stringify(g2 && { msg: g2.msg, pips: g2.pips }));

  }
  if (want("H")) {
  // ---- H. a lock while a sample is sent
  await load({ pad: 4, lockAtWork: true });
  await startSession();
  await doWork();
  const lockedH = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Identity check required'`, 6000);
  ok("H. a lock while the sample is sent: the session gives way to the passkey prompt", lockedH && !(await ev(s, `!!(${SH}).querySelector('#cwork')`)) && state.locked, JSON.stringify(await wiz(s)));
  await ev(s, `(() => { const ov = ${OPEN}; const b = ov && ov.querySelector('.b'); if (b) b.click(); return !!b; })()`);
  const backH = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  ok("…after the passkey the session is back, from what the server still holds (nothing: the lock dropped it)", backH && !state.locked && /Start/.test(((await work(s)) || {}).cover || "") && state.work === 0,
    JSON.stringify(await wiz(s)));

  }
  if (want("I")) {
  // ---- I. the pad's last sample sent from another window
  await load({ pad: 3, onboardingMode: "lazy" });
  await clickIn(s, ADD);
  await waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 8000);
  state.pad = 4;
  const sentI = state.enrolls.length;
  for (let i = 0; i < 60 && state.enrolls.length === sentI; i++) { if (!(await ev(s, TASK))) break; await doTask(s); }
  const coverI = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  ok("I. the pad's last sample sent from another window: the pad's next sample is refused (pad_full) and the session opens", coverI && state.enrolls.length === sentI + 1 && state.pad === 4,
    `${state.enrolls.length - sentI} sent; ${JSON.stringify(await wiz(s))}`);
  // the same, the four work samples confirmed meanwhile in that window (pad_full in phase "training"): the build, no task
  await load({ pad: 3, onboardingMode: "lazy" });
  await clickIn(s, ADD);
  await waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 8000);
  state.pad = 4; state.training = true; state.trainingPollsLeft = 3;
  const sentI2 = state.enrolls.length;
  for (let i = 0; i < 60 && state.enrolls.length === sentI2; i++) { if (!(await ev(s, TASK))) break; await doTask(s); }
  const buildI = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'building'`, 8000);
  ok("…and when they are in (phase \"training\"): no pad and no task, the build, then the trained window", buildI && state.enrolls.length === sentI2 + 1
    && await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your mouse movement is trained'`, 20000), JSON.stringify(await wiz(s)));

  }
  if (want("J")) {
  // ---- J. a reset elsewhere while a task is on screen
  await load({ pad: 4 });
  await startSession();
  state.pad = 0;
  await doWork();
  const padJ = await waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 8000);
  ok("J. a reset elsewhere: the task's sample is refused (work_not_open) and the pad is back", padJ && state.enrolls.some((e) => e.source === "work") && state.work === 0,
    JSON.stringify(await wiz(s)));

  }
  if (want("K")) {
  // ---- K. for the extension's enrolment page (connect.html)
  await load({ pad: 4, work: 4, onboardingMode: "lazy" });
  const meK = await enrolment();
  ok("K. Continuum.mouseEnrolment() when the work session's samples wait: \"confirm\"", !!meK && meK.phase === "confirm", JSON.stringify(meK));
  await ev(s, "window.Continuum.confirmMouseSamples(() => { window.__enrolledCb = true; }); true");
  const winK = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your samples are ready'`, 6000);
  const textK = await ev(s, `(() => { const ov = ${OPEN}; return ov ? ov.textContent : ''; })()`);
  ok("…confirmMouseSamples() opens their window with the work session's words", winK && /only if you did the four tasks yourself/.test(textK), textK.slice(0, 200));
  await clickIn(s, "#mconf");
  const cbK = await waitFor(s, "window.__enrolledCb === true", 25000);
  ok("…and its callback fires once the model is built", cbK && state.enrolled, `callback ${cbK}`);
  await load({ pad: 4, work: 1, onboardingMode: "lazy" });
  await ev(s, "window.Continuum.confirmMouseSamples(() => { window.__enrolledCb2 = true; }); true");
  const openK = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 6000);
  ok("…in phase \"work\" it opens the work session itself", openK && /Done so far: 1 of 4/.test(((await work(s)) || {}).cover || ""), ((await work(s)) || {}).cover);

  }
  if (want("L")) {
  // ---- L. the samples in and the model being built (phase "training"): the phase decides, never the pad or a task
  await load({ pad: 4, training: true, trainingPollsLeft: 8, onboardingMode: "lazy" });
  ok("L. phase \"training\" at load: no window opens by itself", !(await wiz(s)), JSON.stringify(await wiz(s)));
  await clickIn(s, ADD);
  const buildL = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'building'`, 8000);
  const wL = await work(s);
  ok("…\"+\" then shows the build in the session's window: no pad, no task, the four done", buildL && !((await wiz(s)) || {}).pad && wL.pips === 4 && !wL.task, JSON.stringify(wL && { mode: wL.mode, pips: wL.pips }));
  const trainedL = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your mouse movement is trained'`, 20000);
  ok("…and once built, the trained window", trainedL && state.enrolled, JSON.stringify(await wiz(s)));
  // a task's sample refused because the four were confirmed meanwhile in another window (work_full, phase "training")
  await load({ pad: 4, work: 1 });
  await startSession();
  state.work = 4; state.training = true; state.trainingPollsLeft = 3;
  await doWork();
  const buildL2 = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'building'`, 8000);
  ok("…a task's sample answered work_full in phase \"training\": the build, not the passkey's step", buildL2 && state.confirms.length === 0, JSON.stringify(((await work(s)) || {}).mode));
  const endL = await waitFor(s, `(${WIZ}) && (${WIZ}).title === "You're verified"`, 20000);
  ok("…and the onboarding ends once it is built", endL && state.enrolled, JSON.stringify(await wiz(s)));
  }
  if (want("M")) {
  // ---- M. a small window (760 x 560): the session still fills it, scrolls inside, and the page itself does not overflow
  await send("Emulation.setDeviceMetricsOverride", { width: 760, height: 560, deviceScaleFactor: 1, mobile: false }, s);
  await load({ pad: 4, work: 3 });   // the settings: one target at a time (a drag over the article's lines may not fit a small view)
  await startSession();
  const m0 = await ev(s, `(() => { const c = (${SH}).querySelector('#cwork'), sc = c.querySelector('.wk-scroll'), card = c.closest('.card').getBoundingClientRect();
    return { card: { l: Math.round(card.left), t: Math.round(card.top), r: Math.round(card.right), b: Math.round(card.bottom) }, vw: innerWidth, vh: innerHeight,
      inner: { sw: sc.scrollWidth, cw: sc.clientWidth, sh: sc.scrollHeight, ch: sc.clientHeight }, pageOverflowX: document.documentElement.scrollWidth > innerWidth }; })()`);
  ok("M. a small window: the session's card stays inside it, the task scrolls inside the card, the page does not overflow",
    !!m0 && m0.card.l >= 0 && m0.card.t >= 0 && m0.card.r <= m0.vw && m0.card.b <= m0.vh && m0.inner.sw > m0.inner.cw && !m0.pageOverflowX, JSON.stringify(m0));
  await shot(s, "work-en-light-small-window");
  await doWork();
  ok("…and its task can be done there (the robot scrolls to each target, as a person would)", state.work === 4, `${state.work} work samples`);
  await send("Emulation.clearDeviceMetricsOverride", {}, s);
  }

  const LOCK_OPEN = `[...(${SH}).querySelectorAll('.ov')].some((o) => o.style.display === 'flex' && /Identity check/.test(o.textContent))`;
  const passkeyOnPrompt = () => ev(s, `(() => { const ov = [...(${SH}).querySelectorAll('.ov')].find((o) => o.style.display === 'flex' && /Identity check/.test(o.textContent)); const b = ov && ov.querySelector('.b'); if (b) b.click(); return !!b; })()`);
  const switchOn = () => ev(s, `[...(${SH}).querySelectorAll('.tgl')].pop().getAttribute('aria-checked')`);
  const sessions = () => ev(s, `(${SH}).querySelectorAll('#cwork').length`);

  if (want("N")) {
  // ---- N. the article's number of cars: "nine thousand" alone is the answer (it was refused before 2026-11-29's review)
  let goalsN = [];
  for (let k = 0; k < 6 && !goalsN.includes("cars"); k++) {   // the goals are drawn: the cars among them two times in three
    await load({ pad: 4, work: 2 });
    await startSession();
    goalsN = (((await work(s)) || {}).goals || []).map((g) => g.id);
  }
  let carsTried = false, carsDone = null;
  await doWork(null, async (task, goal) => {
    if (goal !== "cars" || carsTried) return doGoal(task, goal);   // a second try, if needed, as before ("nine thousand cars")
    carsTried = true;
    const i = await ev(s, `(() => { const e = (${SH}).querySelector('#cwork [data-wk-goal="cars-a"]'); return e ? Number(e.getAttribute('data-i')) : -1; })()`);
    await dragTo(await at('[data-wk-goal="cars-a"]'), await at(`.wk-w[data-i="${i + 1}"]`));   // "nine thousand" / "تسعة آلاف"
    await sleep(200);
    const g = (((await work(s)) || {}).goals || []).find((x) => x.id === "cars");
    carsDone = !!g && /done/.test(g.cls);
  });
  ok("N. the article: selecting \"nine thousand\" (the number alone) completes \"how many cars cross each day\"", goalsN.includes("cars") && carsDone === true && state.work === 3,
    `goals ${JSON.stringify(goalsN)}; cars done: ${carsDone}; ${state.work} work samples`);
  }

  if (want("T")) {
  // ---- T. the article's sentence of the opening: its part up to the date, "The bridge finally opened in October 1961",
  // is the answer too (the owner, 30 Nov, was refused that selection: only the whole sentence counted)
  await load({ pad: 4, work: 2 });
  await startSession();
  let openTried = false, openDone = null;
  await doWork(null, async (task, goal) => {
    if (goal !== "open" || openTried) return doGoal(task, goal);   // a second try, if needed, as before (the whole sentence)
    openTried = true;
    await dragTo(await at('[data-wk-goal="open-a"]'), await at('[data-wk-goal="open-y"]'));
    await sleep(200);
    const g = (((await work(s)) || {}).goals || []).find((x) => x.id === "open");
    openDone = !!g && /done/.test(g.cls);
  });
  ok("T. the article: selecting the sentence up to its date (\"The bridge finally opened in October 1961\") completes \"when the bridge opened\"",
    openDone === true && state.work === 3, `open done: ${openDone}; ${state.work} work samples`);
  }

  if (want("O")) {
  // ---- O. (review P1) a session opened from the panel and closed while its model is being built: once it is built the
  // row leaves "building", the mouse is switched on and its checks are scored
  await load({ pad: 4, work: 3, onboardingMode: "lazy" });
  await clickIn(s, ADD);
  await startSession();
  await doWork();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  await clickIn(s, "#cwork [data-wk-confirm]");
  const bO = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'building'`, 6000);
  state.trainingPollsLeft = 3;
  await clickIn(s, "#cwork .wk-later");   // "Continue later", while it builds
  await sleep(400);
  const o0 = await ev(s, ROW_M);
  ok("O. the session closed while its model is built: the row says it is being built", bO && !(await wiz(s)) && /building your model/.test((o0 || {}).text || ""), JSON.stringify(o0));
  for (let i = 0; i < 40 && !state.enrolled; i++) await sleep(500);
  await sleep(3500);   // watchMouseBuild asks every 3 s
  const o1 = await ev(s, ROW_M), sw1 = await switchOn();
  const scoredO = state.scored;
  for (let i = 0; i < 6 && state.scored === scoredO; i++) await robot.move(s, 800);
  await sleep(600);
  ok("…once built: no longer \"building\", the mouse switched on, its checks scored", state.enrolled && !/building/.test((o1 || {}).text || "") && sw1 === "true" && state.scored > scoredO
    && /low · locks at 33|watching/.test(await mouseRow()), `${JSON.stringify(o1)}; switch ${sw1}; ${state.scored - scoredO} scored; row now: ${await mouseRow()}`);
  }

  if (want("P")) {
  // ---- P. (review P2) the samples of the work session wait, a lock (it drops them), the passkey: the row says the session is
  // to do again, and no check overwrites it
  await load({ pad: 4, work: 4, onboardingMode: "lazy" });   // the samples wait: the checks run (the organisation's mouse "on")
  for (let i = 0; i < 3 && state.checks === 0; i++) await robot.move(s, 400);
  state.locked = true; state.work = 0;   // a lock drops the samples that wait (ca-service lib/lock.js)
  for (let i = 0; i < 6 && !(await ev(s, LOCK_OPEN)); i++) await robot.move(s, 400);
  await passkeyOnPrompt();
  await sleep(800);
  const p0 = await ev(s, ROW_M), c0 = state.checks;
  await robot.move(s, 300); await sleep(2000);
  const p1 = await ev(s, ROW_M);
  ok("P. a lock while the work session's samples wait, then the passkey: the row says the session is to do again, a link, and stays so (no checks)",
    !!p0 && /enrolment continues/.test(p0.text) && / go/.test(p0.cls) && !!p1 && /enrolment continues/.test(p1.text) && / go/.test(p1.cls) && state.checks === c0,
    `${JSON.stringify(p0)} -> ${JSON.stringify(p1)}; ${state.checks - c0} checks after`);
  }

  if (want("Q")) {
  // ---- Q. (review P3) locked at load in phase "work", typing trained; the page asks from onReady for the session
  // (connect.html's branch): nothing opens over the passkey prompt; after it the onboarding's session, one, goes on, and
  // its end starts the guard and calls the page back
  await load({ pad: 4, work: 3, locked: true, ks: "on" });
  await ev(s, `(() => { window.Continuum.onReady(() => { const me = window.Continuum.mouseEnrolment(); window.__me = me; if (me.phase === "work") window.Continuum.confirmMouseSamples(() => { window.__cb = (window.__cb || 0) + 1; }); }); return true; })()`);
  let seenQ = 0;   // looked at often: a session that came up over the prompt went again within half a second (its watch)
  for (let i = 0; i < 15; i++) { seenQ = Math.max(seenQ, await sessions()); await sleep(100); }
  const q0 = { lock: await ev(s, LOCK_OPEN), sessionsSeen: seenQ, me: await ev(s, "JSON.stringify(window.__me)") };
  ok("Q. locked at load, the page asking for the session: only the passkey prompt, no session over it", q0.lock && q0.sessionsSeen === 0 && /"phase":"work"/.test(q0.me || "") && /"added":3/.test(q0.me || ""),
    JSON.stringify(q0));
  await passkeyOnPrompt();
  const coverQ = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  await sleep(1500);
  ok("…after the passkey: the session, one only, at its next task", coverQ && (await sessions()) === 1 && /Done so far: 3 of 4/.test(((await work(s)) || {}).cover || ""), String(await sessions()));
  await startSession();
  await doWork();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  await clickIn(s, "#cwork [data-wk-confirm]");
  const endQ = await waitFor(s, `(${WIZ}) && (${WIZ}).title === "You're verified"`, 25000);
  ok("…its end: the model built, the page called back once, the onboarding's last screen", endQ && state.enrolled && (await ev(s, "window.__cb")) === 1, `callback ${await ev(s, "window.__cb")}`);
  await clickIn(s, "#cd");
  await sleep(600);
  const scoredQ = state.scored;
  for (let i = 0; i < 6 && state.scored === scoredQ; i++) await robot.move(s, 800);
  ok("…and the guard starts: the mouse is watched", state.scored > scoredQ && !(await wiz(s)), `${state.scored - scoredQ} scored; row ${await mouseRow()}`);
  // typing missing: after the passkey the typing comes first, and the mouse's window does not take its place
  await load({ pad: 4, work: 0, locked: true, ks: "on", ksTrained: false });
  await ev(s, `(() => { window.Continuum.onReady(() => { const me = window.Continuum.mouseEnrolment(); if (me.phase === "work") window.Continuum.confirmMouseSamples(() => {}); }); return true; })()`);
  await sleep(800);
  await passkeyOnPrompt();
  await sleep(3000);
  const q2 = await wiz(s);
  ok("…typing not enrolled yet: after the passkey the typing wizard is on screen, not the mouse's session", !!q2 && /Teach your typing rhythm/.test(q2.title) && (await sessions()) === 0, JSON.stringify(q2));
  }

  if (want("R")) {
  // ---- R. (review P4) the mouse off for the site in phase "work": nothing to enrol, and nothing opens
  await load({ pad: 4, work: 3, mouseOff: true });
  const r0 = await enrolment();
  await ev(s, "window.Continuum.confirmMouseSamples(() => { window.__cbR = true; }); true");
  await sleep(2500);
  const rowR = await ev(s, ROW_M);
  const cbR = await ev(s, "window.__cbR === true");
  ok("R. the mouse off for the site: Continuum.mouseEnrolment() says \"off\", confirmMouseSamples opens nothing, sends nothing",
    !!r0 && r0.phase === "off" && (await sessions()) === 0 && !(await wiz(s)) && state.enrolls.length === 0 && /off for this site/.test((rowR || {}).text || "") && !cbR,
    `${JSON.stringify(r0)}; ${JSON.stringify(rowR)}; ${state.enrolls.length} samples; called back: ${cbR}`);
  // turned off while the onboarding's session is on screen: the sample is refused, the onboarding ends without a model
  await load({ pad: 4, work: 3 });
  await startSession();
  state.mouseOff = true;
  await doWork();
  const endR = await waitFor(s, `(${WIZ}) && (${WIZ}).title === "You're verified"`, 10000);
  const r1 = await enrolment();
  ok("…turned off while the onboarding's session is on screen: it ends, the onboarding goes on", endR && !!r1 && r1.phase !== "enrolled"
    && state.enrolls.some((e) => e.source === "work"), `${JSON.stringify(r1)}; ${JSON.stringify(await wiz(s))}`);
  // turned on again (the settings read again, as the page's focus does): the enrolment is where it was. Taken for a
  // model by the onboarding, the mouse would be checked against none
  await clickIn(s, "#cd");
  await sleep(600);
  await ev(s, "window.dispatchEvent(new Event('focus')), true");   // still off: the page takes in the version that says so
  await sleep(1200);
  state.mouseOff = false;
  await ev(s, "window.dispatchEvent(new Event('focus')), true");   // on
  await waitFor(s, `(() => { const m = ${ROW_M}; return !!m && /enrolment continues/.test(m.text); })()`, 5000);
  const r2 = await enrolment(), rowR2 = await ev(s, ROW_M);
  ok("…and turned on again: the work session is still to do (the onboarding did not take it for a model)", !!r2 && r2.phase === "work" && r2.added === 3
    && /enrolment continues/.test((rowR2 || {}).text || ""), `${JSON.stringify(r2)}; ${JSON.stringify(rowR2)}`);
  }

  if (want("S")) {
  // ---- S. what a page knows in phase "work" before any window opens, and the row's link on the next page of the tab
  await load({ pad: 4, work: 2, onboardingMode: "lazy" });
  const s0 = await enrolment();
  ok("S. phase \"work\" at load: Continuum.mouseEnrolment() counts the samples on file (read from the status)", !!s0 && s0.phase === "work" && s0.added === 2 && s0.needed === 4, JSON.stringify(s0));
  state.slowConfig = 3000;   // the next page's settings come late: its panel is the one this page hands over
  await send("Page.navigate", { url: GW + "/__mouse_work.html" }, s);
  await waitFor(s, `!!(${SH}) && (${SH}).querySelectorAll('.row').length > 1`, 5000);
  const s1 = await ev(s, ROW_M);
  ok("…the next page of the tab draws the row as a link at once (from the last page's panel)", !!s1 && /enrolment continues/.test(s1.text) && / go/.test(s1.cls), JSON.stringify(s1));
  state.slowConfig = 0;
  await sleep(3500);
  }

  if (want("U")) {
  // ---- U. "+" on a trained profile (2026-11-30): the passkey, the work session's four tasks, the passkey again, the
  // rebuild, done. A refused sample is redone; closed midway and opened again within the hour (after a reload) it goes on
  // with no passkey; samples that waited too long start the tasks again; the top-up's hour over, the trained window says
  // so. Nothing of the top-up from ordinary use (27-30 Nov) shows anywhere, also while the checks' answers carry it.
  const NO_USE = /from your use|your normal use|normal mouse movement|Carry on using the site/;
  const shown = () => ev(s, `(() => { const r = ${SH}; return r ? [...r.querySelectorAll('.ov, #cgmuse')].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.textContent).join(' | ') : ''; })()`);
  const winText = () => ev(s, `(() => { const ov = ${OPEN}; return ov ? ov.textContent : ''; })()`);
  const marked = () => ev(s, "document.documentElement.getAttribute('data-continuum-samples')");
  const reload = async () => {   // the same page again, the server's state kept
    await send("Page.navigate", { url: GW + "/__mouse_work.html" }, s);
    await waitFor(s, `!!(${SH}) && !!(${SH}).querySelector(${JSON.stringify(ADD)})`, 20000);
    await sleep(1500);
  };
  const mouseOnAndJudged = async () => {
    for (let i = 0; i < 5 && state.scored === 0; i++) {
      if ((await switchOn()) !== "true") await ev(s, `[...(${SH}).querySelectorAll('.tgl')].pop().click(), true`);
      await robot.move(s, 1300); await sleep(1800);
    }
  };
  await load({ pad: 8, enrolled: true, onboardingMode: "lazy" });
  await mouseOnAndJudged();
  await clickIn(s, ADD);
  await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your mouse movement is trained'`, 8000);
  const u0 = await winText();
  ok("U. a trained profile's \"+\": the window offers four short everyday tasks, not samples of normal use", state.scored > 0 && /add 4 samples to widen it, one from each of 4 short everyday tasks/.test(u0) && !NO_USE.test(u0), u0.slice(0, 260));
  await shot(s, "work-topup-en-trained");
  await clickIn(s, "#madd");
  const coverU = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  const wU = await work(s);
  ok("…\"Add samples\": the passkey, the top-up opened with its step-up token, then the work session's cover, as a top-up (its own title and words)",
    coverU && state.verifies === 1 && state.topUps.length === 1 && state.topUps[0] === "step-1" && state.topUpOpen
    && (await ev(s, `(${SH}).querySelector('#cwork').getAttribute('data-topup')`)) === "mouse" && (await ev(s, `(${SH}).querySelector('#cwork .wk-title').textContent`)) === "More mouse samples"
    && /rebuilt with them/.test(wU.cover) && /Start/.test(wU.cover) && wU.pips === 0 && !wU.later,
    `${JSON.stringify(state.topUps)}; ${wU && wU.cover.slice(0, 220)}`);
  ok("…no dialog, card or row of samples from ordinary use, and the page is marked for the browser extension", !NO_USE.test(await shown()) && !(await card()) && (await marked()) === "mouse"
    && !/learning|samples ready/.test(await mouseRow()), `${(await shown()).slice(0, 160)}; mark ${await marked()}; row ${await mouseRow()}`);
  await shot(s, "work-topup-en-0-cover");
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  const checksU = state.checks;
  const u1 = await doWork();
  ok("…the first task, the shop, gives one sample: exactly { windows, source: \"work\" }, 55 windows, counted in the top-up", !!u1 && u1.task === "shop" && state.topUpAdded === 1
    && state.topUpBodies[0] === "source,windows" && state.workSamples.length === 1 && state.workSamples[0].length === 55 && state.enrolls[state.enrolls.length - 1].source === "work",
    `${state.topUpAdded} in the top-up; bodies ${JSON.stringify(state.topUpBodies)}`);
  // the refused sample: the next task's, as a pad sample is refused
  state.refuse = [UNIFORM];
  const r0 = await work(s);
  await doWork();
  const r1 = await work(s);
  ok("…a refused sample (too uniform): the same task again, drawn anew, and why; nothing counted", !!r1 && r1.mode === "task" && r1.task === "mail" && r0.task === "mail" && r1.seq !== r0.seq
    && /too uniform/.test(r1.msg) && state.topUpAdded === 1, JSON.stringify(r1 && { task: r1.task, seq: [r0.seq, r1.seq], msg: r1.msg }));
  await doWork();
  const r2 = await work(s);
  ok("…done again, it is counted and the third task comes", state.topUpAdded === 2 && !!r2 && r2.task === "article" && r2.pips === 2, JSON.stringify(r2 && { task: r2.task, pips: r2.pips }));
  ok("…and while the session was on screen the page sent no mouse check: its movement is the samples', never judged", state.checks === checksU, `${state.checks - checksU} checks during the tasks`);
  // closed midway
  await clickIn(s, "#cwork .wk-later");
  await sleep(600);
  ok("…\"Continue later\" closes it: no window, no card, no row about samples, and the page's mark is gone", !(await wiz(s)) && !(await card()) && !(await marked())
    && !/learning|samples ready|building/.test(await mouseRow()), `row ${await mouseRow()}; mark ${await marked()}`);
  const sc0 = state.scored, sin0 = state.scoredInTopUp || 0;
  for (let i = 0; i < 6 && state.scored === sc0; i++) await robot.move(s, 800);
  await sleep(1800);
  ok("…the page's checks go on and are scored while the top-up stays open (their answers carry it), and nothing of it shows", state.scored > sc0 && (state.scoredInTopUp || 0) > sin0
    && !(await card()) && !(await wiz(s)) && /low · locks at 33|watching/.test(await mouseRow()), `${state.scored - sc0} scored; row ${await mouseRow()}`);
  // opened again within the hour, on a page loaded since
  await reload();
  await clickIn(s, ADD);
  const coverU2 = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  const wU2 = await work(s);
  ok("…\"+\" again within the hour, after a reload: no passkey, the cover counts the two waiting and goes on", coverU2 && state.verifies === 1 && state.topUps.length === 1
    && /Done so far: 2 of 4/.test(wU2.cover) && /Continue/.test(wU2.cover) && wU2.pips === 2, `${state.verifies} passkeys; ${wU2 && wU2.cover.slice(0, 200)}`);
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  const u3 = await doWork();
  ok("…at the third task, the article", !!u3 && u3.task === "article" && u3.n === 2 && state.topUpAdded === 3, JSON.stringify(u3 && { task: u3.task, n: u3.n }));
  await doWork();
  const confU = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  const cU = await work(s);
  ok("…after the fourth: the passkey's step, with the top-up's words, which can wait (\"Later\")", confU && /add them to your mouse model/.test(cU.cover) && /only if you did the four tasks yourself/.test(cU.cover)
    && /your model stays as it is/.test(cU.cover) && cU.later && cU.pips === 4 && state.topUpAdded === 4 && state.confirms.length === 0, cU && cU.cover.slice(0, 220));
  await shot(s, "work-topup-en-5-confirm");
  await ev(s, "window.__passkey = 'cancel'; true");
  await clickIn(s, "#cwork [data-wk-confirm]");
  await sleep(1200);
  const cU2 = await work(s);
  ok("…the passkey not given: the server is not asked, and the step says why", cU2.mode === "confirm" && !!cU2.err && state.confirms.length === 0 && state.committed === 0, JSON.stringify(cU2.err));
  await ev(s, "window.__passkey = 'ok'; true");
  await clickIn(s, "#cwork [data-wk-confirm]");
  const buildU = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'building'`, 6000);
  const rowB = await mouseRow(), headB = await ev(s, `(${SH}).querySelector('#cwork .wk-cc h3').textContent`);
  ok("…given: its own step-up token confirms the four, and the model is being rebuilt while the present one stays in use (the row is not \"building\")",
    buildU && state.verifies === 2 && state.confirms.length === 1 && state.confirms[0] === "step-2" && state.committed === 4 && !state.topUpOpen
    && headB === "Updating your mouse model…" && !/building/.test(rowB), `${JSON.stringify(state.confirms)}; ${headB}; row ${rowB}`);
  await shot(s, "work-topup-en-6-building");
  const doneU = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your mouse movement is trained'`, 20000);
  ok("…rebuilt: done, the trained window; the page's mark gone", doneU && !state.training && state.enrolled && !(await marked()), JSON.stringify(await wiz(s)));
  await clickIn(s, "#mdone");
  const sc1 = state.scored;
  for (let i = 0; i < 6 && state.scored === sc1; i++) await robot.move(s, 800);
  ok("…and the mouse is judged again", state.scored > sc1 && /low · locks at 33|watching/.test(await mouseRow()), `${state.scored - sc1} scored; row ${await mouseRow()}`);
  ok("…the whole top-up: five task samples sent (one refused), no pad sample, two passkeys", state.enrolls.length === 5 && state.enrolls.every((e) => e.source === "work") && state.verifies === 2,
    `${JSON.stringify(state.enrolls.map((e) => e.source))}; ${state.verifies} passkeys`);

  // the four waiting already, then they turn out to have waited too long
  await load({ pad: 8, enrolled: true, onboardingMode: "lazy", topUpOpen: true, topUpUntil: Date.now() + 3600000, topUpAdded: 4 });
  await clickIn(s, ADD);
  const confU2 = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  ok("…the four waiting already: \"+\" opens the passkey's step at once, no task and no passkey before it", confU2 && state.verifies === 0 && state.enrolls.length === 0, JSON.stringify(await work(s) && (await work(s)).mode));
  state.topUpExpire = true;
  await clickIn(s, "#cwork [data-wk-confirm]");
  const againU = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  const gU = await work(s);
  ok("…they had waited too long and were removed: the tasks again from the first, and why", againU && /waited too long and were removed/.test(gU.msg) && gU.pips === 0 && state.committed === 0,
    JSON.stringify(gU && { msg: gU.msg, pips: gU.pips }));
  // the four sent from another window meanwhile: this task's sample is refused (topup_full) and the passkey's step comes
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  state.topUpAdded = 4;
  const sentF = state.enrolls.length;
  await doWork();
  const fullU = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  ok("…the four sent from another window meanwhile: this task's sample is refused (topup_full) and the passkey's step comes", fullU && state.enrolls.length === sentF + 1 && state.topUpAdded === 4,
    JSON.stringify(((await work(s)) || {}).mode));
  // the top-up's hour over while a task is on screen: its sample is refused, and the trained window says so
  await load({ pad: 8, enrolled: true, onboardingMode: "lazy", topUpOpen: true, topUpUntil: Date.now() + 3600000, topUpAdded: 1 });
  await clickIn(s, ADD);
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  ok("…a top-up with one task waiting: \"+\" opens its cover at the second, no passkey", /Done so far: 1 of 4/.test(((await work(s)) || {}).cover || "") && state.verifies === 0, ((await work(s)) || {}).cover);
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  state.topUpOpen = false;
  await doWork();
  const goneU = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your mouse movement is trained'`, 8000);
  ok("…the top-up's hour over: a task's sample is refused (already_enrolled) and the trained window says the top-up has ended, with \"Add samples\" to start again",
    goneU && /This top-up has ended/.test(await winText()) && !!(await ev(s, `!!(${SH}).querySelector('#madd')`)) && !(await marked()),
    (await winText()).slice(0, 220));

  // a lock while a task's sample is sent: the session gives way to the passkey prompt; after it, the tasks again from the
  // first (the lock dropped what waited), the top-up still open, with no other passkey
  await load({ pad: 8, enrolled: true, onboardingMode: "lazy", topUpOpen: true, topUpUntil: Date.now() + 3600000, topUpAdded: 2, lockAtWork: true });
  await clickIn(s, ADD);
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  await goOn();
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'task'`, 5000);
  await doWork();
  const lockedU = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Identity check required'`, 6000);
  ok("…a lock while a task's sample is sent: the session gives way to the passkey prompt", lockedU && state.locked && !(await ev(s, `!!(${SH}).querySelector('#cwork')`)) && !(await marked()), JSON.stringify(await wiz(s)));
  await ev(s, `(() => { const ov = ${OPEN}; const b = ov && ov.querySelector('.b'); if (b) b.click(); return !!b; })()`);
  const backU = await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  const lU = await work(s);
  ok("…after the passkey the top-up's tasks again, from the first (the lock dropped what waited), the top-up still open", backU && !state.locked && state.topUpOpen && lU.pips === 0 && /Start/.test(lU.cover)
    && (await ev(s, `(${SH}).querySelector('#cwork').getAttribute('data-topup')`)) === "mouse", JSON.stringify(lU && { pips: lU.pips, cover: lU.cover.slice(0, 80) }));
  await clickIn(s, "#cwork .wk-later");

  // Arabic, dark: the trained window, the session's cover and the passkey's step, with no English but the brand
  look = { lang: "ar", theme: "dark" };
  await load({ pad: 8, enrolled: true, onboardingMode: "lazy" });
  await clickIn(s, ADD);
  await waitFor(s, `(${WIZ}) && !!(${OPEN}) && !!(${OPEN}).querySelector('#madd')`, 8000);
  const arT = await winText();
  await clickIn(s, "#madd");
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'cover'`, 8000);
  const arC = await ev(s, TEXT), arW = await work(s);
  ok("…in Arabic: the trained window and the top-up's cover, right to left, with no English", !latin(arT) && !latin(arC) && arW.dir === "rtl", `"${latin(arT)}" / "${latin(arC)}"`);
  await shot(s, "work-topup-ar-0-cover");
  await load({ pad: 8, enrolled: true, onboardingMode: "lazy", topUpOpen: true, topUpUntil: Date.now() + 3600000, topUpAdded: 4 });
  await clickIn(s, ADD);
  await waitFor(s, `(${WORK}) && (${WORK}).mode === 'confirm'`, 8000);
  ok("…and its passkey's step", !latin(await ev(s, TEXT)), `"${latin(await ev(s, TEXT))}"`);
  await shot(s, "work-topup-ar-5-confirm");
  look = { lang: "en", theme: "light" };
  }
  ok("no script error on the page in the whole run", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  ok("run completed", false, e.stack || e.message);
} finally {
  ws.close(); chrome.kill(); await sleep(400); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a lock on Windows */ }
}
console.log("screenshots: " + SHOTS);
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
