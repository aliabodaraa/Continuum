// The worker and the mouse samples of ordinary use (2026-11-27). Half of a first mouse enrolment is collected by the
// server from this extension's mouse checks under MOUSE_ENROL_FROM=use; each answer says how far that is. A trained
// profile's top-up was collected so from 27 to 30 Nov; since then its samples are the SDK's guided tasks behind the
// passkey, and the worker shows nothing of it. background.js runs in a plain script context with a stand-in for the
// chrome API and a simulated gateway (no network, no browser):
//   1. a check answered "learning": that is the enrolment going on, not a missing profile; the pages hear of a new
//      sample, not of every check; the popup's status has it; a restarted worker still knows
//   2. the samples are ready: the pages are asked to request the passkey; "Later" silences them for ten minutes, on
//      every page and across a restart, while the popup still says so; the request's button opens the enrolment page
//   3. a lock: the count starts again from nothing (the server drops what was collected) and no page asks meanwhile
//   4. confirmed: "training" is the model being built; the first scored answer ends it and the onboarding is read again
//   5. a top-up open on the server (the SDK's tasks, 2026-11-30): scored answers that carry it show nothing of it, the
//      pages are never asked for the passkey, and a top-up noted by an older version is dropped at a restart
//   6. the onboarding answer: "use" starts the state without a check, "pad" ends it (a reset elsewhere)
//   7. a sign-in that ends with the mouse still learning opens no enrolment page; with the pad missing, or the samples
//      waiting for the passkey, it does
//   8. "Add samples" on the gateway's page no longer touches the pages' buffers (cg:topup-open is gone), from any page
//   9. a plain "no model" answer (the pad is still to be done) is a missing profile, as before
//  10. a console change: an answer made with another version of the organisation's settings makes the worker read them
//      again at once, and the pages get what changed (language, colours, a channel turned off)
//
//   node extension/scripts/unit_worker_mouse_use.mjs
import fs from "node:fs"; import path from "node:path"; import vm from "node:vm";
import { fileURLToPath } from "node:url";
const EXT = process.env.EXT_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
let bad = 0;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + n + (d ? " — " + d : "")); if (!c) bad++; };
// the sign-in's SHA-256 (WebCrypto) answers on another thread, later than any number of ticks: some real time too
const settle = async () => { for (let k = 0; k < 3; k++) { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 20)); } };

const GW = "http://gw.test", SITE = "http://site.test";
const ACCOUNT = { gateway: GW, siteKey: "SK", kind: "personal", label: "test", userId: 78, refreshToken: "rt", onboarding: { passkey: true, keystroke: true, mouse: true } };
const USER = ["personal", GW, "SK", 78].join("|");
const locked = () => ({ cg_account: ACCOUNT, cg_buffer_epoch: "bSAVED",
  cg_progress: { user: USER, locked: true, lockReason: "mouse", lockPasted: false, probation: false, verdict: null, mouseVerdict: null, at: Date.now() } });
const SESSION_OK = { token: "session-token", userId: 78 };
const DEAD = { status: 401, body: { error: "invalid_refresh_token" } };
const token = (userId, refreshToken) => ({ token: "t" + userId, refreshToken, userId, siteKey: "SK", kind: "personal", tenantName: "Personal", label: "u" + userId,
  onboarding: { passkey: true, keystroke: true, mouse: true } });

