// End-to-end check of the typing carried across the pages of a tab (2026-11-29, the owner's option B), in real headless
// Chrome. Until now every page's typing started from nothing: 80 characters of that page before a check, and the packet's
// windows typed there before a verdict. Typing cannot be kept in the browser as the mouse's steps are (its events hold the
// key codes, the text in all but name), so ca-service answers each typing check with a carry it sealed, and the page keeps
// that ciphertext and nothing else, in memory and in sessionStorage for the moment of a navigation (guard.js
// SS_KS_CARRY, takeKsCarry, ksCarryOut; ca-service lib/typingCarry.js).
//
// Everything is simulated by this script: the demo app's pages at http://demo.test (the SDK in its demo mode, from the
// working copy sdk/guard.js and sdk/js/*), an organisation's pages at http://shop.test (gateway mode), and every /api/ and
// /v1/sdk/ answer. The typing check is answered as ca-service does it, in short: its carry is a real AES-GCM ciphertext,
// made here with a key of this script, of what the real one holds (the key codes of the last windows, the windows and
// characters counted); it is refused when it does not open, when a boundary changed the user's carry epoch, or when old.
// Nothing real is reached and nothing is stored. The keys are real input (Input.dispatchKeyEvent).
//   1. page A: every check takes part; its answers' carries go with the next check
//   2. what is handed over: only the token (and who, when, under which mark); no key code, no word typed, and it leaves
//      the tab's storage as soon as the next page reads it
//   3. page B: the typing row goes on from page A (its verdict, not "type 80 characters"); the first check goes out after
//      about eleven keys of page B, with page A's last carry, and its verdict is not a warm-up; later checks of page B
//      send page B's own carries; with nothing carried a page needs 80 characters first
//   4. a page that is only hidden takes the ciphertext out of the tab's storage when it is shown again, or ~16 s later
//   5. a lock: nothing handed over while locked, nor from before it after the passkey; the typing after the unlock goes on
//   6. a passkey verified in another tab of the site: this tab's next page takes nothing over
//   7. typing older than 30 s is not taken over; nor by another user; nor after a sign-out (the session ended)
//   8. the organisation turning typing off: nothing handed over
//   9. gateway mode: the same user's next page goes on; a sign-out from the SDK's window ends the carry at Continuum
//
//   node extension/scripts/e2e_headless_sdk_ks_carry.mjs        (GUARD_FILE=<path> tests another copy of guard.js)
import { spawn } from "node:child_process"; import crypto from "node:crypto"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PORT = 9395;
const CHROME = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
const GUARD = fs.readFileSync(process.env.GUARD_FILE || path.join(ROOT, "sdk", "guard.js"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const T0 = Date.now(), at = () => `[${Math.round((Date.now() - T0) / 1000)} s] `;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + at() + n + (d ? " — " + d : "")); if (!c) bad++; };
const step = (n) => console.log("        " + at() + n);

// ---- the simulated ca-service carry (lib/typingCarry.js in short): sealed with this script's key, bound to the user
const KEY = crypto.randomBytes(32);
const b64u = (b) => Buffer.from(b).toString("base64url");
function seal(uid, header, body) {
  const h = b64u(JSON.stringify(header)), iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  c.setAAD(Buffer.from(h + "|" + uid));
  const ct = Buffer.concat([c.update(JSON.stringify(body)), c.final()]);
  return `kc1.${h}.${b64u(Buffer.concat([iv, ct, c.getAuthTag()]))}`;
}
function unseal(uid, token) {
  try {
    const [v, h, x] = String(token).split("."); if (v !== "kc1") return null;
    const raw = Buffer.from(x, "base64url"), d = crypto.createDecipheriv("aes-256-gcm", KEY, raw.subarray(0, 12));
    d.setAAD(Buffer.from(h + "|" + uid)); d.setAuthTag(raw.subarray(raw.length - 16));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString());
  } catch { return null; }
}
const printable = (k) => k === 32 || (k >= 48 && k <= 90) || (k >= 96 && k <= 111) || (k >= 186 && k <= 222);
// the page's first key presses identify it, as the real carry's hash of its first steps does
const fingerprint = (downs) => crypto.createHash("sha256").update(JSON.stringify(downs.slice(0, 5).map((e) => [e.keyCode, e.timestampRelative]))).digest("base64url");

