// End-to-end check of the SDK's mouse sample recorder in real headless Chrome.
//
// 2026-10-24 (the owner's step 0): until then a second flow ("+ train" pressed again) recorded the same movement beside
// the first and both saved it (two copies entered the owner's profile on 2026-09-19); a flow closed with × or covered by
// another popup went on saving samples in the background; and the wait for the model stopped at its first poll
// (document.body.contains does not see into the shadow root), so the last sample left a spinner that never ended.
// 2026-11-24: the pad asks for tasks (guard.js mouseTasks) in place of one dot. A robot here does each of them with real
// mouse input: a click, a double click, a drag.
// 2026-11-29: the pad spreads its tasks over the whole pad and chooses what comes next from what was done (a ring of
// circles clicked across, dots anywhere, long drags, the page-like tasks). The robot (lib/pad-robot.mjs, shared with
// e2e_headless_sdk_mouse_use.mjs) now moves as a person does in its timing, and the measurement below reads what the
// tasks ask for: directions over eight sectors, distances between clicks, step sizes, and how much of the pad they use.
//
// The SDK on a page served at the gateway's own origin, with its working copy (sdk/guard.js, sdk/js/*) in place of
// the deployed one, and every /v1/sdk/ call answered by this script, so nothing about a real user is needed.
//   M. what the tasks ask of the pointer (printed): not sideways only; every direction, every distance; the whole pad
//   0. the tasks: moving about without doing them saves nothing; four finished tasks and 55 windows save a sample; every
//      kind of task can be done; in Arabic the pad shows no English; the reset is offered only once a sample is on file
//   1. "+ train" pressed twice: one recorder, one sample at a time, and two samples never share movement
//   2. closed with ×: nothing more is recorded or sent; the same with "Done", and when another popup covers it
//   3. the last sample: the SDK waits for the model (polls the status) and then shows the trained profile
//   4. a trained profile: "+ train" shows the trained state and the reset, no pad, and sends nothing
//   5. the server answers already_enrolled to a sample: the recorder stops and the trained state shows
//   6. more samples for a trained profile: "Add samples" asks for the passkey and opens the top-up; since 2026-11-30 its
//      samples are the work session's guided tasks, never the pad (the pad's top-up of 25-26 Nov is gone, and the server
//      refuses a pad sample to a trained profile); the mouse is not judged while the tasks are on screen, and is again
//      once they are closed. The whole top-up (four tasks, the passkey again, the rebuild) is e2e_headless_sdk_work.mjs U.
//
//   node extension/scripts/e2e_headless_sdk_mouse.mjs [screenshot dir]     (GUARD_FILE=<path> tests another copy of guard.js)
//   PAD_MEASURE_ONLY=1: only the robot's measurement (two pads of seven samples), to compare two copies of guard.js;
//   PAD_WINDOW=1920,1080: another window size than 1280 x 900 (the pad's size follows the window's)
import { spawn } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
import { padRobot, padMeasure } from "./lib/pad-robot.mjs";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHOTS = process.argv[2] || path.join(os.tmpdir(), "continuum-mouse-tasks");
fs.mkdirSync(SHOTS, { recursive: true });
const GW = process.env.CONTINUUM_GATEWAY || "http://localhost:8080", PORT = 9373;
const CHROME = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
const GUARD = fs.readFileSync(process.env.GUARD_FILE || path.join(ROOT, "sdk", "guard.js"), "utf8");
const SDK_FILES = { "/js/mouse-features.js": "sdk/js/mouse-features.js", "/js/keystroke-tracker.js": "sdk/js/keystroke-tracker.js", "/js/guard-ar.js": "sdk/js/guard-ar.js",
  "/vendor/simplewebauthn/index.umd.min.js": "sdk/vendor/simplewebauthn/index.umd.min.js" };