// A worker just started, with its saved state read. route: path -> answer, or { status, body }, or a function of the body.
async function start(store, route = {}, opts = {}) {
  const listeners = {}, reads = [], sent = [], opened = [], removed = [], focused = [], injected = [], calls = [], later = [];
  const session = opts.session || {};
  const tabs = new Map([[1, { id: 1, url: SITE + "/", windowId: 1 }]]);
  let nextId = 100;
  const copy = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));
  const pick = (src, keys) => { const out = {}; for (const k of [].concat(keys)) if (k in src) out[k] = copy(src[k]); return out; };
  const on = (name) => ({ addListener: (fn) => { (listeners[name] = listeners[name] || []).push(fn); } });
  const newWindow = (url) => { const w = nextId++, t = nextId++; tabs.set(t, { id: t, url, windowId: w }); opened.push(url); return { id: w, tabs: [{ id: t, windowId: w, url }] }; };
  const chrome = {
    runtime: { id: "ext", getURL: (p) => "chrome-extension://ext/" + (p || ""), onMessage: on("message"), onInstalled: on("installed"), onStartup: on("startup"), openOptionsPage() {} },
    storage: {
      local: { get(keys, cb) { const snap = pick(store, keys); reads.push(() => cb(snap)); },
        // opts.changes: a write is followed by the change event, as in Chrome (the worker follows its own writes that way)
        set(o, cb) {
          const changes = {};
          for (const k of Object.keys(o)) if (JSON.stringify(store[k]) !== JSON.stringify(o[k])) changes[k] = { oldValue: copy(store[k]), newValue: copy(o[k]) };
          Object.assign(store, copy(o));
          if (opts.changes && Object.keys(changes).length) (listeners.changed || []).forEach((fn) => fn(changes, "local"));
          if (cb) cb();
        },
        remove(k, cb) { for (const x of [].concat(k)) delete store[x]; if (cb) cb(); } },
      session: { get(k, cb) { const out = pick(session, k); if (cb) cb(out); return Promise.resolve(out); },
        set(o) { Object.assign(session, copy(o)); return Promise.resolve(); }, remove(k) { for (const x of [].concat(k)) delete session[x]; return Promise.resolve(); } },
      onChanged: on("changed"),
    },
    tabs: { query(q, cb) { cb([...tabs.values()].map(copy)); }, sendMessage(id, msg, cb) { sent.push(copy(msg)); if (cb) cb(); },
      create(o, cb) { const w = newWindow(o.url); if (cb) cb(w.tabs[0]); }, remove(id, cb) { removed.push(id); tabs.delete(id); if (cb) cb(); },
      get(id, cb) { cb(tabs.has(id) ? copy(tabs.get(id)) : undefined); },
      onRemoved: on("tabRemoved"), onActivated: on("tabActivated"), onUpdated: on("tabUpdated") },
    // opts.slowWindows: the window's callback comes only when the test says so (a second click while it is being opened)
    windows: { create(o, cb) { const w = newWindow(o.url); if (opts.slowWindows) later.push(() => cb && cb(w)); else if (cb) cb(w); },
      update(id, o, cb) { if (o && o.focused) focused.push(id); if (cb) cb(); } },
    alarms: { create() {}, clear() {}, onAlarm: on("alarm") },
    commands: { onCommand: on("command") },
    action: { setIcon() {}, setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
    scripting: { executeScript(o, cb) { injected.push(o.files); if (cb) cb(); } },
  };
  const fetchStub = async (url, o) => {
    const u = new URL(String(url)); let body = {}; try { body = o && o.body ? JSON.parse(o.body) : {}; } catch { /* not JSON */ }
    calls.push({ path: u.pathname, body });
    const h = route[u.pathname], out = typeof h === "function" ? h(body) : h;
    if (!out) throw new Error("no network in this test: " + u.pathname);
    const status = out.status || 200, data = out.status ? out.body : out;
    const res = { ok: status < 400, status, json: async () => copy(data) };
    res.clone = () => res;
    return res;
  };
  const ctx = vm.createContext({ chrome, console, URL, TextEncoder, crypto: globalThis.crypto, btoa, fetch: fetchStub,
    setTimeout: () => 0, clearTimeout() {} });
  vm.runInContext(SRC, ctx, { filename: "background.js" });
  reads.splice(0).forEach((f) => f());
  await settle();
  const message = async (msg, sender) => {
    let got; const ret = listeners.message[0](msg, sender || { tab: { id: 1, url: SITE + "/" }, url: SITE + "/" }, (v) => { got = v; });
    await settle();
    return { ret, got };
  };
  const W = (expr) => vm.runInContext(expr, ctx);
  return { ctx, W, store, session, listeners, message, sent, opened, removed, focused, injected, calls, later, tabs };
}
const types = (w) => w.sent.map((m) => m.type);
const doneFrom = (tabId) => ({ url: GW + "/connect.html?mode=done", tab: { id: tabId } });
const linkTab = (w) => w.session.cg_link_pending && w.session.cg_link_pending.tabId;