// ---- the simulated servers; each step sets them
const state = { userId: 7, gwUser: "shop-user-1", locked: false, lockNext: false, verifies: 0, ksOff: false, signedOut: false,
  epoch: {}, ks: [], issued: [], ends: 0 };
const epochOf = (uid) => state.epoch[uid] || "0";
const bump = (uid) => { state.epoch[uid] = crypto.randomBytes(6).toString("hex"); };
const LOCKED = { error: "Passkey verification required before continuing", continuousAuthLocked: true, requiresPasskeyChallenge: true };
const CONFIG = () => ({ windowSize: 50, windowStride: 10, recentWindowCount: 20, sampleWindowCount: 20, checkMinTextChars: 80, adaptiveEnabled: false,
  panel: "show", keystroke: state.ksOff ? "off" : "on", mouse: "off", onboardingMode: "eager", excludeFieldTypes: ["hidden"],
  panelLanguage: "en", panelTheme: "light", managed: ["keystroke", "mouse"] });
// The typing check, as ca-service answers it (server.js), with the windows counted from the keys sent.
function ksCheck(body, page, uid) {
  const ev = Array.isArray(body.keystrokeEvents) ? body.keystrokeEvents : [];
  const downs = ev.filter((e) => e.eventType === "keydown"), steps = Math.max(downs.length - 1, 0);
  const own = steps >= 50 ? Math.floor((steps - 50) / 10) + 1 : 0;
  const pageTyped = Math.max(Number(body.textLength) || 0, downs.filter((e) => printable(e.keyCode)).length);
  const sent = body.typingCarry ? body.typingCarry.token : undefined;
  state.ks.push({ page, uid, keys: downs.length, takesPart: !!body.typingCarry, token: sent, at: Date.now() });
  if (state.locked) return [423, LOCKED];
  if (state.ksOff) { bump(uid); return [409, { ok: false, checked: false, error: "keystroke_disabled" }]; }
  let status = body.typingCarry ? "none" : undefined, reason, carried = null;
  if (sent) {
    const o = unseal(uid, sent), same = !!o && o.fp === fingerprint(downs);
    if (!o) { status = "refused"; reason = "invalid"; }
    else if (o.ep !== epochOf(uid)) { status = "refused"; reason = "boundary"; }
    else if (Date.now() - o.iat > (same ? 300000 : 35000)) { status = "refused"; reason = "expired"; }
    else { status = "used"; carried = same ? o.base : { w: o.w, tb: o.n }; }
  }
  const tc = (token) => (body.typingCarry ? { typingCarry: { status, ...(reason ? { reason } : {}), ...(token ? { token } : {}) } } : {});
  if (pageTyped + (carried ? carried.tb : 0) < 80) return [200, { ok: true, checked: false, message: "More typed text is required", ...tc() }];
  if (carried && carried.w && Math.floor(steps / 10) < 1) return [200, { ok: true, checked: false, message: "More typing on this page", ...tc() }];
  const windows = carried && carried.w ? carried.w + Math.floor(steps / 10) : own;
  const challenge = state.lockNext; if (challenge) { state.lockNext = false; state.locked = true; bump(uid); }
  const base = carried || { w: 0, tb: 0 }, w = Math.min(windows, 20);
  const token = body.typingCarry && !challenge && windows > 0
    ? seal(uid, { v: 1, w, n: base.tb + pageTyped }, { ep: epochOf(uid), iat: Date.now(), fp: fingerprint(downs), base, w, n: base.tb + pageTyped,
      keys: downs.slice(-240).map((e) => e.keyCode) })
    : null;
  if (token) state.issued.push({ page, token });
  return [200, { ok: !challenge, checked: true, warmup: windows <= 20 && !challenge, isSuspicious: challenge, requiresPasskeyChallenge: challenge,
    scoredWindowCount: Math.min(windows, 20), modelConfidence: 0.9, typingEvaluation: { windowCount: windows, modelAvailable: true }, riskToken: "rt", ...tc(token) }];
}
function api(p, body, page) {
  const demoUid = String(state.userId);
  switch (p) {
    // ---- the demo app (demo mode)
    case "/api/auth/me": return [200, { userId: state.userId, username: "tester", passkeySetupRequired: false, passkeysRegistered: true, continuousAuthLocked: state.locked,
      typingStatus: { trained: true }, isAdmin: false }];
    case "/api/text/config": return [200, CONFIG()];
    case "/api/text/typing-status": return [200, { trained: true, training: false, sampleCount: 5, adaptiveEnabled: false }];
    case "/api/mouse/status": return [200, { enrolled: true, training: false, phase: "enrolled" }];
    case "/api/text/check": return state.signedOut ? [401, { error: "Not authenticated" }] : ksCheck(body, page, demoUid);
    case "/api/webauthn/auth/options": return [200, { challengeId: "c", challenge: "x" }];
    case "/api/webauthn/auth/complete": state.verifies++; state.locked = false; bump(demoUid); return [200, { ok: true, mouseUseSample: { offer: false } }];
    case "/api/auth/logout": bump(demoUid); state.ends++; return [200, { ok: true }];
    // ---- the gateway (an organisation's pages)
    case "/v1/sdk/onboarding": return [200, { passkey: true, keystroke: true, keystrokeTraining: false, mouse: true, mousePhase: "enrolled" }];
    case "/v1/sdk/lock/status": return [200, { locked: false }];
    case "/v1/sdk/keystroke/config": return [200, CONFIG()];
    case "/v1/sdk/keystroke/status": return [200, { trained: true, adaptiveEnabled: false }];
    case "/v1/sdk/mouse/status": return [200, { enrolled: true, training: false, phase: "enrolled" }];
    case "/v1/sdk/keystroke/check": return ksCheck(body, page, state.gwUser);
    case "/v1/sdk/keystroke/carry/end": bump(state.gwUser); state.ends++; return [200, { ok: true }];
  }
  return [200, {}];
}
const WEBAUTHN = "window.SimpleWebAuthnBrowser = { startAuthentication: async () => ({ id: 'cred', response: {} }), startRegistration: async () => ({}) };";
const session = (sub) => "x." + Buffer.from(JSON.stringify({ sub })).toString("base64url") + ".y";
const page = (host, name) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${name}</title>
  <body style="margin:0;min-height:1200px;font:15px system-ui;background:#f8fafc"><nav style="padding:16px"><a href="/a.html">a</a> · <a href="/b.html">b</a></nav>
  <main style="padding:16px"><h2>Page ${name}</h2><textarea id="ta" rows="6" cols="70"></textarea></main>
  ${host === "shop.test" ? `<script src="/guard.js" data-site-key="SK_KS" data-session="${session(state.gwUser)}" data-login-url="/login.html" data-keystroke="on" data-mouse="off"></script>`
    : `<script src="/guard.js?v=21" data-keystroke="on" data-mouse="off"></script>`}</body></html>`;
function file(host, p) {
  if (/^\/[a-h]\.html$/.test(p)) return page(host, p[1]);
  if (p === "/login.html") return "<!doctype html><title>sign in</title><p>Sign in</p>";
  if (p === "/guard.js") return GUARD;
  if (p === "/js/keystroke-tracker.js" || p === "/js/mouse-features.js" || p === "/js/guard-ar.js") return fs.readFileSync(path.join(ROOT, "sdk", p), "utf8");
  if (p === "/vendor/simplewebauthn/index.umd.min.js") return WEBAUTHN;
  return null;
}
// In every new document, before its own scripts: what the last page left (before the SDK takes it out), and every text
// the typing row shows.
const PROBE = `(() => { const T = window.__T = { ks: [] };
  try { T.ssKs = sessionStorage.getItem("continuumGuardKsCarry"); T.ssPanel = sessionStorage.getItem("continuumGuardPanel");
    T.ss = JSON.stringify(Object.fromEntries(Object.keys(sessionStorage).map((k) => [k, sessionStorage.getItem(k)])));
    T.ls = JSON.stringify(Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]))); } catch (e) {}
  const watch = () => { const h = document.getElementById("continuum-guard-host"); const r = h && h.shadowRoot; const p = r && r.querySelector(".panel");
    if (!p || T.panel != null) return !!p;
    T.panel = performance.now();
    const rec = () => { const st = r.querySelectorAll(".st"); const k = st[0] ? st[0].textContent : ""; if (T.ks[T.ks.length - 1] !== k) T.ks.push(k); };
    rec(); new MutationObserver(rec).observe(r, { subtree: true, childList: true, characterData: true, attributes: true });
    return true; };
  const mo = new MutationObserver(() => { if (watch()) mo.disconnect(); }); mo.observe(document, { childList: true, subtree: true }); })();`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-kscarry-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, "--no-first-run", "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
let v; for (let i = 0; i < 60 && !v; i++) { try { v = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(250); } }
const ws = new WebSocket(v.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 1; const pend = new Map(), handlers = [], errors = [], sessions = new Set();
ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result || { error: m.error }); pend.delete(m.id); } else if (m.method) handlers.forEach((h) => h(m)); });
const send = (method, params = {}, s) => new Promise((r) => {
  const i = id++, t = setTimeout(() => { if (pend.has(i)) { pend.delete(i); console.log("        " + at() + "no answer to " + method); r({ error: { message: "timeout " + method } }); } }, 30000);
  pend.set(i, (x) => { clearTimeout(t); r(x); }); ws.send(JSON.stringify({ id: i, method, params, sessionId: s }));
});
const ev = async (s, expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s); return r.result ? r.result.value : undefined; };
const waitFor = async (s, expr, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(s, expr)) return true; await sleep(100); } return false; };
const SH = "document.getElementById('continuum-guard-host') && document.getElementById('continuum-guard-host').shadowRoot";
const ROW = `(() => { const r = ${SH}; const st = r && r.querySelectorAll('.st'); return st && st[0] ? st[0].textContent : ''; })()`;
const ROW_CLS = `(() => { const r = ${SH}; const st = r && r.querySelectorAll('.st'); return st && st[0] ? st[0].className : ''; })()`;
const MODAL = `(() => { const r = ${SH}; const m = r && r.querySelector('.ov'); return !!m && m.style.display === 'flex'; })()`;
handlers.push((m) => {
  if (m.method === "Runtime.exceptionThrown" && sessions.has(m.sessionId)) errors.push(((m.params.exceptionDetails || {}).exception || {}).description || (m.params.exceptionDetails || {}).text);
  if (m.method !== "Fetch.requestPaused" || !sessions.has(m.sessionId)) return;
  const s = m.sessionId, { requestId, request } = m.params, url = new URL(request.url);
  const reply = (code, type, text) => send("Fetch.fulfillRequest", { requestId, responseCode: code, responseHeaders: [{ name: "Content-Type", value: type }], body: Buffer.from(text).toString("base64") }, s);
  if (url.host !== "demo.test" && url.host !== "shop.test") return reply(404, "text/plain", "");   // nothing leaves this script
  const f = file(url.host, url.pathname), ref = (request.headers && (request.headers.Referer || request.headers.referer)) || "";
  if (f != null) return reply(200, url.pathname.endsWith(".html") ? "text/html; charset=utf-8" : "application/javascript; charset=utf-8", f);
  let body = {}; try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { /* not JSON */ }
  const [code, json] = api(url.pathname, body, ref ? new URL(ref).host + new URL(ref).pathname + "#" + (pageLoads[ref] || 0) : "");
  reply(code, "application/json", JSON.stringify(json));
});
// Each visit of a page counts as its own page (the same URL visited again is another page)
const pageLoads = {};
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
let visit = "";
async function go(s, url, how = "link") {
  pageLoads[url] = (pageLoads[url] || 0) + 1; visit = new URL(url).host + new URL(url).pathname + "#" + pageLoads[url];
  if (how === "link") await ev(s, `location.href = ${JSON.stringify(url)}, true`); else await send("Page.navigate", { url }, s);
  if (!(await waitFor(s, `location.href === ${JSON.stringify(url)} && !!window.__T && window.__T.panel != null && !!window.Continuum`, 20000))) step("no panel on " + url);
  await ev(s, "window.Continuum && window.Continuum.onReady(() => { window.__ready = true; }), true");
  if (!(await waitFor(s, "window.__ready === true", 20000))) step("the guard did not start on " + url);
  await sleep(300);
  await ev(s, "document.getElementById('ta').focus(), true");
  return JSON.parse(await ev(s, "JSON.stringify(window.__T)"));
}
const TEXT = "the quick brown fox jumps over the lazy dog and keeps running far away ";
let typedAt = 0;
async function key(s, ch) {
  const code = ch === " " ? 32 : ch.toUpperCase().charCodeAt(0);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, windowsVirtualKeyCode: code }, s); await sleep(5);
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: ch, windowsVirtualKeyCode: code }, s); await sleep(5);
  typedAt = Date.now();
}
async function type(s, n, from = 0) { for (let i = 0; i < n; i++) await key(s, TEXT[(from + i) % TEXT.length]); await sleep(400); }
const checksOf = (p) => state.ks.filter((c) => c.page === p);
// One key at a time until the page sends a check: the keys it took.
async function keysToCheck(s, p, max) {
  const n0 = checksOf(p).length;
  for (let i = 1; i <= max; i++) { await key(s, TEXT[i % TEXT.length]); await sleep(60); if (checksOf(p).length > n0) return i; }
  await sleep(500);
  return checksOf(p).length > n0 ? max : null;
}
const lastIssued = (p) => (state.issued.filter((x) => x.page === p).slice(-1)[0] || {}).token;
const ssNow = (s) => ev(s, "sessionStorage.getItem('continuumGuardKsCarry')");

try {
  const s = await tab();
  const D = "http://demo.test";

  // ---- 1. page A
  step("1. page A");
  let T = await go(s, D + "/a.html", "navigate");
  const A = visit;
  await type(s, 270);
  const cA = checksOf(A);
  ok("1. page A: every typing check takes part in the carry, and each answer's carry goes with the next check", cA.length >= 15 && cA.every((c) => c.takesPart)
    && cA[0].token === null && cA.slice(1).every((c, i) => c.token === state.issued.filter((x) => x.page === A)[i].token),
    `${cA.length} checks; tokens sent ${cA.filter((c) => c.token).length}`);
  // between two checks the row reads "analyzing…" in the colour of the verdict that stands
  ok("…its row ends on a verdict (a full packet), not a warm-up", (await ev(s, ROW_CLS)) === "st ok", `${await ev(s, ROW)} (${await ev(s, ROW_CLS)})`);
  const tokenA = lastIssued(A);

  // ---- 2. what is handed over
  step("2. what is handed over");
  T = await go(s, D + "/b.html");
  const B = visit;
  const rec = JSON.parse(T.ssKs || "null");
  ok("2. handed over: the token of page A's last answer, with who, when and under which mark; nothing else", !!rec && rec.token === tokenA
    && JSON.stringify(Object.keys(rec).sort()) === JSON.stringify(["at", "epoch", "last", "token", "uid", "v"]), rec ? Object.keys(rec).join(",") : "nothing");
  const hdr = rec ? JSON.parse(Buffer.from(rec.token.split(".")[1], "base64url").toString()) : null;
  ok("…its readable part is two counts (the windows to go on from, the characters typed)", !!hdr && JSON.stringify(Object.keys(hdr).sort()) === '["n","v","w"]' && hdr.w === 20,
    JSON.stringify(hdr));
  const typedCodes = TEXT.split("").slice(0, 12).map((ch) => (ch === " " ? 32 : ch.toUpperCase().charCodeAt(0))).join(",");
  const stored = (T.ss || "") + (T.ls || "");
  ok("…and nothing typed in the tab's storage: no word, no key code, no event", !/quick|brown|lazy|keyCode|keydown|timestampRelative/.test(stored) && !stored.includes(typedCodes),
    stored.slice(0, 120));
  const inside = unseal("7", rec && rec.token);
  ok("…the key codes are inside the ciphertext only (it opens with the server's key, for this user only)", !!inside && inside.keys.length > 0 && inside.keys.every(Number.isInteger)
    && unseal("8", rec.token) === null, inside ? `${inside.keys.length} key codes sealed` : "does not open");
  ok("…and it leaves the tab's storage as soon as the next page reads it", (await ssNow(s)) == null);

  // ---- 3. page B goes on
  step("3. page B");
  ok("3. page B: the typing row goes on from page A's verdict (no 'type 80 characters')", T.ks.length > 0 && !T.ks.some((x) => /characters/.test(x)) && /verified/.test(T.ks[T.ks.length - 1]),
    JSON.stringify(T.ks));
  const k1 = await keysToCheck(s, B, 40);
  const b1 = checksOf(B)[0] || {};
  ok("…its first check goes out after about eleven keys of its own (80 characters with nothing carried)", k1 != null && k1 >= 10 && k1 <= 13, `${k1} keys`);
  ok("…with page A's last carry", b1.token === tokenA);
  await sleep(300);
  ok("…and its verdict goes on from page A's packet: no new warm-up", /verified/.test(await ev(s, ROW)), await ev(s, ROW));
  await type(s, 40, 3);
  const later = checksOf(B).slice(1);
  ok("…its later checks send its own carries", later.length >= 3 && later.every((c) => c.token && c.token !== tokenA && state.issued.some((x) => x.page === B && x.token === c.token)),
    `${later.length} later checks`);

  // ---- 4. a page that is only hidden
  step("4. a page only hidden");
  const s2 = await tab();
  await send("Page.navigate", { url: "about:blank" }, s2);
  await send("Page.bringToFront", {}, s2);
  await sleep(800);
  const hidden = await ssNow(s);
  await send("Page.bringToFront", {}, s);
  await sleep(500);
  ok("4. hidden, the page leaves its carry for a next page; shown again, it takes it out of the tab's storage", !!hidden && (await ssNow(s)) == null,
    `hidden: ${hidden ? "stored" : "none"}, shown: ${(await ssNow(s)) ? "still stored" : "gone"}`);
  await send("Page.bringToFront", {}, s2);
  await sleep(800);
  const hidden2 = await ssNow(s);
  await sleep(16700);
  const after = await ssNow(s);
  await send("Page.bringToFront", {}, s);
  ok("…and left hidden, it takes it out after about 16 s", !!hidden2 && after == null, `hidden: ${hidden2 ? "stored" : "none"}; 17.5 s later: ${after ? "still stored" : "gone"}`);
  sessions.delete(s2); await send("Target.closeTarget", { targetId: targetOf[s2] });

  // ---- 5. a lock
  step("5. a lock");
  await type(s, 12, 5);   // a fresh carry from page B
  state.lockNext = true;
  await type(s, 12, 9);
  ok("5. a lock on page B (its check asks for the passkey): the prompt", await waitFor(s, MODAL, 6000));
  T = await go(s, D + "/c.html");
  const C = visit;
  ok("…the page left while locked handed no typing over", T.ssKs == null, String(T.ssKs).slice(0, 60));
  ok("…the next page opens locked, with the prompt", await waitFor(s, MODAL, 5000));
  await ev(s, `(${SH}).querySelector('.ov .b').click(), true`);
  await waitFor(s, `!(${MODAL})`, 6000); await sleep(500);
  await ev(s, "document.getElementById('ta').focus(), true");
  const kC = await keysToCheck(s, C, 120);
  ok("…after the passkey the typing starts from nothing: no check before 80 characters", kC != null && kC >= 79 && checksOf(C)[0].token === null, `${kC} keys; token ${checksOf(C)[0] && checksOf(C)[0].token}`);
  await type(s, 60, 2);
  const tokenC = lastIssued(C);
  T = await go(s, D + "/d.html");
  const Dp = visit;
  const kD = await keysToCheck(s, Dp, 40);
  ok("…and the typing after the unlock goes on to the next page", kD != null && kD <= 13 && checksOf(Dp)[0].token === tokenC, `${kD} keys`);

  // ---- 6. a passkey verified in another tab
  step("6. another tab");
  await type(s, 20, 4);
  const s3 = await tab();
  await go(s3, D + "/e.html", "navigate");
  await ev(s3, "window.Continuum.requireStepUp('keystroke'), true");
  const locked3 = await waitFor(s3, MODAL, 4000);
  await ev(s3, `(${SH}).querySelector('.ov .b').click(), true`);
  const unlocked3 = await waitFor(s3, `!(${MODAL})`, 6000);
  sessions.delete(s3); await send("Target.closeTarget", { targetId: targetOf[s3] });
  await send("Page.bringToFront", {}, s);
  T = await go(s, D + "/f.html");
  ok("6. a passkey verified in another tab of the site: this tab's next page takes no typing over", locked3 && unlocked3 && T.ssKs == null && T.ks.some((x) => /80 characters/.test(x)),
    `other tab locked ${locked3}, unlocked ${unlocked3}; handed over ${T.ssKs ? "a carry" : "nothing"}; ${JSON.stringify(T.ks)}`);

  // ---- 7. what is not taken over
  step("7. what is not taken over");
  await type(s, 100, 1);
  await sleep(31000);   // no key for longer than KS_CARRY_IDLE_MS (30 s)
  T = await go(s, D + "/g.html");
  ok("7. typing more than 30 s old is not taken over", T.ssKs == null && T.ks.some((x) => /80 characters/.test(x)), `${T.ssKs ? "handed over" : "nothing handed over"}; ${JSON.stringify(T.ks)}`);
  await type(s, 100, 1);
  state.userId = 8;
  T = await go(s, D + "/h.html");
  ok("…nor by another user", !!T.ssKs && T.ks.some((x) => /80 characters/.test(x)) && (await ssNow(s)) == null, `${T.ssKs ? "a carry was left" : "nothing left"}; ${JSON.stringify(T.ks)}`);
  await type(s, 100, 1);
  state.signedOut = true;
  await type(s, 12, 3);
  ok("…the session ended (the app answers 401): the sign-in prompt", await waitFor(s, MODAL, 5000));
  T = await go(s, D + "/a.html");
  state.signedOut = false; state.userId = 7;
  ok("…and a page left signed out hands nothing over", T.ssKs == null);

  // ---- 8. typing turned off by the organisation
  step("8. typing turned off");
  T = await go(s, D + "/b.html");
  await type(s, 100, 2);
  state.ksOff = true;
  await type(s, 12, 4);
  await sleep(500);
  const offRow = await ev(s, ROW);
  T = await go(s, D + "/c.html");
  state.ksOff = false;
  ok("8. the organisation turns typing off: the page stops, and hands nothing over", /off for this site/.test(offRow) && T.ssKs == null, `${offRow}; ${T.ssKs ? "handed over" : "nothing"}`);

  // ---- 9. gateway mode
  step("9. gateway mode");
  const G = "http://shop.test";
  T = await go(s, G + "/a.html", "navigate");
  const GA = visit;
  await type(s, 270);
  const tokenG = lastIssued(GA);
  T = await go(s, G + "/b.html");
  const GB = visit;
  const kG = await keysToCheck(s, GB, 40);
  ok("9. gateway mode: the same user's next page goes on after a few keys, with the last page's carry", !!tokenG && kG != null && kG <= 13 && checksOf(GB)[0].token === tokenG
    && /verified/.test(await ev(s, ROW)), `${kG} keys; ${await ev(s, ROW)}`);
  await type(s, 20, 3);
  const ends0 = state.ends;
  await ev(s, "window.Continuum.requireStepUp('keystroke'), true");
  await waitFor(s, MODAL, 4000);
  await ev(s, `(${SH}).querySelector('.ov .wizx').click(), true`);   // the × signs the user out (data-login-url)
  await waitFor(s, "location.pathname === '/login.html'", 6000);
  await sleep(500);
  ok("…a sign-out from the SDK's window ends the carry at Continuum, and hands nothing over", state.ends === ends0 + 1 && (await ssNow(s)) == null,
    `${state.ends - ends0} end(s)`);

  ok("no script error on any page", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  ok("run completed", false, e && e.stack);
} finally {
  ws.close(); chrome.kill(); await sleep(400); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a lock on Windows */ }
}
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