const KINDS = ["ring", "dots", "chips", "drop", "slider", "seek", "word", "phrase", "line", "menu"];
const MEASURE_ONLY = process.env.PAD_MEASURE_ONLY === "1";
class Measured extends Error {}   // thrown after the measurement when it is all that is asked for
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + n + (d ? " — " + d : "")); if (!c) bad++; };

// ---- what the "server" says, set by each step
let state, look = { lang: "en", theme: "light" };
const fresh = (over) => ({ enrolled: false, training: false, onFile: 0, statusPolls: 0, trainingPollsLeft: 0, enrolls: [], enrollAnswer: null,
  verifies: 0, topUps: [], topUpOpen: false, topUpAdded: 0, confirms: [], committed: 0, checks: 0, ...over });
const topUpOf = () => ({ open: true, until: Date.now() + 3600000, added: state.topUpAdded, needed: 4, ready: state.topUpAdded >= 4, mode: "work", sampleWindows: 55 });
function api(p, method, body) {
  if (p === "/v1/sdk/onboarding") return { passkey: true, keystroke: true, mouse: state.enrolled, keystrokeTraining: false };
  if (p === "/v1/sdk/lock/status") return { locked: false };
  if (p === "/v1/sdk/keystroke/config") return { windowSize: 50, windowStride: 10, recentWindowCount: 20, sampleWindowCount: 20, sampleFloorWindows: 3,
    checkMinTextChars: 80, adaptiveEnabled: false, panel: "show", keystroke: "off", mouse: "on", onboardingMode: "lazy", excludeFieldTypes: ["hidden"],
    panelLanguage: look.lang, panelTheme: look.theme, managed: ["panelLanguage", "panelTheme"] };
  if (p === "/v1/sdk/keystroke/status") return { trained: true, adaptiveEnabled: false };
  if (p === "/v1/sdk/mouse/status") {
    state.statusPolls++;
    if (state.training && state.trainingPollsLeft-- <= 0) { state.training = false; state.enrolled = true; }
    return { enrolled: state.enrolled, training: state.training, samplesOnFile: Math.min(8, state.onFile), samplesRequired: 8, sampleWindows: 55,
      totalWindows: state.onFile * 55, needWindows: 440, voteN: 60, voteK: 33, topUpSamples: 4, topUpAdded: state.topUpOpen ? state.topUpAdded : 0,
      topUpOpen: state.topUpOpen, topUp: state.topUpOpen ? topUpOf() : null, topUpMode: "work" };
  }
  // the passkey (the page's WebAuthn library is a stand-in here), and the top-up it opens for an hour, as the gateway and
  // ca-service since 2026-11-30 (its samples: the work session's tasks)
  if (p === "/v1/sdk/passkey/auth/options") return { challengeId: "c1", challenge: "x" };
  if (p === "/v1/sdk/passkey/auth/complete") { state.verifies++; return { verified: true, stepUpToken: "step-" + state.verifies }; }
  if (p === "/v1/sdk/mouse/topup") {
    state.topUps.push(body.stepUpToken || null);
    if (body.stepUpToken !== "step-" + state.verifies) return { __status: 403, error: "passkey_required" };
    state.topUpOpen = true; state.topUpAdded = 0;
    return { ok: true, topUpToken: "grant-" + state.verifies, expiresInMs: 3600000, maxSamples: 8, open: true, topUp: topUpOf() };
  }
  if (p === "/v1/sdk/mouse/enroll") {
    state.enrolls.push({ windows: body.windows || [], at: Date.now(), topUpToken: body.topUpToken || null });
    if (state.enrollAnswer) return { ...state.enrollAnswer };
    // a trained profile takes no pad sample, top-up or not (its top-up's samples are the work session's tasks)
    if (state.enrolled) return { __status: 409, ok: false, error: "already_enrolled" };
    state.onFile++;
    if (state.onFile >= 8) { state.training = true; return { ok: true, trained: false, training: true, samplesOnFile: 8, samplesRequired: 8, sampleWindows: 55, totalWindows: 440 }; }
    return { ok: true, trained: false, samplesOnFile: state.onFile, samplesRequired: 8, sampleWindows: 55, totalWindows: state.onFile * 55 };
  }
  if (p === "/v1/sdk/mouse/check") { state.checks++; return { ok: true, checked: false }; }
  return {};
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-mouse-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, "--no-first-run", `--window-size=${process.env.PAD_WINDOW || "1280,900"}`, "about:blank"], { stdio: "ignore" });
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
// the robot that does the pad's tasks (TASK: the task on the pad, as it reads it; move: movement without a task)
const robot = padRobot({ send, ev, waitFor, sleep, SH }), { TASK, doTask, move } = robot;
const RESET_SHOWN = `(() => { const r = (${SH}).querySelector('#mresetrow'); return !!r && getComputedStyle(r).display !== 'none'; })()`;
async function shot(s, name) {
  const r = await ev(s, `(() => { const ov = ${OPEN}; const c = ov && ov.querySelector('.card'); if (!c) return null; const b = c.getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; })()`);
  const p = await send("Page.captureScreenshot", r ? { format: "png", clip: { ...r, scale: 1 } } : { format: "png" }, s);
  if (p && p.data) fs.writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from(p.data, "base64"));
}