const LEARNING = { passkey: true, keystroke: true, mouse: false, mousePhase: "use", mouseUse: { added: 0, needed: 4 } };
const account = (onboarding) => ({ ...ACCOUNT, onboarding });
const fresh = (onboarding) => ({ cg_account: account(onboarding), cg_buffer_epoch: "bSAVED" });
const learning = (added, pending, phase = "use") => ({ ok: true, checked: false, enrolled: false, learning: true, phase,
  use: { added, needed: 4, pendingWindows: pending, sampleWindows: 55 } });
const scored = (topUp) => ({ ok: true, checked: true, warmup: false, isSuspicious: false, requiresPasskeyChallenge: false, windowCount: 60, lowWindows: 2, bufferMax: 60, lockAt: 33, meanScore: 0.8,
  ...(topUp ? { topUp } : {}) });
const check = (w) => w.message({ type: "cg:check", channel: "mouse", sessionId: "s1", clientTs: 1, bufferEpoch: w.W("bufferEpoch"), body: { windows: [] }, windowKeys: [] });
const status = (w) => JSON.parse(w.W("JSON.stringify(statusObj(null))"));
const uses = (w) => w.sent.filter((m) => m.type === "cg:mouse-use");

// ---- 1. a check answered "learning"
{
  let answer = learning(0, 20);
  const w = await start(fresh(LEARNING), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/onboarding": LEARNING, "/v1/sdk/keystroke/config": {} });
  w.sent.length = 0;
  await check(w);
  let st = status(w);
  ok("1. a check answered \"learning\": the enrolment going on, not a missing profile", st.notEnrolled === null && !!st.mouseUse && st.mouseUse.kind === "enrol" && st.mouseUse.added === 0
    && st.mouseUse.needed === 4 && st.mouseUse.ready === false && st.mouseUse.ask === false && st.mouseVerdict === null, JSON.stringify(st.mouseUse));
  const told0 = uses(w).length;
  answer = learning(0, 40); await check(w);
  ok("…a check that brings no new sample tells the pages nothing, and the count toward the next one is kept", uses(w).length === told0 && status(w).mouseUse.pending === 40, `${uses(w).length - told0} messages, pending ${status(w).mouseUse.pending}`);
  answer = learning(1, 5); await check(w);
  st = status(w);
  ok("…a new sample tells them", uses(w).length === told0 + 1 && st.mouseUse.added === 1 && uses(w).pop().mouseUse.added === 1, JSON.stringify(uses(w).pop()));
  ok("…the toolbar's mouse bar says how far it is", /learning from your use 1\/4/.test(w.W("barState('mouse', 1).text")) && w.W("barState('mouse', 1).frac") > 0.25, w.W("barState('mouse', 1).text"));
  ok("…and it is kept for a restarted worker", !!w.store.cg_progress && !!w.store.cg_progress.mouseUse && w.store.cg_progress.mouseUse.added === 1);
  const w2 = await start(w.store, { "/v1/sdk/session": SESSION_OK });
  const hello = await w2.message({ type: "cg:hello", origin: SITE });
  ok("…which says so to a page that asks", !!hello.got && !!hello.got.mouseUse && hello.got.mouseUse.added === 1 && hello.got.mouseUse.ask === false, JSON.stringify(hello.got && hello.got.mouseUse));
}
// ---- 2. the samples are ready
{
  let answer = learning(3, 50);
  const w = await start(fresh(LEARNING), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/onboarding": LEARNING, "/v1/sdk/keystroke/config": {} });
  await check(w);
  w.sent.length = 0;
  answer = learning(4, 0, "confirm"); await check(w);
  const told = uses(w).pop();
  ok("2. the samples are ready: every page is asked to request the passkey", !!told && told.mouseUse.ready === true && told.mouseUse.ask === true && told.mouseUse.kind === "enrol", JSON.stringify(told));
  ok("…the toolbar says so", /confirm with your passkey/.test(w.W("barState('mouse', 1).text")) && w.store.cg_account.onboarding.mousePhase === "confirm", w.W("barState('mouse', 1).text"));
  w.sent.length = 0;
  await w.message({ type: "cg:mouse-use-later" });
  const later = uses(w).pop(), st = status(w);
  ok("…\"Later\" silences the request on every page, and the popup still says the samples wait", !!later && later.mouseUse.ask === false && later.mouseUse.ready === true && st.mouseUse.ready === true && st.mouseUse.ask === false,
    JSON.stringify(later));
  const w2 = await start(w.store, { "/v1/sdk/session": SESSION_OK });
  const hello = await w2.message({ type: "cg:hello", origin: SITE });
  ok("…also for a restarted worker and a page opened meanwhile", !!hello.got.mouseUse && hello.got.mouseUse.ready === true && hello.got.mouseUse.ask === false, JSON.stringify(hello.got.mouseUse));
  w2.W("useSnoozeUntil = Date.now() - 1");
  ok("…ten minutes later the pages ask again", (await w2.message({ type: "cg:hello", origin: SITE })).got.mouseUse.ask === true);
  const opened = w2.opened.length;
  const go = await w2.message({ type: "cg:open-enrol" });
  ok("…and the request's button opens the gateway's enrolment page", go.got && go.got.ok === true && w2.opened.length === opened + 1 && w2.opened[opened].startsWith(GW + "/connect.html?mode=enrol"),
    w2.opened.slice(opened).map((u) => u.split("#")[0]).join(" | "));
}
// ---- 3. a lock
{
  let answer = learning(2, 30);
  const w = await start(fresh(LEARNING), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/onboarding": LEARNING, "/v1/sdk/keystroke/config": {} });
  await check(w);
  w.sent.length = 0;
  w.W("engageLock('keystroke')");
  const told = uses(w).pop(), st = status(w);
  ok("3. a lock: the count starts again from nothing, and the pages are told", st.locked === true && st.mouseUse.added === 0 && st.mouseUse.pending === 0 && !!told && told.mouseUse.added === 0 && told.mouseUse.ask === false,
    JSON.stringify(st.mouseUse));
  // the same when the samples were all waiting: nothing to confirm after a lock
  const v = await start(fresh(LEARNING), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": learning(4, 0, "confirm"), "/v1/sdk/onboarding": LEARNING, "/v1/sdk/keystroke/config": {} });
  await check(v);
  v.W("engageLock('keystroke')");
  ok("…samples that were waiting are gone too: no page asks for the passkey for them", status(v).mouseUse.ready === false && status(v).mouseUse.ask === false && status(v).mouseUse.added === 0, JSON.stringify(status(v).mouseUse));
}
// ---- 4. confirmed: the model is being built, then it answers
{
  let answer = { status: 422, body: { ok: false, error: "No mouse model — enroll first.", enrolled: false, phase: "training" } };
  const ENROLLED = { passkey: true, keystroke: true, mouse: true, mousePhase: "enrolled" };
  const store = fresh({ passkey: true, keystroke: true, mouse: false, mousePhase: "confirm" });
  const w = await start(store, { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/keystroke/config": {},
    "/v1/sdk/onboarding": { passkey: true, keystroke: true, mouse: false, mousePhase: "training" } });
  await check(w);
  let st = status(w);
  ok("4. confirmed: \"training\" is the model being built, not a missing profile", st.notEnrolled === null && !!st.mouseUse && st.mouseUse.building === true && st.mouseUse.ask === false
    && /building your model/.test(w.W("barState('mouse', 1).text")), JSON.stringify(st.mouseUse));
  ok("…and the onboarding is asked, which says when the model is there", w.calls.some((c) => c.path === "/v1/sdk/onboarding"));
  const v = await start(fresh(LEARNING), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/onboarding": ENROLLED, "/v1/sdk/keystroke/config": {} });
  answer = learning(4, 0, "confirm"); await check(v);
  const before = v.calls.filter((c) => c.path === "/v1/sdk/onboarding").length;
  answer = scored(); await check(v);
  st = status(v);
  ok("…the first scored answer ends it: a verdict, no request left, and the onboarding read again", st.mouseUse === null && !!st.mouseVerdict && st.mouseVerdict.status === "genuine"
    && v.calls.filter((c) => c.path === "/v1/sdk/onboarding").length > before && uses(v).pop().mouseUse === null, JSON.stringify(st.mouseVerdict));
  ok("…and the account is noted as enrolled", v.store.cg_account.onboarding.mouse === true && v.store.cg_account.onboarding.mousePhase === "enrolled", JSON.stringify(v.store.cg_account.onboarding));
}
// ---- 5. a top-up open on the server: the SDK's guided tasks (2026-11-30), nothing the worker shows
{
  const ENROLLED = { passkey: true, keystroke: true, mouse: true, mousePhase: "enrolled" };
  const until = Date.now() + 3600000;
  let answer = scored({ open: true, until, added: 1, needed: 4, ready: false, mode: "work" });
  const w = await start(fresh(ENROLLED), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/onboarding": ENROLLED, "/v1/sdk/keystroke/config": {} });
  w.sent.length = 0;
  await check(w);
  let st = status(w);
  ok("5. a top-up open on the server (the SDK's tasks): a scored answer that carries it shows the verdict and nothing of the top-up", !!st.mouseVerdict && st.mouseVerdict.status === "genuine"
    && st.mouseUse === null && uses(w).length === 0 && /it's you/.test(w.W("barState('mouse', 1).text")), `${JSON.stringify(st.mouseUse)}; bar ${w.W("barState('mouse', 1).text")}`);
  answer = scored({ open: true, until, added: 4, needed: 4, ready: true, mode: "work" }); await check(w);
  st = status(w);
  ok("…its four ready: no page is asked for the passkey, the icon has no mark (they are confirmed in the tasks' own window)", st.mouseUse === null && uses(w).length === 0
    && !w.W("JSON.stringify(mouseUseInfo())").includes("topup"), JSON.stringify(st.mouseUse));
  // a top-up noted by a version from before 2026-11-30, kept in cg_progress: dropped at the restart
  const stored = { ...w.store, cg_progress: { ...(w.store.cg_progress || {}), user: USER, mouseUse: { kind: "topup", added: 4, needed: 4, pending: 0, per: 55, ready: true, building: false, at: Date.now() } } };
  const v = await start(stored, { "/v1/sdk/session": SESSION_OK, "/v1/sdk/onboarding": ENROLLED, "/v1/sdk/keystroke/config": {} });
  ok("…and a top-up an older version noted is dropped when the worker starts again", status(v).mouseUse === null, JSON.stringify(status(v).mouseUse));
  const kept = { ...w.store, cg_progress: { ...(w.store.cg_progress || {}), user: USER, mouseUse: { kind: "enrol", added: 2, needed: 4, pending: 0, per: 55, ready: false, building: false, at: Date.now() } } };
  const k = await start(kept, { "/v1/sdk/session": SESSION_OK, "/v1/sdk/onboarding": LEARNING, "/v1/sdk/keystroke/config": {} });
  ok("…while a first enrolment's is kept, as before", !!status(k).mouseUse && status(k).mouseUse.kind === "enrol" && status(k).mouseUse.added === 2, JSON.stringify(status(k).mouseUse));
}
// ---- 6. the onboarding answer
{
  const w = await start(fresh({ passkey: true, keystroke: true, mouse: false, mousePhase: "pad" }), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/keystroke/config": {},
    "/v1/sdk/onboarding": { passkey: true, keystroke: true, mouse: false, mousePhase: "use", mouseUse: { added: 2, needed: 4 } } });
  // the gateway's enrolment page says the pad is done
  await w.message({ type: "cg:enrolled" }, { url: GW + "/connect.html?mode=enrol", tab: { id: 7 } });
  let st = status(w);
  ok("6. the onboarding answer \"use\" (the pad just done on the gateway's page) starts the state without a check", !!st.mouseUse && st.mouseUse.kind === "enrol" && st.mouseUse.added === 2
    && w.store.cg_account.onboarding.mousePhase === "use" && st.notEnrolled === null, JSON.stringify(st.mouseUse));
  const v = await start(w.store, { "/v1/sdk/session": SESSION_OK, "/v1/sdk/keystroke/config": {}, "/v1/sdk/onboarding": { passkey: true, keystroke: true, mouse: false, mousePhase: "pad" } });
  v.W("refreshOnboarding()");
  await settle();
  ok("…and \"pad\" ends it (the profile was reset elsewhere)", status(v).mouseUse === null && v.store.cg_account.onboarding.mousePhase === "pad");
  const s = await start({ cg_study: { on: true, gateway: GW, siteKey: "SK_STUDY", participant: "P01", condition: "genuine", client: "extension-study", showVerdict: false }, cg_buffer_epoch: "bSAVED" },
    { "/v1/sdk/session": { token: "t", userId: 5 }, "/v1/sdk/mouse/check": learning(4, 0, "confirm") });
  await check(s);
  ok("…the study: its participant's samples are followed from the checks' answers alike", !!status(s).mouseUse && status(s).mouseUse.ask === true, JSON.stringify(status(s).mouseUse));
  const opened = s.opened.length;
  await s.message({ type: "cg:open-enrol" });
  ok("…and the request's button opens the study's own page", s.opened.length === opened + 1 && s.opened[opened].startsWith(GW + "/study.html?mode=enrol"), s.opened.slice(opened).join(" | "));
}
// ---- 7. the end of a sign-in
{
  const signIn = async (onboarding) => {
    const w = await start({}, { "/v1/link/token": { ...token(78, "rt2"), onboarding }, "/v1/sdk/session": SESSION_OK, "/v1/sdk/onboarding": onboarding, "/v1/sdk/keystroke/config": {} });
    await w.message({ type: "cg:sign-in", gateway: GW, siteKey: "SK" });
    await w.message({ type: "cg:link-code", link: "L", code: "C" }, doneFrom(linkTab(w)));
    return w.opened.filter((u) => u.startsWith(GW + "/connect.html?mode=enrol")).length;
  };
  const use = await signIn({ passkey: true, keystroke: true, mouse: false, mousePhase: "use", mouseUse: { added: 1, needed: 4 } });
  const pad = await signIn({ passkey: true, keystroke: true, mouse: false, mousePhase: "pad" });
  const confirm = await signIn({ passkey: true, keystroke: true, mouse: false, mousePhase: "confirm", mouseUse: { added: 4, needed: 4 } });
  const old = await signIn({ passkey: true, keystroke: true, mouse: false });
  const done = await signIn({ passkey: true, keystroke: true, mouse: true, mousePhase: "enrolled" });
  ok("7. a sign-in that ends with the mouse still learning opens no enrolment page", use === 0, `${use} opened`);
  ok("…with the pad missing, or the samples waiting for the passkey, it does (a server from before the phases: as before)", pad === 1 && confirm === 1 && old === 1 && done === 0,
    `pad ${pad}, confirm ${confirm}, no phase ${old}, enrolled ${done}`);
}
// ---- 8. "Add samples" on the gateway's page: the top-up's samples are the SDK's tasks, so the pages keep their buffers
{
  const ENROLLED = { passkey: true, keystroke: true, mouse: true, mousePhase: "enrolled" };
  const w = await start(fresh(ENROLLED), { "/v1/sdk/session": SESSION_OK });
  const epoch = w.W("bufferEpoch");
  w.sent.length = 0;
  await w.message({ type: "cg:topup-open" });   // from a website's page
  ok("8. a website's page cannot make the pages drop their buffers", w.W("bufferEpoch") === epoch && !types(w).includes("cg:reset"));
  await w.message({ type: "cg:topup-open" }, { url: GW + "/connect.html?mode=enrol", tab: { id: 7 } });
  ok("…nor the gateway's page any more: the message is gone with the top-up from ordinary use", w.W("bufferEpoch") === epoch && !types(w).includes("cg:reset"), types(w).join(", "));
}
// ---- 9. a plain "no model" answer
{
  const PAD = { passkey: true, keystroke: true, mouse: false, mousePhase: "pad" };
  let answer = learning(1, 0);
  const w = await start(fresh(LEARNING), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/onboarding": PAD, "/v1/sdk/keystroke/config": {} });
  await check(w);
  answer = { status: 422, body: { ok: false, error: "No mouse model — enroll first.", enrolled: false, phase: "pad" } };
  await check(w);
  const st = status(w);
  ok("9. a plain \"no model\" answer (the pad is to be done again): a missing profile, as before, and the collection's state is gone", st.notEnrolled === "mouse" && st.mouseUse === null, `${st.notEnrolled}, ${JSON.stringify(st.mouseUse)}`);
}
// ---- 10. a console change reaches the worker at the next check (2026-11-29: "a change in the console should show
//      everywhere at once")
{
  const ENROLLED = { passkey: true, keystroke: true, mouse: true, mousePhase: "enrolled" };
  let cfg = { mouse: "on", keystroke: "on", panelLanguage: "auto", panelTheme: "auto", settingsVersion: "v1" };
  let answer = { ...scored(), settingsVersion: "v1" };
  const w = await start(fresh(ENROLLED), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/mouse/check": () => answer, "/v1/sdk/onboarding": ENROLLED,
    "/v1/sdk/keystroke/config": () => cfg });
  const reads = () => w.calls.filter((c) => c.path === "/v1/sdk/keystroke/config").length;
  w.W("orgConfigAt = 0");   // the last read long ago
  await check(w);
  const r1 = reads();
  ok("10. a started worker reads the settings at the first answer that carries their version", r1 >= 1 && w.W("orgVersion") === "v1", `${r1} reads, version ${w.W("orgVersion")}`);
  w.W("orgConfigAt = 0");
  await check(w);
  ok("…the same version: not read again", reads() === r1, `${reads() - r1} more`);
  cfg = { ...cfg, panelLanguage: "ar", panelTheme: "dark", settingsVersion: "v2" };
  answer = { ...scored(), settingsVersion: "v2" };
  w.sent.length = 0;
  w.W("orgConfigAt = 0");
  await check(w);
  const conf = w.sent.filter((m) => m.type === "cg:config").pop();
  ok("…another version: read again at once, and the pages get the new language and colours", reads() === r1 + 1 && w.W("orgVersion") === "v2" && !!conf && conf.look.lang === "ar" && conf.look.theme === "dark",
    `${reads() - r1} more, look ${JSON.stringify(conf && conf.look)}`);
  cfg = { ...cfg, keystroke: "off", settingsVersion: "v3" };
  answer = { ...scored(), settingsVersion: "v3" };
  w.sent.length = 0;
  w.W("orgConfigAt = 0");
  await check(w);
  const conf3 = w.sent.filter((m) => m.type === "cg:config").pop();
  ok("…typing turned off in the console: the pages stop collecting it at once", !!w.W("state.disabled.keystroke") && !!conf3 && !!conf3.capture,
    `disabled ${JSON.stringify(w.W("JSON.stringify(state.disabled)"))}`);
}
// ---- 11. a page's mark of a top-up's tasks (cg:topup-pause, review of 2026-12-01): the server's word, or no pause
{
  const ENROLLED = { passkey: true, keystroke: true, mouse: true, mousePhase: "enrolled" };
  const status = (topUp, over = {}) => ({ enrolled: true, training: false, phase: "enrolled", topUp, topUpMode: "work", ...over });
  let answer = status(null), asks = 0;
  const w = await start(fresh(ENROLLED), { "/v1/sdk/session": SESSION_OK, "/v1/sdk/onboarding": ENROLLED, "/v1/sdk/keystroke/config": {},
    "/v1/sdk/mouse/status": () => { asks++; if (answer === "throw") throw new Error("network down"); return answer; } });
  const ask = async (sender) => (await w.message({ type: "cg:topup-pause" }, sender)).got;
  const until = Date.now() + 20 * 60000;
  answer = status({ open: true, until, added: 1, needed: 4, ready: false, mode: "work", sampleWindows: 55 });
  const g1 = await ask();
  ok("11. a page asks about its mark: with this user's top-up open, the answer is the top-up's end, from the server's mouse status", !!g1 && g1.until === until && asks === 1,
    `${JSON.stringify(g1)}; ${asks} status asks`);
  ok("…and nothing of it is kept (each page asks again; a restarted worker has nothing stale)", !JSON.stringify(w.store).includes(String(until)), Object.keys(w.store).join(","));
  answer = status(null);
  const g2 = await ask();
  ok("…no top-up open: 0, no pause", !!g2 && g2.until === 0 && asks === 2, JSON.stringify(g2));
  answer = { status: 500, body: { error: "internal" } };
  const g3 = await ask();
  answer = "throw";
  const g4 = await ask();
  ok("…the status failing (an error answer, or no answer at all): 0, no pause (fail closed)", !!g3 && g3.until === 0 && !!g4 && g4.until === 0, `${JSON.stringify(g3)} / ${JSON.stringify(g4)}`);
  // no answer at all put the worker offline (gfetch): while it is, nothing is asked and nothing pauses
  answer = status({ open: true, until, added: 1, needed: 4, ready: false, mode: "work" });
  const nOff = asks, gOff = await ask();
  ok("…the gateway away (offline): 0, without asking", !!w.W("offline") && !!gOff && gOff.until === 0 && asks === nOff, `${JSON.stringify(gOff)}; ${asks - nOff} asks`);
  w.W("offline = null");
  answer = status({ open: true, until: Date.now() - 1000, added: 4, needed: 4, ready: true, mode: "work" });
  const g5 = await ask();
  answer = status({ open: true, until: Date.now() + 3 * 3600000, added: 0, needed: 4, ready: false, mode: "work" });
  const g6 = await ask();
  answer = status({ open: "yes", until }, {});
  const g7 = await ask();
  answer = status({ open: true, until }, { enrolled: false });
  const g8 = await ask();
  ok("…an end already past, one beyond a top-up's hour, an odd `open`, or no trained profile: 0", [g5, g6, g7, g8].every((g) => !!g && g.until === 0),
    JSON.stringify([g5, g6, g7, g8]));
  answer = status({ open: true, until, added: 1, needed: 4, ready: false, mode: "work" });
  const n0 = asks;
  const g9 = await ask({ url: "chrome-extension://ext/src/popup/popup.html" });   // not a website's page
  ok("…asked from no tab (not a website's page): 0, and the server is not asked", !!g9 && g9.until === 0 && asks === n0, `${JSON.stringify(g9)}; ${asks - n0} asks`);
  w.W("state.locked = true");
  const g10 = await ask();
  w.W("state.locked = false; paused = true");
  const g11 = await ask();
  w.W("paused = false");
  ok("…locked, or recording paused: 0, without asking the server", !!g10 && g10.until === 0 && !!g11 && g11.until === 0 && asks === n0, `${JSON.stringify([g10, g11])}; ${asks - n0} asks`);
  const n1 = asks;
  const both = await Promise.all([w.message({ type: "cg:topup-pause" }), w.message({ type: "cg:topup-pause" })]);
  ok("…two pages asking at the same moment share one request", both.every((b) => b.got && b.got.until === until) && asks === n1 + 1, `${asks - n1} asks; ${JSON.stringify(both.map((b) => b.got))}`);
}
console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