const token = "x." + Buffer.from(JSON.stringify({ sub: "mouse-test-user" })).toString("base64url") + ".y";
const html = `<!doctype html><meta charset="utf-8"><title>mouse test</title><body style="height:2000px"><p>An organisation's page.</p>
  <script src="/guard.js" data-site-key="SK_MOUSE_TEST" data-session="${token}"></script>`;

// Movement until the guard has sent a check, at most `rounds` times `n` steps; returns the checks sent since `from`.
// A fixed amount is sometimes too little: Chrome merges mouse moves when it is busy (of 1500 sent the page saw 926 in
// one run, 2026-11-26), and after a pause the guard starts from nothing and needs 60 windows, 640 steps, for a check.
// A guard that stays paused sends none however long this moves.
async function moveUntilChecked(s, from, n = 800, rounds = 6) {
  for (let i = 0; i < rounds && state.checks <= from; i++) await move(s, n);
  return state.checks - from;
}
// Does tasks until the SDK has sent `n` samples in all; returns how many tasks it took.
async function work(s, n, max = 40) {
  let did = 0;
  for (let i = 0; i < max && state.enrolls.length < n; i++) { if (await doTask(s)) did++; if (!(await ev(s, TASK))) break; }
  await sleep(900);
  return did;
}
// Two samples share movement when a run of 20 consecutive steps of one occurs in the other (lib/mouse.js REPEAT_RUN).
const runs = (windows) => { const r = new Set(); for (const w of windows) for (let i = 0; i + 20 <= w.length; i++) r.add(JSON.stringify(w.slice(i, i + 20))); return r; };
const shared = (a, b) => { const ra = runs(a), rb = runs(b); let n = 0; for (const x of rb) if (ra.has(x)) n++; return rb.size ? n / rb.size : 0; };
// The direction of the steps of saved samples (the model sees |dx| and |dy| only): sideways, slanted, up or down, in
// per cent, and the pixels travelled up and down in a window.
function geometry(enrolls) {
  const c = [0, 0, 0]; let vy = 0, n = 0;
  for (const e of enrolls) for (const w of e.windows) { n++; for (const [dx, dy] of w) { if (!dx && !dy) continue; const a = Math.atan2(dy, dx) * 180 / Math.PI; c[a < 22.5 ? 0 : a < 67.5 ? 1 : 2]++; vy += dy; } }
  const t = c[0] + c[1] + c[2] || 1;
  return { sideways: Math.round(100 * c[0] / t), slanted: Math.round(100 * c[1] / t), upDown: Math.round(100 * c[2] / t), upDownPx: Math.round(vy / (n || 1)) };
}
// The measurement as one line each (per cent, px): what padMeasure found.
function report(m, g) {
  const p = (x) => Math.round(100 * x), f = (x) => (Number.isFinite(x) ? x.toFixed(1) : "-");
  return [
    `the pad's stage: ${m.stage ? m.stage.w + " x " + m.stage.h + " px" : "?"}`,
    `movements between clicks: ${m.movements}, median ${Math.round(m.medianDistance)} px; short/middling/long ${m.bands.map(p).join("/")}%`,
    `  by direction (right, up-right, up, up-left, left, down-left, down, down-right): ${m.sectors.map(p).join("/")}%`,
    `area: ${p(m.area.used)}% of the 24 parts of the pad pressed in, evenness ${m.area.evenness.toFixed(2)}, the middle 90% of the presses span ${p(m.area.width)}% of its width and ${p(m.area.height)}% of its height (${m.area.presses} presses)`,
    `saved steps: ${m.steps.n}, median ${f(m.steps.median)} px, under 2 px ${p(m.steps.under2)}%, 90th percentile ${f(m.steps.p90)} px, 25 px or more ${p(m.steps.over25)}%`,
    `  folded as the model sees them: ${g.sideways}% sideways, ${g.slanted}% slanted, ${g.upDown}% up or down, ${g.upDownPx} px up and down a window`,
    `robot's own steps by direction: ${m.robot.stepSectors.map(p).join("/")}%; slower than 300 px/s ${p(m.robot.slow)}%; ${Math.round(m.robot.eventsPerSecond)} events a second`,
  ];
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
    await sleep(1200);   // config, onboarding and the lock status come before the guard starts
  };
  const openPad = async () => { await clickIn(s, ADD); return waitFor(s, `!!(${SH}).querySelector('#cpad .tk-stage[data-kind]')`, 5000); };

  // ---- what the tasks ask of the pointer. 2026-11-25: the first task pad ran sideways, 64% of the owner's steps on it
  // were sideways and 12% up or down, against 41% and 24% in his real use the same day; the robot, then moving in straight
  // lines of 5-13 px steps, gave 70% sideways, 8% up or down and 124 px up and down a window on it, and about 48%, 18%
  // and 190 px on the pad as tall as the window. 2026-11-29: the owner saw the pad's room unused (numbers to click close
  // together, words one under the other), and his samples of 28-29 Nov were finer and slower than his ordinary use. The
  // robot now moves as a person does in its timing (lib/pad-robot.mjs), at a mouse's pace here, and the measurement
  // reads the movements between clicks over eight directions and three distances, the steps, and the area pressed in.
  // Two pads of seven samples are read together (single rounds differ by the tasks that came up).
  robot.pace(true);
  const padRuns = [], padSamples = [];
  for (let round = 0; round < 2; round++) {
    await load(); await openPad();
    const stage = ((await ev(s, TASK)) || {}).stage;
    robot.record();
    await work(s, 7, 120);
    padRuns.push({ trail: robot.stopRecording(), stage });
    padSamples.push(...state.enrolls);
  }
  robot.pace(false);
  const pm = padMeasure(padRuns, padSamples), g = geometry(padSamples);
  await shot(s, "en-light-layout");
  console.log("  the robot on the pad (" + padSamples.length + " samples):\n" + report(pm, g).map((l) => "    " + l).join("\n"));
  ok("M. what the tasks ask of the pointer: they do not run sideways, the robot's steps go up, down and slanted too", padSamples.length >= 14 && g.sideways <= 62,
    `${padSamples.length} samples: ${g.sideways}% sideways, ${g.slanted}% slanted, ${g.upDown}% up or down, ${g.upDownPx} px up and down a window`);
  if (MEASURE_ONLY) throw new Measured();
  // The limits (2026-11-29), from four runs of this pad and one of the pad of 25 Nov with the same robot (two pads of
  // seven samples each): every direction 6% or more of the movements between clicks, and opposite directions within 5
  // points of each other (this pad: 8% or more and 2 points at most; that pad: left 22% against right 16%, up-left 6%);
  // the steps' directions as the model sees them within 7 points of the owner's real use of 25 Nov, 41 / 35 / 24 (both
  // pads: this one 39 / 38 / 24, that one 42 / 35 / 23); short movements 35% at most, long ones 15% or more (this pad
  // 23% and 24%, that pad 39% and 11%); presses in nine parts of the pad in ten, the middle 90% of them across more
  // than three quarters of its width and height (this pad 82% and 81%, that pad 74% and 73%).
  const pc = (a) => a.map((x) => Math.round(100 * x)).join("/") + "%";
  ok("…every direction, each 6% or more of the movements between clicks, and opposite ones alike (within 5 points)",
    pm.sectors.every((x) => x >= 0.06) && [0, 1, 2, 3].every((k) => Math.abs(pm.sectors[k] - pm.sectors[k + 4]) <= 0.05), pc(pm.sectors));
  ok("…the steps' directions as the model sees them are close to ordinary use (41 / 35 / 24)", Math.abs(g.sideways - 41) <= 7 && Math.abs(g.slanted - 35) <= 7 && Math.abs(g.upDown - 24) <= 7,
    `${g.sideways} / ${g.slanted} / ${g.upDown}`);
  ok("…every distance: some short movements, mostly middling, and long ones", pm.bands[0] <= 0.35 && pm.bands[1] >= 0.35 && pm.bands[2] >= 0.15, pc(pm.bands) + " short/middling/long");
  ok("…the whole pad: presses in every part of it, spread across its width and height", pm.area.used >= 0.9 && pm.area.width > 0.75 && pm.area.height > 0.75,
    `${Math.round(100 * pm.area.used)}% of its parts, ${Math.round(100 * pm.area.width)}% of its width, ${Math.round(100 * pm.area.height)}% of its height`);

  // ---- 0. the tasks
  await load();
  ok("0. the pad opens on a task", await openPad(), JSON.stringify(await ev(s, TASK)).slice(0, 120));
  await shot(s, "en-light-0-start");
  ok("…with nothing on file the reset is not offered (it would have nothing to delete)", (await ev(s, RESET_SHOWN)) === false);
  await move(s, 1300);   // more than two samples' worth of movement, and no task done
  ok("…moving about without doing the tasks saves nothing", state.enrolls.length === 0, `${state.enrolls.length} saved`);
  const seen = new Set(), failed = [];
  let did = 0, atFirstSave = 0;
  for (let i = 0; i < 30 && seen.size < KINDS.length; i++) {
    const kind = await doTask(s, async (k) => { if (!seen.has(k.kind)) await shot(s, "en-light-" + k.kind); });
    if (kind) { seen.add(kind); did++; } else failed.push(((await ev(s, TASK)) || {}).kind);
    await sleep(450);   // the recorder looks every 400 ms
    if (!atFirstSave && state.enrolls.length) atFirstSave = did;
  }
  ok("…the fourth finished task saves the sample (its windows were there already)", atFirstSave === 4, `saved after ${atFirstSave} tasks`);
  ok("…every kind of task can be done with real input", seen.size === KINDS.length && !failed.length, `done: ${[...seen].join(", ")}${failed.length ? "; not finished: " + failed.join(", ") : ""}`);
  ok("…and the reset is offered once a sample is on file", (await ev(s, RESET_SHOWN)) === true);
  ok("…each saved sample is 55 windows", state.enrolls.length >= 1 && state.enrolls.every((e) => e.windows.length === 55), state.enrolls.map((e) => e.windows.length).join(", "));
  await shot(s, "en-light-9-after");
  look = { lang: "ar", theme: "dark" };
  await load();
  await openPad();
  await shot(s, "ar-dark-0-start");
  const seenAr = new Set(), latin = [];
  for (let i = 0; i < 30 && seenAr.size < KINDS.length; i++) {
    const kind = await doTask(s, async (k) => {
      if (/[A-Za-z]{2,}/.test(k.text)) latin.push(k.kind + ": " + (k.text.match(/[A-Za-z]{2,}[A-Za-z ]*/) || [""])[0]);
      if (!seenAr.has(k.kind)) await shot(s, "ar-dark-" + k.kind);
    });
    if (kind) seenAr.add(kind);
  }
  const dirAr = await ev(s, `(() => { const ov = ${OPEN}; const c = ov && ov.querySelector('.card'); return c ? getComputedStyle(c).direction : ''; })()`);
  ok("…in Arabic every kind is done too, right to left, and the pad shows no English", seenAr.size === KINDS.length && dirAr === "rtl" && !latin.length,
    `${seenAr.size} kinds, direction ${dirAr}${latin.length ? ", English: " + latin.slice(0, 3).join(" | ") : ""}`);
  look = { lang: "en", theme: "light" };

  // ---- 1. "+ train" pressed twice
  await load();
  await clickIn(s, ADD);
  await openPad();
  await work(s, 1);
  ok("1. \"+ train\" pressed twice: one sample for one sample's work, not two", state.enrolls.length === 1, `${state.enrolls.length} saved`);
  await work(s, 2);
  ok("…the next tasks give the second sample", state.enrolls.length === 2, `${state.enrolls.length} saved`);
  const w0 = (state.enrolls[0] || {}).windows || [], w1 = (state.enrolls[1] || {}).windows || [];
  ok("…each is 55 windows, and the two share no movement", w0.length === 55 && w1.length === 55 && shared(w0, w1) === 0,
    `${w0.length} and ${w1.length} windows, ${(100 * shared(w0, w1)).toFixed(1)}% shared`);

  // ---- 2. closed with ×, with "Done", or covered by another popup
  await ev(s, `(() => { const ov = ${OPEN}; const x = ov && ov.querySelector('.wizx'); if (x) x.click(); return !!x; })()`);
  const n2 = state.enrolls.length;
  await work(s, n2 + 1, 6); await move(s, 1300);
  ok("2. closed with ×: nothing more is recorded or sent", state.enrolls.length === n2 && !(await wiz(s)), `${state.enrolls.length - n2} sent after closing`);
  await openPad();
  await doTask(s); await doTask(s);
  await clickIn(s, "#mdone");
  const n3 = state.enrolls.length;
  await move(s, 1300);
  ok("…closed with \"Done\": the same", state.enrolls.length === n3, `${state.enrolls.length - n3} sent after closing`);
  await openPad();
  await doTask(s); await doTask(s);
  await clickIn(s, 'button[title="Add typing samples"]');   // the typing popup takes the window
  await waitFor(s, `!(${SH}).querySelector('#cpad')`, 5000);
  const n4 = state.enrolls.length;
  await move(s, 1300);
  ok("…covered by another popup: the same", state.enrolls.length === n4, `${state.enrolls.length - n4} sent after it was covered`);

  // ---- 3. the last sample: wait for the model, then the trained state
  await load({ onFile: 7, trainingPollsLeft: 2 });
  await openPad();
  const polls0 = state.statusPolls;
  await work(s, 1);
  const trainedShown = await waitFor(s, `(${WIZ}) && (${WIZ}).title === 'Your mouse movement is trained'`, 15000);
  ok("3. the last sample: the SDK polls the status while the model is built", state.statusPolls - polls0 >= 3, `${state.statusPolls - polls0} status reads after the save`);
  ok("…and then shows the trained profile with the reset", trainedShown && !!(await wiz(s)).reset, JSON.stringify(await wiz(s)));
  const n5 = state.enrolls.length;
  await move(s, 700);
  ok("…and records nothing more", state.enrolls.length === n5, `${state.enrolls.length - n5} sent after the model was built`);

  // ---- 4. a trained profile
  await load({ enrolled: true, onFile: 8 });
  await clickIn(s, ADD);
  await waitFor(s, `!!(${WIZ})`, 5000);
  const w4 = await wiz(s);
  ok("4. trained: \"+ train\" shows the trained state and the reset, no pad", !!w4 && w4.title === "Your mouse movement is trained" && !w4.pad && w4.reset, JSON.stringify(w4));
  await move(s, 700);
  ok("…and sends nothing", state.enrolls.length === 0, `${state.enrolls.length} sent`);

  // ---- 5. the server says already_enrolled
  await load({ enrollAnswer: { __status: 409, ok: false, error: "already_enrolled" } });
  await openPad();
  await work(s, 1);
  await sleep(500);
  const w5 = await wiz(s);
  ok("5. already_enrolled from the server: the trained state shows", !!w5 && w5.title === "Your mouse movement is trained", JSON.stringify(w5));
  const n6 = state.enrolls.length;
  await move(s, 700);
  ok("…and the recorder has stopped", n6 === 1 && state.enrolls.length === n6, `${n6} then ${state.enrolls.length} sent`);

  // ---- 6. more samples for a trained profile: the passkey, then the work session's guided tasks, never the pad
  const TRAINED = "Your mouse movement is trained";
  const trainedScreen = (s2) => waitFor(s2, `(${WIZ}) && (${WIZ}).title === '${TRAINED}' && !(${WIZ}).pad`, 15000);
  await load({ enrolled: true, onFile: 8 });
  // the mouse switch of the panel (the second of the two switches): the loads above, with no profile, left it off, and
  // the SDK remembers the choice
  const MSW = `[...(${SH}).querySelectorAll('.tgl')].pop()`;
  // (on a slow machine the guard may not have started when the switch is first read: until a check is seen)
  for (let i = 0; i < 4 && state.checks === 0; i++) {
    if ((await ev(s, `(${MSW}).getAttribute('aria-checked')`)) !== "true") await ev(s, `(${MSW}).click(), true`);
    await move(s, 1300);
    await sleep(1800);
  }
  const judged = state.checks;   // the live guard checks this movement (the profile exists)
  await clickIn(s, ADD);
  await trainedScreen(s);
  const label6 = await ev(s, `(() => { const b = (${SH}).querySelector('#madd'); return b ? b.textContent : null; })()`);
  ok("6. a trained profile offers \"Add samples\" beside the reset", label6 === "Add samples", String(label6));
  await clickIn(s, "#madd");
  const tasks6 = await waitFor(s, `!!(${SH}).querySelector('#cwork[data-topup="mouse"]')`, 8000);
  ok("…pressing it asks for the passkey, opens the top-up with its step-up token, and the guided tasks come, not the pad",
    tasks6 && state.verifies === 1 && state.topUps.length === 1 && state.topUps[0] === "step-1" && state.topUpOpen && !(await ev(s, `!!(${SH}).querySelector('#cpad')`)),
    `tasks ${tasks6}, ${state.verifies} passkey, opened with ${JSON.stringify(state.topUps)}`);
  await shot(s, "en-light-topup");
  const checks6 = state.checks;
  await move(s, 1300); await sleep(1800); await move(s, 1300); await sleep(1800);
  ok("…the mouse is judged before the top-up and not while its tasks are on screen; no pad sample is sent", judged > 0 && state.checks === checks6 && state.enrolls.length === 0,
    `${judged} checks before, ${state.checks - checks6} during, ${state.enrolls.length} pad samples`);
  await clickIn(s, "#cwork .wk-later");
  const checks6c = state.checks, t6c = Date.now();
  ok("…and once they are closed the mouse is judged again", (await moveUntilChecked(s, checks6c)) > 0, `${state.checks - checks6c} checks in ${Date.now() - t6c} ms; panel: ${JSON.stringify(await ev(s, ROWS))}`);
  ok("no script error on the page in the whole run", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  if (!(e instanceof Measured)) ok("run completed", false, e.message);   // PAD_MEASURE_ONLY ends there
} finally {
  ws.close(); chrome.kill(); await sleep(400); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a lock on Windows */ }
}
console.log("screenshots: " + SHOTS);
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
