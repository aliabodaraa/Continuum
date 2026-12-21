/*
 * Continuum Guard — drop-in continuous-authentication SDK.
 *
 * Two modes, selected automatically:
 *  • GATEWAY / product mode — when `data-site-key` is present. The SDK loads from
 *    Continuum's origin, mints its own Continuum identity/session against the
 *    gateway, and INJECTS the whole lifecycle UI (passkey registration, keystroke
 *    enrollment, mouse enrollment, step-up). The host app writes ONE script tag.
 *        <script src="https://cdn.continuum/guard.js"
 *                data-api-base="https://cdn.continuum" data-site-key="pk_demo"></script>
 *  • DEMO mode — no site-key: talks to same-origin /api/* (the reference app).
 *
 * All UI is rendered inside a Shadow DOM so the host's CSS/JS can never collide.
 * Public API on window.Continuum: getRiskToken(), riskHeader(), isLocked(),
 * identify(externalId), onReady(cb).
 */
(function () {
  "use strict";
  if (window.__continuumGuard) return;
  window.__continuumGuard = true;

  var script = document.currentScript || (function () { var s = document.getElementsByTagName("script"); return s[s.length - 1]; })();
  var cfg = {
    apiBase: (script && script.getAttribute("data-api-base")) || "",
    siteKey: (script && script.getAttribute("data-site-key")) || "",
    externalId: (script && script.getAttribute("data-external-id")) || "",
    identity: (script && script.getAttribute("data-identity")) || "",
    identityUrl: (script && script.getAttribute("data-identity-url")) || "", // SDK auto-fetches the signed identity here (same-origin → the app's session cookie flows)
    // A session minted elsewhere (the browser extension, which signed its user in): used as is,
    // instead of asking /v1/sdk/session for one. Only the gateway's own pages set it.
    session: (script && script.getAttribute("data-session")) || "",
    defer: (script && script.getAttribute("data-defer")) === "1", // wait for identify()
    keystroke: (script && script.getAttribute("data-keystroke")) || "on",
    mouse: (script && script.getAttribute("data-mouse")) || "optional",
    // Onboarding strategy: "eager" (enroll everything missing at load) or "lazy"
    // (passkey only at load; a modality enrolls when its toggle is turned on).
    // Page attr wins; otherwise the server's deployment config (docker env) applies.
    onboarding: (script && script.getAttribute("data-onboarding")) || "",
    panel: (script && script.getAttribute("data-panel")) || "",   // "show" | "hide"
    lang: (script && script.getAttribute("data-lang")) || "",     // "auto" | "en" | "ar"
    theme: (script && script.getAttribute("data-theme")) || "",   // "auto" | "light" | "dark"
    // The × in mandatory popups signs the user out through the organisation's own pages, so it is shown only when the
    // page names its sign-in page (data-login-url). data-logout-url is optional: the address to call first, if any.
    logoutUrl: (script && script.getAttribute("data-logout-url")) || "",
    loginUrl: (script && script.getAttribute("data-login-url")) || "",
  };
  var MODE = cfg.siteKey ? "gateway" : "demo";
  if (MODE === "demo") {   // our demo app's own pages (no site key) have these two
    cfg.logoutUrl = cfg.logoutUrl || "/api/auth/logout";
    cfg.loginUrl = cfg.loginUrl || "/login.html";
  }
  // Which of the managed settings this page chose itself. The organisation's console and the
  // operator page override a page's choice; a deployment default does not (see loadConfig).
  var PAGE_SET = { keystroke: !!(script && script.hasAttribute("data-keystroke")), mouse: !!(script && script.hasAttribute("data-mouse")),
                   onboarding: !!cfg.onboarding, panel: !!cfg.panel, panelLanguage: !!cfg.lang, panelTheme: !!cfg.theme };
  var LS_MOUSE = "continuumGuardMouse";
  var LS_KEYSTROKE = "continuumGuardKeystroke";
  var LS_EXT = "continuumExternalId";
  var LS_POS = "continuumGuardPos";
  var LS_COLLAPSE = "continuumGuardCollapsed";
  // ---- the pages of one tab as one session (2026-11-29) ----
  // On a site of many pages every page loads the SDK anew. Until now the mouse started from nothing on each one ("warming
  // up", then 60 windows, about 640 pointer steps, before its first check) and the panel was missing until the SDK's own
  // scripts had loaded, then faded in (owner: the warming should be one and continuous between pages, and the panel should
  // stay). A page now leaves two things for the next page of the same tab when it is left (handOver), in sessionStorage,
  // which only this tab of this site reads and which goes when the tab is closed:
  //  • SS_PANEL: how the panel looked (its words, colours and switches). The next page draws it at once, before its
  //    scripts and its settings arrive (paintSnapshot); each row then follows that page's own state as before. It decides
  //    nothing.
  //  • SS_CARRY: the mouse's last steps, |dx| and |dy| of each, which every check sends already (no position, no
  //    direction, no time, nothing typed), enough for the last MOUSE_MIN_WINDOWS windows. The next page goes on from them
  //    (takeCarry), so its first check goes out once a window holds movement made on it.
  // The steps are taken over only by the same signed-in user, on a page that starts within CARRY_NAV_MS of the last one
  // being left and not from the sign-in page, while the movement in them is at most CARRY_IDLE_MS old (when the page
  // starts, and again when its first check would carry them), and only if nothing emptied the buffers since they began: a
  // lock, an unlock, a top-up opened, a reset, a model built, a channel turned off, a sign-out (markBoundary leaves a new
  // mark in localStorage, so one in another tab of the site counts too). A page left while locked, while a pad is open or
  // with the mouse off leaves no steps.
  //  • SS_KS_CARRY (2026-11-29, the owner's option B): the typing. Its events hold the codes of the keys typed, the text in
  //    all but name, so the page never keeps them: ca-service answers each typing check with a carry it sealed (the last
  //    windows of the typing so far, encrypted and authenticated with a key only it holds; lib/typingCarry.js there), and
  //    the page keeps that ciphertext and nothing else, in memory, and here only for the moment of a navigation (taken
  //    out when the next page reads it, when this page is shown again, and a few seconds after it was left). The next
  //    page sends it with its checks and the decision goes on from it (takeKsCarry); its first check goes out after a
  //    window of its own typing, about eleven keys, and the 80 characters count the earlier pages' typing too.
  //    It is taken over on the mouse's terms (the same user, within CARRY_NAV_MS, not from the sign-in page, its last key
  //    at most KS_CARRY_IDLE_MS old when the page starts and when its first check would send it), against a mark of its
  //    own (LS_KS_BOUNDARY, markKsBoundary: a lock, an unlock or any passkey, a sign-out, another user, typing turned
  //    off, a typing reset, top-up or retrain), and ca-service refuses it too when it is old, altered, for another user
  //    or organisation, or made before such a boundary. A carry refused or let go changes nothing: the page goes on from
  //    its own typing, as every page did before.
  var SS_PANEL = "continuumGuardPanel", SS_CARRY = "continuumGuardCarry", LS_BOUNDARY = "continuumGuardBoundary";
  var CARRY_NAV_MS = 15000, CARRY_IDLE_MS = 30000, CARRY_MAX_STEPS = 2000;
  var SS_KS_CARRY = "continuumGuardKsCarry", LS_KS_BOUNDARY = "continuumGuardKsBoundary", KS_CARRY_IDLE_MS = 30000, KS_CARRY_MAX_CHARS = 65536;

  // ---------- language and colours ----------
  // Chosen by the organisation (its console, or the operator's default): panelLanguage auto | en | ar and
  // panelTheme auto | light | dark, from /config (loadConfig). A page may set its own with data-lang and
  // data-theme; the organisation's explicit choice overrides it, as for the other managed settings. "auto" is the
  // page's own language (<html lang>, else the browser's) and the device's light or dark mode. Every phrase is
  // written in English in this file and looked up in /js/guard-ar.js, which loads only when Arabic is used. The
  // enrolment passages stay English in both languages: they are what the typing model is trained on.
  var LANG_PREF = cfg.lang || "auto", THEME_PREF = cfg.theme || "auto", LANG = "en", THEME = "light";
  var darkMq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  var reduceMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  function resolveLang(pref) {
    if (pref === "en" || pref === "ar") return pref;
    var page = String(document.documentElement.getAttribute("lang") || "");
    return (page || String(navigator.language || "")).toLowerCase().indexOf("ar") === 0 ? "ar" : "en";
  }
  function resolveTheme(pref) { return pref === "light" || pref === "dark" ? pref : darkMq && darkMq.matches ? "dark" : "light"; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  // Until /js/guard-ar.js has loaded, the panel's own Arabic words come from the last page of this tab (SNAP_DICT), so a
  // panel drawn at once is in Arabic from its first frame. lookHold: that page's language and colours, kept until this
  // page has read the organisation's settings (applyConfig).
  var SNAP = null, SNAP_DICT = null, lookHold = null;
  function phrase(s) { var d = LANG === "ar" ? window.continuumGuardAR || SNAP_DICT : null; return d && typeof d[s] === "string" ? d[s] : s; }
  // t() is plain text (textContent), its {slots} filled as given; h() goes into innerHTML, its slots escaped
  // (the phrases themselves are this file's own, a few with <b>).
  function t(s, vars) { var out = phrase(s); return vars ? out.replace(/\{(\w+)\}/g, function (m, k) { return vars[k] == null ? "" : String(vars[k]); }) : out; }
  function h(s, vars) { var out = phrase(s); return vars ? out.replace(/\{(\w+)\}/g, function (m, k) { return vars[k] == null ? "" : esc(vars[k]); }) : out; }
  function loadLang() {
    var want = resolveLang(LANG_PREF) === "ar" || (!!lookHold && lookHold.lang === "ar");
    if (!want || window.continuumGuardAR) return Promise.resolve();
    return loadScript(url("/js/guard-ar.js")).catch(function () {});   // without it the panel stays English
  }
  // A short animation (Web Animations API), skipped when the device asks for less motion.
  function play(node, frames, opts) { if (!reduceMotion && node && node.animate) { try { node.animate(frames, opts); } catch (e) {} } }

  // window math (overwritten from config)
  var WINDOW_SIZE = 50, WINDOW_STRIDE = 10, RECENT_WINDOW_COUNT = 20, SAMPLE_WINDOWS = 20, KS_MIN_CHARS = 80;
  // MOUSE_MIN_WINDOWS = the number of windows the server's vote decides on (ca-service
  // lib/mouse.js VOTE_N, 60 = ~17 s of movement). Sending fewer leaves every check in warm-up, so
  // the value is taken from the server's own replies (bufferMax) whenever it reports one.
  var MOUSE_CHECK_MS = 1600, MOUSE_MIN_WINDOWS = 60;
  // Enrolment for the adopted pipeline (continuum/artifacts/repr_arch_study, S1), in SAMPLES: one
  // sample = MOUSE_SAMPLE_WINDOWS windows (a few of the pad's tasks), MOUSE_SAMPLES_REQUIRED of them
  // (8 x 55 = 440 windows). /status reports both; these are the defaults.
  var MOUSE_SAMPLE_WINDOWS = 55, MOUSE_SAMPLES_REQUIRED = 8;
  // The model is built by the server's training queue (F2: about 6 s; S1 took 2-3 min), not inside the request
  // that saves the last sample; the wizard polls /status this often until it exists, says so when
  // it takes unusually long, and stops waiting (the job itself carries on) after the last bound.
  var MOUSE_TRAIN_POLL_MS = 3000, MOUSE_TRAIN_SLOW_MS = 5 * 60000, MOUSE_TRAIN_GIVE_UP_MS = 15 * 60000;
  // What the pad asks for (mouseTasks). A sample is saved once it holds MOUSE_SAMPLE_WINDOWS windows and this many
  // finished tasks, so moving about without doing them saves nothing. A task still open after MOUSE_TASK_SKIP_MS can be
  // skipped, and then does not count.
  var MOUSE_TASKS_PER_SAMPLE = 4, MOUSE_TASK_SKIP_MS = 18000;
  // Adaptive learning: after this many consecutive clean (genuine, high-confidence)
  // checks — the SDK analogue of the demo's "3 clean packets" — offer to add the run
  // to the user's training set. The CA retrains every N contributions (val-gated).
  var ADAPT_CONFIDENCE_MIN = 0.9, ADAPT_CLEAN_RUN = 3, ADAPT_RETRAIN_EVERY = 3;
  // The organisation can switch adaptive retraining off, and sets the minimum gap between two
  // accepted samples (default 3 h). contribUntil: no offer before this time (null = not asked yet).
  var ADAPT_ENABLED = true, ADAPT_GAP_H = 3, contribUntil = null, contribFetching = false;
  // The cycle (owner's design, 2026-10-04): three samples, then the user retrains with a passkey, then a
  // pause of ADAPT_GAP_H hours. What is sent for a sample is only the typing since the previous one, after a
  // gap of one window's keys, so no two samples share a keystroke (no window is learned twice). The server
  // keeps the last SAMPLE_WINDOWS windows of it (2026-10-19), judges all of them and stores only them.
  // sampleProbe: the server's last answer to "would this sample be accepted now?", asked once per new window.
  var SAMPLE_GAP_KEYS = 50, SAMPLE_MAX_EVENTS = 1400;
  var contribEndIdx = 0, adaptPending = 0, adaptReady = false, learnMode = "", retrainDismissed = false;
  var sampleProbe = { busy: false, forWindows: -1, eligible: false };
  // The floating panel: shown unless the page or the organisation hides it.
  var PANEL = cfg.panel === "hide" ? "hide" : "show", panelEl = null, ksAddEl = null, msAddEl = null;
  // Field types never watched: the organisation's setting (from /config), else the deployment's
  // MONITOR_EXCLUDE_TYPES. Their keys leave no event and their text is not counted.
  var EXCLUDE_TYPES = ["hidden"];

  var sessionToken = null, userId = null, latestRiskToken = null, locked = false, ready = false;
  var identityToken = cfg.identity || null, started = false, ksInputHandler = null, ksPasteHandler = null;
  var readyCbs = [];
  var ONBOARD_MODE = cfg.onboarding || "eager"; // may be overridden by server config
  // What the page itself chose (its data-* attributes, or the built-in defaults): a setting the organisation's console
  // stops managing goes back to it when the settings are read again (loadConfig).
  var PAGE = { keystroke: cfg.keystroke, mouse: cfg.mouse, panel: PANEL, onboarding: ONBOARD_MODE, lang: LANG_PREF, theme: THEME_PREF };
  // The organisation's settings follow its console while the page is open (owner, 2026-11-29: "a change in the console
  // should show everywhere at once"). Every answer to a check, a status or a sample carries the version of the settings
  // it was made with (ca-service settingsVersion); another version than the one read, the page coming back into view, or
  // SETTINGS_POLL_MS in view make the page read them again, and what changed is applied as the page stands.
  var cfgVersion = "", cfgRefreshing = null, SETTINGS_POLL_MS = 10000, settingsWatched = false;
  var ksBuilding = false, ksBuildTimer = null;   // typing model being built on the server's queue
  var obState = null;                            // {passkey, keystroke, mouse} for THIS user

  // ---------- transport ----------
  function url(p) { return cfg.apiBase + p; }
  function req(path, method, body) {
    var headers = { "Content-Type": "application/json" };
    if (MODE === "gateway" && sessionToken) headers["Authorization"] = "Bearer " + sessionToken;
    return fetch(url(path), { method: method || "GET", headers: headers, body: body ? JSON.stringify(body) : undefined });
  }
  async function reqJson(path, method, body) {
    var r = await req(path, method, body); var d = await r.json().catch(function () { return {}; });
    // The answer was made with other settings than the ones this page read: the organisation changed them in its
    // console meanwhile, so they are read again and applied at once (refreshSettings).
    if (path !== EP.config && d && d.settingsVersion && cfgVersion && d.settingsVersion !== cfgVersion) refreshSettings();
    // A 423 that says the ACCOUNT is locked (the demo app's gate: continuousAuthLocked; Continuum: locked) brings up the
    // passkey prompt, whichever request got it (2026-11-25). The lock may come from another tab: this one showed nothing,
    // and its buttons were refused, until a check of its own asked for the passkey. Its own channel did not lock it, so
    // the prompt names none.
    if (r.status === 423 && d && (d.continuousAuthLocked || d.locked) && !locked && !signedOut) { locked = true; showModal(); }
    return { status: r.status, ok: r.ok, d: d };
  }

  // endpoint map per mode
  var EP = MODE === "gateway" ? {
    config: "/v1/sdk/keystroke/config", ksStatus: "/v1/sdk/keystroke/status", ksEnroll: "/v1/sdk/keystroke/enroll", ksCheck: "/v1/sdk/keystroke/check", ksContribute: "/v1/sdk/keystroke/contribute",
    mouseEnroll: "/v1/sdk/mouse/enroll", mouseCheck: "/v1/sdk/mouse/check", mouseStatus: "/v1/sdk/mouse/status", onboarding: "/v1/sdk/onboarding",
    ksReset: "/v1/sdk/keystroke/reset", mouseReset: "/v1/sdk/mouse/reset", ksTopUp: "/v1/sdk/keystroke/topup", mouseTopUp: "/v1/sdk/mouse/topup",
    ksTopUpConfirm: "/v1/sdk/keystroke/topup/confirm", mouseTopUpConfirm: "/v1/sdk/mouse/topup/confirm",
    pkRegOpts: "/v1/sdk/passkey/register/options", pkRegDone: "/v1/sdk/passkey/register/complete",
    pkAuthOpts: "/v1/sdk/passkey/auth/options", pkAuthDone: "/v1/sdk/passkey/auth/complete",
    lockStatus: "/v1/sdk/lock/status", adaptiveRetrain: "/v1/sdk/keystroke/adaptive/retrain",
    mouseUseSample: "/v1/sdk/mouse/use-sample", ksCarryEnd: "/v1/sdk/keystroke/carry/end",
  } : {
    config: "/api/text/config", ksStatus: "/api/text/typing-status", ksEnroll: "/api/text/enroll", ksCheck: "/api/text/check", ksContribute: "/api/text/contribute",
    mouseEnroll: "/api/mouse/enroll", mouseCheck: "/api/mouse/check", mouseStatus: "/api/mouse/status",
    ksReset: "/api/text/typing-reset", mouseReset: "/api/mouse/reset", adaptiveRetrain: "/api/text/adaptive-retrain",
    ksTopUp: "/api/text/topup", mouseTopUp: "/api/mouse/topup", ksTopUpConfirm: "/api/text/topup/confirm", mouseTopUpConfirm: "/api/mouse/topup/confirm",
    mouseUseSample: "/api/mouse/use-sample",
  };

  // ---------- dependency loader ----------
  function loadScript(src) { return new Promise(function (res, rej) { var s = document.createElement("script"); s.src = src; s.async = true; s.onload = res; s.onerror = function () { rej(new Error("load " + src)); }; document.head.appendChild(s); }); }
  function ensureDeps() {
    var j = [];
    if (!window.continuumKeystrokes) j.push(loadScript(url("/js/keystroke-tracker.js")));
    if (!window.mouseFeatures) j.push(loadScript(url("/js/mouse-features.js")));
    if (!window.SimpleWebAuthnBrowser) j.push(loadScript(url("/vendor/simplewebauthn/index.umd.min.js")));
    j.push(loadLang());   // Arabic from the start when the page asks for it (the organisation's choice follows in loadConfig)
    return Promise.all(j);
  }

  // ---------- Shadow-DOM UI ----------
  var shadow, rootEl, logoEl, sumEl, sumDotEl, KS = null, MS = null;
  var kbEl, ksToggleEl, mouseEl, toggleEl, modalEl, modalErrEl, modalBtnEl, wizEl, learnEl, useEl, museEl, cfmEl;
  function el(t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; }
  // Line icons (24 x 24, stroked), the same family as the gateway's pages.
  var ICON = {
    logo: '<path class="beat" d="M3 12h4l3-8 4 16 3-8h4"/>',
    keyboard: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10"/>',
    mouse: '<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    finger: '<path d="M12 10a2 2 0 0 0-2 2c0 1-.1 2.5-.3 4M14 13.1c0 2.4 0 6.4-1 8.9M17.3 21c.1-.6.4-2.3.5-3M2 12a10 10 0 0 1 18-6M2 16h.01M21.8 16c.2-2 .1-5.4 0-6M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .3-2M8.7 22c.2-.7.4-1.3.6-2M9 6.8a6 6 0 0 1 9 5.2v2"/>',
    door: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5"/>',
    trash: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    // the mouse enrolment tasks
    target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/>',
    text: '<path d="M5 7V4h14v3M12 4v16M9 20h6"/>',
    slider: '<path d="M3 12h4M13 12h8"/><circle cx="10" cy="12" r="3"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h10"/>',
    move: '<path d="M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>',
    pointer: '<path d="M5 3l14 9-7 1.5L8.5 20z"/>',
    // the work session's four apps (2026-11-29)
    cart: '<circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2.5 3.5h2.6l2.3 11.2a1.4 1.4 0 0 0 1.4 1.1h8.6a1.4 1.4 0 0 0 1.4-1.1L20.5 7H6"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m3.5 7 8.5 6 8.5-6"/>',
    doc: '<path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M14 3v5h5M9 13h7M9 17h5"/>',
    sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    star: '<path d="m12 3.6 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8Z"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h9A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5Z"/>',
    inbox: '<path d="M3 13.5 5.5 5h13l2.5 8.5V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M3 13.5h5l1.5 2.5h5l1.5-2.5h5"/>',
    archive: '<rect x="3" y="4" width="18" height="4.5" rx="1"/><path d="M5 8.5V19a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8.5M10 12h4"/>',
    headphones: '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3" y="14" width="4.5" height="6" rx="1.5"/><rect x="16.5" y="14" width="4.5" height="6" rx="1.5"/>',
    lamp: '<path d="M8 3h8l3 7H5Z"/><path d="M12 10v8M8 21h8"/>',
    bag: '<path d="M8 7.5V6a4 4 0 0 1 8 0v1.5"/><rect x="5" y="7.5" width="14" height="13" rx="3"/><path d="M9 13h6"/>',
    mug: '<path d="M5 6h11v9a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4Z"/><path d="M16 9h1.5a2.5 2.5 0 0 1 0 5H16"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15Z"/><path d="M10 21h4"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  };
  function svg(name, cls) { return '<svg viewBox="0 0 24 24" aria-hidden="true"' + (cls ? ' class="' + cls + '"' : "") + ">" + ICON[name] + "</svg>"; }
  // Light by default, dark under data-theme="dark" (applyLook); right-to-left under dir="rtl". Sides are written as
  // inline-start/end so the layout mirrors by itself. Every animation stops under prefers-reduced-motion.
  var CSS = [
    ".cg{--font:system-ui,-apple-system,'Segoe UI',Roboto,'Noto Sans Arabic',Tahoma,Arial,sans-serif;",
    "--glass:rgba(255,255,255,.84);--card:#fff;--card2:#f5f7fb;--row:rgba(15,23,42,.035);--text:#0f172a;--text2:#334155;--muted:#64748b;--faint:#94a3b8;",
    "--line:rgba(15,23,42,.08);--line2:rgba(15,23,42,.14);--track:rgba(15,23,42,.09);--acc:#6366f1;--acc2:#8b5cf6;--accw:rgba(99,102,241,.14);",
    "--ok:#16a34a;--okw:rgba(22,163,74,.12);--warn:#d97706;--warnw:rgba(217,119,6,.14);--bad:#dc2626;--badw:rgba(220,38,38,.1);--mut:#94a3b8;",
    "--veil:rgba(15,23,42,.42);--shadow:0 22px 48px -18px rgba(15,23,42,.42),0 3px 10px rgba(15,23,42,.08);--pop:0 40px 90px -28px rgba(15,23,42,.55);",
    // the work session's tints (its product tiles, its marks) and its stars (2026-11-29)
    "--t1:#e7f0fd;--t1i:#1d5fb4;--t2:#fff0e6;--t2i:#b4521b;--t3:#e3f7f1;--t3i:#047a62;--t4:#f1edff;--t4i:#5b3fc4;--star:#e3a008;",
    "font:500 12.5px/1.45 var(--font);color:var(--text);-webkit-font-smoothing:antialiased;text-align:start}",
    ".cg[data-theme=dark]{--glass:rgba(15,23,42,.82);--card:#111a2e;--card2:#0b1324;--row:rgba(255,255,255,.04);--text:#e5e9f5;--text2:#cbd5e1;--muted:#94a3b8;--faint:#64748b;",
    "--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.15);--track:rgba(255,255,255,.1);--acc:#818cf8;--acc2:#a78bfa;--accw:rgba(129,140,248,.18);",
    "--ok:#4ade80;--okw:rgba(74,222,128,.13);--warn:#fbbf24;--warnw:rgba(251,191,36,.14);--bad:#f87171;--badw:rgba(248,113,113,.14);--mut:#64748b;",
    "--veil:rgba(2,6,23,.64);--shadow:0 22px 48px -18px rgba(0,0,0,.75),0 3px 10px rgba(0,0,0,.35);--pop:0 40px 90px -28px rgba(0,0,0,.85);",
    "--t1:#16294a;--t1i:#8dbbf5;--t2:#3a2417;--t2i:#f5a77a;--t3:#0f3229;--t3i:#5fd8b8;--t4:#251f46;--t4i:#b9a8ff}",
    ".cg *{box-sizing:border-box}.cg svg{display:block}",
    // ---- the panel ----
    ".panel{width:276px;background:var(--glass);-webkit-backdrop-filter:blur(16px) saturate(1.5);backdrop-filter:blur(16px) saturate(1.5);border:1px solid var(--line2);border-radius:20px;box-shadow:var(--shadow);overflow:hidden;animation:cg-in .55s cubic-bezier(.2,.9,.25,1.1) both;transition:width .4s cubic-bezier(.2,.8,.2,1),box-shadow .3s}",
    ".panel:hover{box-shadow:var(--shadow),0 0 0 4px var(--accw)}",
    ".panel.collapsed{width:216px}",
    // drawn from the last page of the tab (paintSnapshot): it is already there, so it does not come in again
    ".panel.still{animation:none}",
    ".hd{display:flex;align-items:center;gap:10px;padding:11px;cursor:grab;user-select:none}.hd:active{cursor:grabbing}",
    ".logo{position:relative;width:34px;height:34px;flex:none;border-radius:11px;display:grid;place-items:center;background:linear-gradient(135deg,var(--acc),var(--acc2));box-shadow:0 8px 18px -8px var(--acc)}",
    ".logo svg,.b2 svg{width:20px;height:20px;fill:none;stroke:#fff;stroke-width:2.3;stroke-linecap:round;stroke-linejoin:round}",
    ".logo .beat{stroke-dasharray:44;stroke-dashoffset:0}",
    ".logo .rp{position:absolute;inset:-3px;border-radius:13px;border:2px solid var(--acc);opacity:0;pointer-events:none}",
    ".ttl{flex:1;min-width:0}.ttl b{display:block;font-size:13.5px;font-weight:800;letter-spacing:-.01em;color:var(--text)}",
    ".sum{display:flex;align-items:center;gap:6px;margin-top:1px;font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden}",
    ".sum span:last-child{overflow:hidden;text-overflow:ellipsis}",
    ".sdot{position:relative;width:7px;height:7px;flex:none;border-radius:50%;background:var(--mut);transition:background .3s}",
    ".sdot::after{content:'';position:absolute;inset:0;border-radius:50%;background:inherit;opacity:0}",
    ".sdot.ok{background:var(--ok)}.sdot.ok::after{animation:cg-breathe 2.4s ease-out infinite}.sdot.col{background:var(--acc)}.sdot.col::after{animation:cg-breathe 1.8s ease-out infinite}",
    ".sdot.warn{background:var(--warn)}.sdot.bad{background:var(--bad)}.sdot.bad::after{animation:cg-breathe 1.1s ease-out infinite}",
    ".cx{width:28px;height:28px;flex:none;border:0;border-radius:9px;background:transparent;color:var(--muted);display:grid;place-items:center;cursor:pointer;padding:0;transition:background .2s,color .2s}",
    ".cx:hover{background:var(--row);color:var(--text)}",
    ".cx svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;transition:transform .4s cubic-bezier(.2,.8,.2,1)}",
    ".panel.collapsed .cx svg{transform:rotate(180deg)}",
    ".pbody{display:grid;grid-template-rows:1fr;transition:grid-template-rows .4s cubic-bezier(.2,.8,.2,1)}.panel.collapsed .pbody{grid-template-rows:0fr}",
    // minmax(0, 1fr): the column may be narrower than a row's longest status text, which then ends in an ellipsis
    // (with the default auto track the rows grew to that text and their switches were cut off at the panel's edge)
    ".pin{min-height:0;overflow:hidden}.rows{display:grid;grid-template-columns:minmax(0,1fr);gap:7px;padding:0 10px 10px}",
    ".row{display:flex;align-items:center;gap:9px;min-width:0;padding:8px 9px;border-radius:14px;background:var(--row);border:1px solid var(--line);transition:background .35s,border-color .35s}",
    ".row.ok{--c:var(--ok)}.row.col{--c:var(--acc)}.row.warn{--c:var(--warn)}.row.mut{--c:var(--mut)}",
    ".row.bad{--c:var(--bad);background:var(--badw);border-color:color-mix(in srgb,var(--bad) 32%,transparent)}",
    ".ring{position:relative;width:38px;height:38px;flex:none}",
    ".ring .r{width:38px;height:38px;transform:rotate(-90deg)}",
    ".ring circle{fill:none;stroke-width:3}.ring .tr{stroke:var(--track)}",
    ".ring .pr{stroke:var(--c,var(--mut));stroke-linecap:round;stroke-dasharray:100;transition:stroke-dashoffset .8s cubic-bezier(.2,.8,.2,1),stroke .35s}",
    ".row.busy .r{animation:cg-turn 1s linear infinite}.row.busy .pr{stroke-dasharray:26 74;stroke:var(--acc)}",
    ".ring .ic{position:absolute;inset:0;display:grid;place-items:center;color:var(--c,var(--mut));transition:color .35s}",
    ".ring .ic svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}",
    ".info{flex:1;min-width:0}.lbl{display:block;font-weight:700;font-size:12.5px;color:var(--text)}",
    // a long status wraps to a second line (it used to end in an ellipsis: "type 80 characters to st…")
    ".st{position:relative;display:block;margin-top:1px;font-size:11.5px;line-height:1.35;color:var(--muted);overflow-wrap:anywhere;transition:color .35s}",
    ".st::first-letter{text-transform:uppercase}.st b{font-weight:800}.st .pct{font-variant-numeric:tabular-nums}",
    ".st.ok{color:var(--ok)}.st.col{color:var(--acc)}.st.warn{color:var(--warn)}.st.bad{color:var(--bad)}",
    // a status that opens what it names (the work session still to do, 2026-11-29)
    ".row.go .st{cursor:pointer;text-decoration:underline;text-underline-offset:2px}",
    ".sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}",
    ".add{width:28px;height:28px;flex:none;border-radius:9px;border:1px solid var(--line2);background:transparent;color:var(--acc);display:grid;place-items:center;cursor:pointer;padding:0;transition:background .2s,transform .2s}",
    ".add:hover{background:var(--accw);transform:translateY(-1px)}",
    ".add svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round}",
    ".tgl{position:relative;width:36px;height:21px;flex:none;border:0;border-radius:999px;background:var(--track);cursor:pointer;padding:0;font-size:0;color:transparent;transition:background .3s}",
    ".tgl::before{content:'';position:absolute;top:2.5px;inset-inline-start:2.5px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 2px 5px rgba(0,0,0,.25);transition:transform .35s cubic-bezier(.3,1.5,.5,1)}",
    ".tgl.on{background:var(--ok)}.tgl.on::before{transform:translateX(15px)}.cg[dir=rtl] .tgl.on::before{transform:translateX(-15px)}",
    ".tgl:focus-visible,.add:focus-visible,.cx:focus-visible,.b:focus-visible,.wizx:focus-visible{outline:3px solid var(--accw);outline-offset:1px}",
    // ---- windows: the step-up, the onboarding wizard, the training popups, a confirmation ----
    ".ov{position:fixed;inset:0;display:none;align-items:center;justify-content:center;padding:16px;background:var(--veil);-webkit-backdrop-filter:blur(7px);backdrop-filter:blur(7px);animation:cg-fade .3s ease both}",
    ".card{position:relative;width:100%;max-width:480px;max-height:calc(100vh - 32px);overflow:auto;background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:24px;padding:28px 30px;font:500 14px/1.6 var(--font);box-shadow:var(--pop);animation:cg-pop .5s cubic-bezier(.2,.9,.25,1.15) both}",
    // Mouse enrolment gets a much larger card. The click target spawns inside the pad, so its size sets how far apart
    // consecutive hops can be, and a 480px card taught the model one cramped amplitude that never matched full-page movement.
    // Since the tasks (2026-11-24) the pad is a little lower, so the whole card fits a laptop screen without scrolling:
    // a task sets its own distances.
    // The mouse samples' card is as tall as the window: one row above the pad (.mtop) and one below it (.mbot), and the
    // pad has all the height between them. Its width follows its height, about as a screen's does: until 2026-11-25
    // the pad was a strip up to 1100 px wide and half the window high (three times as wide as high on a laptop), and
    // movement between targets on a strip runs sideways.
    ".card.wide{max-width:min(96vw,1500px,calc((100vh - 230px)*1.8));height:calc(100vh - 32px);display:flex;flex-direction:column;padding:20px 24px}.card.wide>*{flex:0 0 auto}",
    ".card.wide .brand{margin-bottom:10px}.card.wide .pad{flex:1 1 0;height:auto;min-height:260px;margin-bottom:0}.card.wide .bar{margin:10px 0 8px}",
    ".mtop{display:flex;align-items:flex-end;justify-content:space-between;gap:6px 24px;flex-wrap:wrap;margin-bottom:10px}.mtop .mtt{flex:1 1 320px;min-width:0}",
    ".mtop .t{margin-bottom:2px}.mtop .d{margin:0;line-height:1.5}.mtop .msamp{margin:0}",
    ".mbot{display:flex;align-items:center;justify-content:space-between;gap:8px 18px;flex-wrap:wrap}.mbot .diag{margin:0}",
    ".mact{display:flex;align-items:center;gap:18px;margin-inline-start:auto}.mact .foot{margin:0}.mact .row2 .b{flex:0 0 auto;width:auto;padding:10px 30px}",
    ".card.center .t,.card.center .d{text-align:center}",
    ".wizx{position:absolute;top:12px;inset-inline-end:12px;width:32px;height:32px;border:0;border-radius:10px;background:transparent;color:var(--faint);display:grid;place-items:center;cursor:pointer;padding:0;transition:background .2s,color .2s,transform .3s}",
    ".wizx:hover{background:var(--card2);color:var(--text);transform:rotate(90deg)}",
    ".wizx svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round}",
    ".brand{display:flex;align-items:center;gap:8px;margin-bottom:16px;font-size:11px;font-weight:800;letter-spacing:.06em;color:var(--acc)}.cg[dir=rtl] .brand{letter-spacing:0}",
    ".brand .b2{width:22px;height:22px;flex:none;border-radius:7px;display:grid;place-items:center;background:linear-gradient(135deg,var(--acc),var(--acc2))}.brand .b2 svg{width:14px;height:14px;stroke-width:2.6}",
    ".hero{display:grid;place-items:center;margin:4px 0 18px}",
    ".orb{position:relative;width:76px;height:76px;border-radius:50%;display:grid;place-items:center;background:radial-gradient(circle at 32% 28%,var(--acc2),var(--acc));box-shadow:0 16px 34px -12px var(--acc)}",
    ".orb svg{position:relative;width:36px;height:36px;fill:none;stroke:#fff;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}",
    ".orb::before,.orb::after{content:'';position:absolute;inset:-10px;border-radius:50%;border:2px solid var(--acc);opacity:0;animation:cg-ring 2.4s ease-out infinite}.orb::after{animation-delay:1.2s}",
    ".orb .scan{position:absolute;inset:0;border-radius:50%;overflow:hidden}",
    ".orb .scan::after{content:'';position:absolute;left:0;right:0;top:-30%;height:30%;background:linear-gradient(180deg,transparent,rgba(255,255,255,.5),transparent);animation:cg-scan 2.2s ease-in-out infinite}",
    ".orb.bad{background:radial-gradient(circle at 32% 28%,#fb7185,var(--bad));box-shadow:0 16px 34px -12px var(--bad)}.orb.bad::before,.orb.bad::after{border-color:var(--bad)}",
    ".orb.ok{background:radial-gradient(circle at 32% 28%,#4ade80,#16a34a);box-shadow:0 16px 34px -12px #16a34a}.orb.ok::before,.orb.ok::after{border-color:#16a34a;animation-iteration-count:2}",
    ".orb.ok svg path{stroke-dasharray:24;stroke-dashoffset:24;animation:cg-draw .7s .2s ease forwards}",
    ".t{font-size:20px;font-weight:800;letter-spacing:-.01em;color:var(--text);margin-bottom:6px}.cg[dir=rtl] .t{letter-spacing:0}",
    ".d{font-size:13.5px;color:var(--muted);line-height:1.7;margin-bottom:18px}.d b{color:var(--text)}.d a{color:var(--acc);font-weight:700;text-decoration:none}",
    ".b{position:relative;overflow:hidden;width:100%;border:0;border-radius:13px;padding:13px 16px;background:linear-gradient(135deg,var(--acc),var(--acc2));color:#fff;font:700 14.5px var(--font);cursor:pointer;box-shadow:0 12px 26px -12px var(--acc);transition:transform .18s,filter .2s,opacity .2s}",
    ".b::after{content:'';position:absolute;top:0;bottom:0;left:-60%;width:40%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.38),transparent);transform:skewX(-18deg)}",
    ".b:hover:not(:disabled){transform:translateY(-1px);filter:brightness(1.06)}.b:hover:not(:disabled)::after{animation:cg-shine .9s ease}",
    ".b:active:not(:disabled){transform:scale(.99)}.b:disabled{opacity:.55;cursor:default}",
    ".b.sec{background:var(--card2);color:var(--text2);box-shadow:none;border:1px solid var(--line2)}",
    ".b.bad{background:linear-gradient(135deg,#f43f5e,var(--bad));box-shadow:0 12px 26px -12px var(--bad)}",
    ".row2{display:flex;gap:8px}.row2 .b{flex:1}",
    ".e{display:none;margin-top:12px;padding:10px 12px;border-radius:11px;background:var(--badw);color:var(--bad);font-size:12.5px;line-height:1.5}",
    ".foot{text-align:center;margin-top:12px}",
    ".danger{display:inline-flex;align-items:center;gap:6px;color:var(--bad);font-size:12px;font-weight:700;text-decoration:none}",
    ".danger svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}",
    ".wizload{position:absolute;inset:0;z-index:2;border-radius:24px;display:none;align-items:center;justify-content:center;gap:10px;background:color-mix(in srgb,var(--card) 86%,transparent);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);font-weight:800;color:var(--acc)}",
    ".wizload.on{display:flex;animation:cg-fade .25s ease both}",
    ".wizspin{width:22px;height:22px;flex:none;border-radius:50%;border:3px solid var(--accw);border-top-color:var(--acc);animation:cg-spin .7s linear infinite}",
    ".steps{display:flex;gap:8px;margin:0 0 18px}.steps .s{flex:1;min-width:0}",
    ".steps .s i{position:relative;display:block;height:5px;border-radius:999px;background:var(--track);overflow:hidden}",
    ".steps .s i::after{content:'';position:absolute;inset:0;border-radius:inherit;background:linear-gradient(90deg,var(--acc),var(--acc2));transform:scaleX(0);transform-origin:left}",
    ".cg[dir=rtl] .steps .s i::after{transform-origin:right}",
    ".steps .s.done i::after{background:var(--ok);transform:scaleX(1)}.steps .s.on i::after{animation:cg-grow 1.2s cubic-bezier(.2,.8,.2,1) forwards}",
    ".steps .s span{display:block;margin-top:6px;font-size:11px;font-weight:700;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".steps .s.on span{color:var(--acc)}.steps .s.done span{color:var(--ok)}",
    // the typing passage and the box stay left-to-right: they are English text to copy
    ".passage{direction:ltr;text-align:left;unicode-bidi:isolate;margin-bottom:10px;padding:13px 15px;border-radius:13px;background:var(--card2);border:1px solid var(--line);font-size:13.5px;line-height:1.75;color:var(--text2);user-select:none}",
    ".ta{display:block;width:100%;min-height:104px;direction:ltr;text-align:left;padding:12px 13px;border:1px solid var(--line2);border-radius:13px;background:var(--card);color:var(--text);font:inherit;resize:none;transition:border-color .2s,box-shadow .2s}",
    ".ta:focus{outline:none;border-color:var(--acc);box-shadow:0 0 0 4px var(--accw)}.ta::placeholder{color:var(--faint)}",
    ".bar{height:8px;margin:12px 0;border-radius:999px;background:var(--track);overflow:hidden}",
    ".bar>i{position:relative;display:block;height:100%;width:0;border-radius:inherit;overflow:hidden;background:linear-gradient(90deg,var(--acc),var(--acc2));transition:width .4s cubic-bezier(.2,.8,.2,1)}",
    ".bar>i::after{content:'';position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.42),transparent);animation:cg-shim 1.6s linear infinite}",
    ".diag{font-size:11.5px;color:var(--faint);margin:6px 0 10px;font-variant-numeric:tabular-nums}",
    ".samplecount{font-size:12.5px;font-weight:700;color:var(--muted);margin-bottom:8px}.samplecount b{color:var(--acc)}",
    ".pad{position:relative;overflow:hidden;height:260px;margin-bottom:12px;border-radius:16px;border:2px dashed color-mix(in srgb,var(--acc) 40%,transparent);background:radial-gradient(120% 120% at 50% 0%,var(--accw),transparent 70%),var(--card2);display:flex;align-items:center;justify-content:center;text-align:center;color:var(--acc);font-weight:700}",
    // the target jumps (no glide): how the user moves to it is what the mouse model learns. Since 2026-11-29 the task sets
    // its size, 14 to 48 px across (mouseTasks tsize).
    ".pt{position:absolute;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;background:radial-gradient(circle at 35% 30%,var(--acc2),var(--acc));box-shadow:0 0 0 6px var(--accw),0 8px 18px -6px var(--acc);cursor:pointer;animation:cg-pt 1.2s ease-in-out infinite}",
    ".pt::after{content:'';position:absolute;inset:-6px;border-radius:50%;border:2px solid var(--acc);animation:cg-ring 1.6s ease-out infinite}",
    // the ring's circles (2026-11-29): the one to click next is filled and pulses, the others are outlined, the clicked
    // ones green; a little round each one also counts as a hit, as the dot's ring does
    ".tk-rt{position:absolute;border-radius:50%;border:2px solid color-mix(in srgb,var(--acc) 65%,var(--line2));background:var(--card);transition:background .2s,border-color .2s,box-shadow .2s}",
    ".tk-rt::before{content:'';position:absolute;inset:-6px;border-radius:50%}",
    ".tk-rt.next{border-color:var(--acc);background:radial-gradient(circle at 35% 30%,var(--acc2),var(--acc));box-shadow:0 0 0 6px var(--accw),0 8px 18px -6px var(--acc);cursor:pointer;animation:cg-pt 1.2s ease-in-out infinite}",
    ".tk-rt.done{border-color:var(--ok);background:var(--okw);box-shadow:none;animation:none}",
    // ---- the enrolment tasks (mouseTasks): a line that says what to do, and a stage the task is drawn on ----
    ".pad.tasks{display:block;text-align:start;color:var(--text);font-weight:500;-webkit-user-select:none;user-select:none}",
    ".tk-top{position:absolute;top:0;inset-inline:0;z-index:3;display:flex;align-items:center;gap:10px;padding:10px 14px;pointer-events:none}",
    ".tk-ic{width:32px;height:32px;flex:none;border-radius:10px;display:grid;place-items:center;background:var(--accw);color:var(--acc)}",
    ".tk-ic svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}",
    ".tk-say{flex:1;min-width:0;font-size:16px;font-weight:800;line-height:1.35;color:var(--text)}",
    ".tk-n{flex:none;display:flex;gap:5px}.tk-n i{width:10px;height:10px;border-radius:50%;background:var(--track);transition:background .3s,transform .3s}.tk-n i.on{background:var(--ok);transform:scale(1.15)}",
    ".tk-stage{position:absolute;inset:54px 0 0 0}",
    ".tk-skip{position:absolute;bottom:6px;inset-inline-end:10px;z-index:3;display:none;border:0;background:none;padding:4px 6px;font:600 12px var(--font);color:var(--muted);text-decoration:underline;cursor:pointer}.tk-skip:hover{color:var(--text)}",
    ".tk-ok{position:absolute;z-index:4;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;display:grid;place-items:center;background:var(--ok);pointer-events:none;animation:cg-popin .35s cubic-bezier(.3,1.6,.5,1)}",
    ".tk-ok svg{width:18px;height:18px;fill:none;stroke:#fff;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}",
    ".tk-chip{position:absolute;width:28px;height:28px;margin:-14px 0 0 -14px;border-radius:50%;display:grid;place-items:center;font:800 12.5px var(--font);font-variant-numeric:tabular-nums;background:var(--card);color:var(--muted);border:2px solid var(--line2);cursor:pointer;transition:background .25s,border-color .25s,color .25s,box-shadow .25s}",
    ".tk-chip.next{border-color:var(--acc);color:var(--acc);box-shadow:0 0 0 5px var(--accw)}.tk-chip.done{background:var(--ok);border-color:var(--ok);color:#fff}",
    ".tk-text{position:absolute;font-size:17px;line-height:2.05;font-weight:500;color:var(--text);cursor:text}",
    ".tk-w{display:inline-block;padding:0 4px;border-radius:6px;transition:background .15s,color .15s,box-shadow .15s}",
    ".tk-text.col .tk-w{display:block;width:max-content}",   // the list form: one word a line
    ".tk-w.mark{background:var(--accw);box-shadow:inset 0 -2px 0 var(--acc)}.tk-w.sel{background:var(--acc);color:#fff;box-shadow:none}",
    ".tk-w.lit{background:var(--okw);color:var(--ok)}.tk-w.cur{box-shadow:inset 0 -3px 0 var(--acc)}",
    ".tk-track{position:absolute;height:6px;border-radius:999px;background:var(--track)}.tk-track.v{width:6px}",
    ".tk-track::before{content:'';position:absolute;inset:-9px 0}.tk-track.v::before{inset:0 -9px}",
    ".tk-mark{position:absolute;top:50%;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:7px;background:var(--accw);border:2px dashed var(--acc);pointer-events:none}.tk-track.v .tk-mark{left:50%}",
    ".tk-knob{position:absolute;top:50%;width:20px;height:20px;margin:-10px 0 0 -10px;border-radius:50%;background:var(--card);border:3px solid var(--acc);box-shadow:0 4px 10px -3px var(--acc);cursor:grab;transition:transform .15s,background .25s,border-color .25s}.tk-track.v .tk-knob{left:50%}",
    ".tk-knob.drag{cursor:grabbing;transform:scale(1.12)}.tk-knob.ok{background:var(--ok);border-color:var(--ok)}.tk-track.seek{cursor:pointer}.tk-track.seek .tk-knob{width:14px;height:14px;margin:-7px 0 0 -7px;cursor:pointer}",
    ".tk-btn{position:absolute;display:inline-flex;align-items:center;gap:6px;padding:8px 13px;border-radius:10px;border:1px solid var(--line2);background:var(--card);color:var(--text);font:700 13px var(--font);cursor:pointer;box-shadow:0 2px 6px rgba(15,23,42,.1)}",
    ".tk-btn svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}",
    ".tk-menu{position:absolute;z-index:2;display:none;min-width:176px;padding:6px;border-radius:12px;border:1px solid var(--line2);background:var(--card);box-shadow:var(--shadow)}.tk-menu.open{display:block;animation:cg-up .2s ease-out both}",
    ".tk-mi{height:34px;display:flex;align-items:center;padding:0 10px;border-radius:8px;font:600 13px var(--font);color:var(--text2);cursor:pointer}.tk-mi:hover{background:var(--row)}",
    ".tk-mi.want{color:var(--acc);font-weight:800}.tk-mi.want::before{content:'';width:7px;height:7px;margin-inline-end:8px;border-radius:50%;background:var(--acc)}",
    ".tk-zone{position:absolute;width:120px;height:86px;margin:-43px 0 0 -60px;border-radius:14px;border:2px dashed var(--acc);background:var(--accw);display:grid;place-items:center;font:700 12px var(--font);color:var(--acc);transition:background .2s}.tk-zone.over{background:color-mix(in srgb,var(--acc) 30%,transparent)}",
    ".tk-card{position:absolute;z-index:2;width:74px;height:50px;margin:-25px 0 0 -37px;border-radius:12px;display:grid;place-items:center;font:800 12px var(--font);color:#fff;background:linear-gradient(135deg,var(--acc),var(--acc2));box-shadow:0 10px 20px -8px var(--acc);cursor:grab;transition:left .25s,top .25s}.tk-card.drag{cursor:grabbing;transition:none}",
    ".tk-ghost{position:absolute;left:0;top:0;z-index:5;width:22px;height:22px;margin:-3px 0 0 -4px;pointer-events:none;opacity:0}.tk-ghost svg{width:22px;height:22px;fill:var(--text);stroke:var(--card);stroke-width:1.6;stroke-linejoin:round}",
    ".tk-tap{position:absolute;z-index:5;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:3px solid var(--acc);pointer-events:none;opacity:0;animation:cg-dbl 1.3s ease-out .3s 2}",
    ".msamp{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:4px 0 12px}.msamp .mhead{font-size:15px;font-weight:800;color:var(--text)}",
    ".msamp .mpips{display:flex;gap:6px}.msamp .mpip{width:14px;height:14px;border-radius:50%;border:2px solid var(--acc);background:transparent;transition:background .3s}",
    ".msamp .mpip.on{background:var(--acc);animation:cg-popin .45s cubic-bezier(.3,1.6,.5,1)}.msamp .msub{font-size:12px;color:var(--muted)}",
    // ---- the work session (mouseWorkFlow, 2026-11-29): a card as large as the window, and four apps a person works in.
    // Below a laptop's page it scrolls inside (.wk-scroll), never the page.
    ".card.work{max-width:none;width:100%;height:calc(100vh - 32px);padding:0;overflow:hidden;display:flex;flex-direction:column;border-radius:22px;font:500 13px/1.45 var(--font)}",
    ".card.work>.brand{display:none}.card.work>.wizx{top:9px;z-index:7}.card.work .wizload{z-index:50;border-radius:22px}",
    ".wk{position:relative;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;color:var(--text);text-align:start}.wk [hidden]{display:none!important}",
    ".cg[data-theme=dark] .wk{color-scheme:dark}",   // the apps' scroll bars and check boxes in the dark too
    ".wk button,.wk input{font:inherit;color:inherit}.wk h2,.wk h3,.wk h4,.wk h5,.wk p,.wk ol,.wk ul,.wk figure{margin:0}",
    ".wk-head{flex:none;display:flex;align-items:center;gap:8px 16px;flex-wrap:wrap;padding:12px 18px;padding-inline-end:58px;border-bottom:1px solid var(--line)}.wk-head .brand{margin:0}",
    ".wk-title{font-size:15px;font-weight:800;color:var(--text)}",
    ".wk-pips{display:flex;gap:6px;align-items:center}.wk-pips i{width:28px;height:6px;border-radius:4px;background:var(--line2)}.wk-pips i.on{background:var(--ok)}.wk-pips i.cur{background:var(--acc)}",
    ".wk-goal{flex:none;display:flex;align-items:flex-start;gap:12px;padding:12px 18px;background:var(--card2);border-bottom:1px solid var(--line);min-height:62px}.wk-goal.flash{animation:wk-flash .7s ease-out}",
    ".wk-gic{width:34px;height:34px;flex:none;border-radius:11px;background:var(--accw);color:var(--acc);display:grid;place-items:center}",
    ".wk-gic svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}",
    ".wk-gtxt{flex:1;min-width:0}.wk-gnow{font-size:15px;font-weight:700;line-height:1.4;color:var(--text)}",
    ".wk .wk-glist{list-style:none;margin:5px 0 0;padding:0;display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;color:var(--muted)}",
    ".wk-glist li{display:flex;align-items:center;gap:5px}.wk-glist li i{width:15px;height:15px;flex:none;border-radius:50%;border:1.5px solid var(--line2);display:grid;place-items:center}",
    ".wk-glist li.done{color:var(--ok)}.wk-glist li.done i{background:var(--ok);border-color:var(--ok)}",
    ".wk-glist li.done i svg{width:10px;height:10px;fill:none;stroke:#fff;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}",
    ".wk-glist li.cur{color:var(--acc)}.wk-glist li.cur i{border-color:var(--acc)}.wk-glist li.skip{text-decoration:line-through}",
    ".wk-gtask{flex:none;font-size:11.5px;font-weight:700;color:var(--muted);background:var(--card);border:1px solid var(--line);border-radius:999px;padding:4px 10px;white-space:nowrap}.wk-gtask:empty{display:none}",
    ".wk-msg{display:none;flex:none;padding:8px 18px;background:var(--badw);color:var(--bad);font-size:12.5px;font-weight:600;border-bottom:1px solid var(--line)}.wk-msg.on{display:block}",
    ".wk>.e{flex:none;margin:8px 18px}",
    ".wk-scroll{position:relative;flex:1 1 auto;min-height:0;overflow:auto}",
    ".wk-stage{position:relative;height:100%;min-width:820px;min-height:480px;overflow:hidden;background:var(--card2)}",
    ".wk-foot{flex:none;display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;padding:9px 18px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}",
    ".wk-sp{flex:1}.wk-lnk{border:0;background:transparent;color:var(--acc)!important;font-weight:700;cursor:pointer;padding:4px 6px;border-radius:8px}.wk-lnk:hover{background:var(--accw)}.wk-skip{display:none}",
    ".wk-toast{position:absolute;inset-inline:0;bottom:58px;margin-inline:auto;width:max-content;max-width:80%;background:var(--text);color:var(--card);font-weight:700;font-size:12.5px;padding:8px 14px;border-radius:999px;box-shadow:var(--shadow);z-index:40;opacity:0;transform:translateY(8px);transition:opacity .2s,transform .2s;pointer-events:none}.wk-toast.on{opacity:1;transform:none}",
    // its cover (the start, the passkey, the build)
    ".wk-cover{position:absolute;inset:0;display:grid;place-items:center;padding:24px;overflow:auto;background:radial-gradient(90% 80% at 50% 0%,var(--accw),transparent 70%),var(--card2)}",
    ".wk-cc{max-width:540px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:26px 28px;box-shadow:var(--shadow);display:grid;gap:12px;justify-items:start}",
    ".wk-cc h3{font:800 20px/1.3 var(--font);color:var(--text)}.wk-cc p{font-size:13.5px;line-height:1.65;color:var(--text2)}.wk-cc .e{justify-self:stretch;margin:0}",
    ".wk .wk-cc ol{padding:0;list-style:none;display:flex;gap:8px;flex-wrap:wrap}",
    ".wk-cc ol li{display:flex;align-items:center;gap:6px;border:1px solid var(--line2);border-radius:999px;padding:5px 11px;font-weight:700;font-size:12px;color:var(--text2)}.wk-cc ol li.done{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 40%,transparent)}",
    ".wk-cc ol li svg{width:15px;height:15px;fill:none;stroke:var(--acc);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.wk-cc ol li.done svg{stroke:var(--ok)}",
    ".wk-cc .wk-cnote{font-size:12px;color:var(--muted)}",
    ".wk-logo,.wk-okic{width:44px;height:44px;border-radius:14px;display:grid;place-items:center}.wk-logo{background:linear-gradient(135deg,var(--acc),var(--acc2))}.wk-okic{background:var(--okw)}",
    ".wk-logo svg{width:24px;height:24px;fill:none;stroke:#fff;stroke-width:2.3;stroke-linecap:round;stroke-linejoin:round}",
    ".wk-okic svg{width:24px;height:24px;fill:none;stroke:var(--ok);stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}",
    ".wk-cc .wizspin{width:34px;height:34px;border-width:4px}.wk-cbtns{display:flex;gap:8px;flex-wrap:wrap}",
    ".wk-primary{border:0;background:var(--acc);color:#fff!important;font-weight:800;border-radius:11px;padding:10px 20px;cursor:pointer;box-shadow:0 8px 18px -10px var(--acc)}.wk-primary:hover:not(:disabled){filter:brightness(1.07)}.wk-primary:disabled{opacity:.45;cursor:default;box-shadow:none}",
    ".wk-ghostb{border:1px solid var(--line2);background:var(--card);border-radius:11px;padding:9px 16px;cursor:pointer;font-weight:700;color:var(--text2)!important}.wk-ghostb:disabled{opacity:.45;cursor:default}",
    // the apps, as an ordinary site draws its own
    ".wk-app{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--card2);color:var(--text);font:400 13.5px/1.45 var(--font);-webkit-user-select:none;user-select:none}",
    ".wk-app svg{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.wk-ic{width:16px;height:16px;flex:none}",
    ".wk-top{height:54px;flex:none;display:flex;align-items:center;gap:16px;padding:0 18px;background:var(--card);border-bottom:1px solid var(--line)}",
    ".wk-mark{display:flex;align-items:center;gap:9px;font-weight:800;font-size:15px;white-space:nowrap}",
    ".wk-mic{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;background:var(--t1);color:var(--t1i)}.wk-mic svg{width:16px;height:16px}",
    ".wk-search{flex:1;max-width:340px;height:36px;border:1px solid var(--line2);border-radius:10px;display:flex;align-items:center;gap:8px;padding:0 11px;background:var(--card2);color:var(--muted)}",
    ".wk-search svg{width:16px;height:16px;flex:none}.wk-search input{border:0;outline:0;background:transparent;flex:1;min-width:0;color:var(--text)}",
    ".wk-dd{position:relative}.wk-dd-l{color:var(--muted)}",
    ".wk-dd-b{display:flex;align-items:center;gap:6px;height:34px;padding:0 10px;border:1px solid var(--line2);border-radius:9px;background:var(--card);cursor:pointer;white-space:nowrap}.wk-dd-b:disabled{opacity:.5;cursor:default}",
    ".wk-dd-m{position:absolute;top:calc(100% + 4px);inset-inline-end:0;min-width:100%;z-index:20;background:var(--card);border:1px solid var(--line2);border-radius:11px;box-shadow:var(--shadow);padding:5px;display:grid}",
    ".wk-dd-o{border:0;background:transparent;text-align:start;padding:7px 10px;border-radius:8px;cursor:pointer;white-space:nowrap}.wk-dd-o:hover{background:var(--accw)}.wk-dd-o.on{font-weight:800;color:var(--acc)!important}",
    ".wk-shop{flex:1;min-height:0;display:grid;grid-template-columns:184px minmax(0,1fr);position:relative}",
    ".wk-filters{padding:18px 16px;border-inline-end:1px solid var(--line);background:var(--card);overflow:auto;display:grid;align-content:start;gap:4px}",
    ".wk-fh{font-size:11.5px;font-weight:800;color:var(--muted);letter-spacing:.04em;text-transform:uppercase;margin:10px 0 4px}.wk-fh:first-child{margin-top:0}.cg[dir=rtl] .wk-fh{letter-spacing:0}",
    ".wk-ck{display:flex;align-items:center;gap:8px;padding:5px 4px;border-radius:7px;cursor:pointer}.wk-ck:hover{background:var(--row)}.wk-ck input{width:16px;height:16px;margin:0;accent-color:var(--acc);cursor:pointer}",
    ".wk-catalog{display:flex;flex-direction:column;min-height:0;min-width:0}.wk-catbar{display:flex;align-items:center;gap:12px;padding:12px 18px 8px}.wk-cnt{flex:1;color:var(--muted);font-size:12.5px}",
    ".wk-grid{flex:1;min-height:0;overflow:auto;padding:4px 18px 18px;display:grid;grid-template-columns:repeat(auto-fill,minmax(152px,1fr));gap:12px;align-content:start}",
    ".wk-pc{background:var(--card);border:1px solid var(--line);border-radius:13px;padding:10px;display:flex;flex-direction:column;gap:6px}.wk-pc h4{font:700 13px/1.35 var(--font);color:var(--text)}",
    ".wk-pt{height:70px;border-radius:9px;display:grid;place-items:center}.wk-pt svg{width:34px;height:34px;stroke-width:1.7}",
    ".wk-pt.c1{background:var(--t1);color:var(--t1i)}.wk-pt.c2{background:var(--t2);color:var(--t2i)}.wk-pt.c3{background:var(--t3);color:var(--t3i)}.wk-pt.c4{background:var(--t4);color:var(--t4i)}",
    ".wk-stars{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted)}.wk-stars em{font-style:normal}",
    ".wk-st{position:relative;display:inline-block;letter-spacing:1px;line-height:1;font-size:13px}.wk-stb{color:var(--line2)}.wk-stf{position:absolute;inset-inline-start:0;top:0;overflow:hidden;white-space:nowrap;color:var(--star)}",
    ".wk-pr{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:auto}.wk-pr b{font:800 15px/1 var(--font)}",
    ".wk-addb{border:1px solid var(--line2);background:var(--card);border-radius:8px;padding:5px 9px;cursor:pointer;font-weight:700;font-size:12px;color:var(--acc)!important}.wk-addb:hover{background:var(--accw)}.wk-addb.did{background:var(--okw);color:var(--ok)!important;border-color:transparent}",
    ".wk-cartb{margin-inline-start:auto;display:flex;align-items:center;gap:8px;height:36px;padding:0 12px;border:1px solid var(--line2);border-radius:10px;background:var(--card);cursor:pointer;font-weight:700}.wk-cartb svg{width:16px;height:16px}",
    ".wk-badge{min-width:20px;height:20px;border-radius:999px;background:var(--acc);color:#fff;font-size:11px;display:grid;place-items:center;padding:0 5px}",
    ".wk-drawer{position:absolute;inset-block:0;inset-inline-end:0;width:300px;background:var(--card);border-inline-start:1px solid var(--line2);box-shadow:var(--shadow);display:flex;flex-direction:column;z-index:15}",
    ".wk-drh{display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid var(--line);font-weight:800;font-size:14px}",
    ".wk-x{width:30px;height:30px;border:0;border-radius:9px;background:transparent;display:grid;place-items:center;cursor:pointer;color:var(--muted)!important}.wk-x:hover{background:var(--row)}.wk-x svg{width:16px;height:16px}",
    ".wk-drl{flex:1;overflow:auto;padding:8px 16px;display:grid;align-content:start;gap:8px}",
    ".wk-ci{display:flex;align-items:center;gap:10px;padding:8px;border:1px solid var(--line);border-radius:10px}.wk-ci .wk-pt{height:38px;width:38px;flex:none;border-radius:8px}.wk-ci .wk-pt svg{width:20px;height:20px}",
    ".wk-cit{flex:1;min-width:0}.wk-cit b{display:block;font-size:12.5px}.wk-cit span{font-size:12px;color:var(--muted)}",
    ".wk-rmv{border:0;background:transparent;color:var(--bad)!important;font-weight:700;font-size:12px;cursor:pointer;padding:4px 6px;border-radius:7px}.wk-rmv:hover{background:var(--badw)}",
    ".wk-drf{border-top:1px solid var(--line);padding:14px 16px;display:grid;gap:10px}.wk-tot{display:flex;justify-content:space-between;font-weight:700}",
    ".wk-drmsg{font-size:12px;font-weight:700}.wk-drmsg.bad{color:var(--bad)}.wk-drmsg.ok{color:var(--ok)}.wk-empty{color:var(--muted);font-size:12.5px;padding:14px 0}",
    ".wk-mail{flex:1;min-height:0;display:grid;grid-template-columns:178px minmax(0,1.1fr) minmax(0,1fr);position:relative}",
    ".wk-folders{padding:12px 10px;background:var(--card);border-inline-end:1px solid var(--line);display:grid;align-content:start;gap:2px}",
    ".wk-fold{display:flex;align-items:center;gap:9px;padding:8px 10px;border:1.5px solid transparent;border-radius:9px;background:transparent;cursor:pointer;text-align:start}.wk-fold:hover{background:var(--row)}.wk-fold svg{width:16px;height:16px;flex:none}",
    ".wk-fold.on{background:var(--accw);color:var(--acc)!important;font-weight:800}.wk-fold.drop{border-color:var(--acc);background:var(--accw)}.wk-fold span{flex:1}.wk-fc{font-size:11px;color:var(--muted);font-weight:700}",
    ".wk-mlist{overflow:auto;border-inline-end:1px solid var(--line);background:var(--card);min-width:0}",
    ".wk-mrow{display:flex;gap:10px;align-items:flex-start;padding:11px 14px;border-bottom:1px solid var(--line);cursor:default}.wk-mrow:hover{background:var(--row)}.wk-mrow.sel{background:var(--accw)}",
    ".wk-mrow.unread .wk-mfrom,.wk-mrow.unread .wk-msubj{font-weight:800}.wk-mrow time{font-size:11.5px;color:var(--muted);white-space:nowrap}",
    ".wk-mstar{border:0;background:transparent;padding:3px;border-radius:7px;cursor:pointer;color:var(--faint)!important;flex:none}.wk-mstar svg{width:16px;height:16px;stroke-width:1.8}.wk-mstar.on{color:var(--star)!important}.wk-mstar.on svg{fill:currentColor}",
    ".wk-mtext{flex:1;min-width:0;display:grid;gap:1px}.wk-mfrom{font-size:12.5px}.wk-msubj{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".wk-msnip{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.wk-mempty{padding:30px 16px;color:var(--muted);text-align:center}",
    ".wk-preview{overflow:auto;padding:20px 22px;background:var(--card2);min-width:0}",
    ".wk-pvh{display:grid;gap:4px;padding-bottom:12px;border-bottom:1px solid var(--line);margin-bottom:12px}.wk-pvh h4{font:800 16px/1.35 var(--font)}.wk-pvh span{font-size:12px;color:var(--muted)}",
    ".wk-pva{display:flex;gap:8px;margin-top:6px}.wk-pvb{font-size:13.5px;line-height:1.7;color:var(--text2);display:grid;gap:10px}.wk-pvempty{display:grid;place-items:center;height:100%;color:var(--muted)}",
    ".wk-plink{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line2);background:var(--card);border-radius:9px;padding:7px 12px;cursor:pointer;font-weight:700;color:var(--acc)!important;justify-self:start}.wk-plink:hover{background:var(--accw)}.wk-plink svg{width:16px;height:16px}",
    ".wk-plink.did{background:var(--okw);color:var(--ok)!important;border-color:transparent}",
    ".wk-smallb{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line2);background:var(--card);border-radius:8px;padding:5px 9px;cursor:pointer;font-size:12px;font-weight:700;color:var(--text2)!important}.wk-smallb svg{width:14px;height:14px}",
    ".wk-ghost{position:absolute;z-index:30;pointer-events:none;background:var(--card);border:1px solid var(--acc);border-radius:9px;padding:6px 10px;font-weight:700;font-size:12px;box-shadow:var(--shadow);max-width:240px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transform:translate(10px,8px)}",
    ".wk-paper .wk-mark{font:700 18px/1 Georgia,'Times New Roman',serif}.cg[dir=rtl] .wk-paper .wk-mark{font:800 17px/1 var(--font)}",
    ".wk-pnav{display:flex;gap:18px;margin-inline-start:auto}.wk-pnav a{color:var(--muted);text-decoration:none;font-weight:600}.wk-pnav a:hover{color:var(--text)}",
    ".wk-art{flex:1;min-height:0;overflow:auto;display:grid;grid-template-columns:minmax(0,1fr) 230px;gap:28px;padding:22px 30px 30px;align-items:start}",
    ".wk-story{max-width:62ch}.wk .wk-story h2{font:800 26px/1.25 var(--font);margin:0 0 6px;color:var(--text)}.wk .wk-byl{font-size:12.5px;color:var(--muted);margin:0 0 14px}",
    ".wk .wk-fig{margin:0 0 16px}.wk-fig svg{width:100%;height:auto;border-radius:12px;stroke:none}.wk-fig figcaption{font-size:11.5px;color:var(--muted);margin-top:5px}",
    ".wk-body{display:grid;gap:14px;font-size:15.5px;line-height:1.8;color:var(--text2);cursor:text}.wk-w{border-radius:4px;padding:1px 0}.wk-w.sel{background:color-mix(in srgb,var(--acc) 26%,transparent);color:var(--text)}",
    ".wk-side{display:grid;gap:8px;position:sticky;top:0}.wk .wk-side h5{margin:6px 0 2px;font-size:11.5px;font-weight:800;color:var(--muted);letter-spacing:.04em;text-transform:uppercase}.cg[dir=rtl] .wk-side h5{letter-spacing:0}",
    ".wk-side ul{list-style:none;padding:0;display:grid;gap:2px}.wk-most a{font-weight:500;color:var(--text2)}",
    ".wk-side a{display:block;padding:7px 8px;border-radius:8px;color:var(--text);text-decoration:none;font-weight:600;font-size:13px;line-height:1.4}.wk-side a:hover{background:var(--row);color:var(--acc)}.wk-side a.vis{color:var(--acc)}",
    ".wk-sky{fill:var(--t1)}.wk-water{fill:color-mix(in srgb,#2b84e4 30%,var(--card))}.wk-bank{fill:color-mix(in srgb,#00b190 35%,var(--card))}.wk-deck{fill:var(--text2)}.wk .wk-arch{fill:none;stroke:var(--text2);stroke-width:6}",
    ".wk-set{flex:1;min-height:0;display:grid;grid-template-columns:200px minmax(0,1fr)}",
    ".wk-stabs{background:var(--card);border-inline-end:1px solid var(--line);padding:14px 10px;display:grid;align-content:start;gap:3px}",
    ".wk-stab{display:flex;align-items:center;gap:10px;padding:9px 11px;border:0;border-radius:9px;background:transparent;cursor:pointer;text-align:start;font-weight:600}.wk-stab:hover{background:var(--row)}.wk-stab svg{width:16px;height:16px;flex:none}",
    ".wk-stab.on{background:var(--accw);color:var(--acc)!important;font-weight:800}",
    ".wk-spane{display:flex;flex-direction:column;min-height:0;min-width:0}.wk-sbody{flex:1;overflow:auto;padding:20px 26px;display:grid;align-content:start;gap:4px}.wk .wk-sbody h3{font:800 17px/1.3 var(--font);margin:0 0 8px;color:var(--text)}",
    ".wk-srow{display:flex;align-items:center;gap:20px;padding:13px 0;border-bottom:1px solid var(--line)}.wk-sl{flex:1;min-width:0;display:grid;gap:1px}.wk-sl b{font-weight:700;font-size:13.5px}.wk-sl span{font-size:12px;color:var(--muted)}",
    ".wk-sw{width:40px;height:23px;border-radius:999px;border:0;background:var(--line2);position:relative;cursor:pointer;flex:none;transition:background .2s}",
    ".wk-sw i{position:absolute;top:3px;inset-inline-start:3px;width:17px;height:17px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:inset-inline-start .2s}",
    ".wk-sw[aria-checked=true]{background:var(--acc)}.wk-sw[aria-checked=true] i{inset-inline-start:20px}",
    ".wk-radios{display:flex;gap:8px;flex-wrap:wrap}.wk-ro{display:flex;align-items:center;gap:7px;border:1px solid var(--line2);background:var(--card);border-radius:9px;padding:7px 11px;cursor:pointer}",
    ".wk-ro i{width:15px;height:15px;border-radius:50%;border:2px solid var(--line2);flex:none}.wk-ro[aria-checked=true]{border-color:var(--acc);background:var(--accw)}.wk-ro[aria-checked=true] i{border:5px solid var(--acc)}",
    ".wk-sld{width:280px;max-width:100%;display:grid;gap:6px}.wk-sldt{position:relative;height:22px;cursor:pointer}",
    ".wk-sldt::before{content:'';position:absolute;inset-inline:0;top:9px;height:4px;border-radius:4px;background:var(--line2)}",
    ".wk-sldf{position:absolute;inset-inline-start:0;top:9px;height:4px;border-radius:4px;background:var(--acc)}",
    ".wk-sldk{position:absolute;top:2px;width:18px;height:18px;margin-inline-start:-9px;border-radius:50%;background:var(--card);border:3px solid var(--acc);box-shadow:0 2px 5px rgba(0,0,0,.2)}",
    ".wk-slds{display:flex;justify-content:space-between;font-size:11px;color:var(--muted)}.wk-sldv{font-weight:800;color:var(--text)}",
    ".wk-sws{display:flex;gap:9px}.wk-swc{width:26px;height:26px;border-radius:50%;border:2px solid var(--card);box-shadow:0 0 0 1.5px var(--line2);cursor:pointer;background:var(--c)}.wk-swc.on{box-shadow:0 0 0 2.5px var(--text)}",
    ".wk-inp{height:34px;border:1px solid var(--line2);border-radius:9px;padding:0 10px;display:flex;align-items:center;background:var(--card2);color:var(--text2);min-width:220px}",
    ".wk-save{flex:none;display:flex;align-items:center;gap:10px;padding:12px 26px;border-top:1px solid var(--line);background:var(--card)}.wk-savem{flex:1;font-size:12px;color:var(--muted)}.wk-savem.dirty{color:var(--acc);font-weight:700}",
    "@keyframes wk-flash{0%{background:var(--okw)}100%{background:var(--card2)}}",
    ".learn{position:fixed;z-index:2147483646;display:none;width:300px;max-width:calc(100vw - 16px);padding:12px 13px;border-radius:16px;background:var(--glass);-webkit-backdrop-filter:blur(14px) saturate(1.4);backdrop-filter:blur(14px) saturate(1.4);border:1px solid color-mix(in srgb,var(--ok) 45%,transparent);box-shadow:var(--shadow);font:500 12.5px/1.5 var(--font);color:var(--text);animation:cg-up .45s cubic-bezier(.2,.9,.25,1.1) both}",
    ".learn .lt{display:flex;align-items:center;gap:8px;margin-bottom:3px;font-weight:800;color:var(--text)}",
    ".learn .li{width:24px;height:24px;flex:none;border-radius:8px;display:grid;place-items:center;background:var(--okw);color:var(--ok)}",
    ".learn .li svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}",
    ".learn .lm{color:var(--muted);font-size:12px}",
    ".learn .lp{height:6px;margin-top:10px;border-radius:999px;background:var(--track);overflow:hidden}",
    ".learn .lp>i{display:block;height:100%;width:0;border-radius:inherit;background:linear-gradient(90deg,var(--ok),#22d3ee);transition:width .5s cubic-bezier(.2,.8,.2,1)}",
    ".learn .lb{display:flex;gap:8px;margin-top:11px}",
    ".learn button{border:0;border-radius:10px;padding:7px 13px;font:800 11.5px var(--font);cursor:pointer;transition:transform .15s,filter .2s}",
    ".learn button:hover:not(:disabled){transform:translateY(-1px)}.learn .go{background:var(--ok);color:#fff}.cg[data-theme=dark] .learn .go{color:#052e16}",
    ".learn .go:disabled{opacity:.6;cursor:default}.learn .gh{background:transparent;color:var(--muted);border:1px solid var(--line2)}",
    "@keyframes cg-in{from{opacity:0;transform:translateY(14px) scale(.97)}}@keyframes cg-up{from{opacity:0;transform:translateY(10px)}}",
    "@keyframes cg-fade{from{opacity:0}}@keyframes cg-pop{from{opacity:0;transform:translateY(16px) scale(.96)}}",
    "@keyframes cg-spin{to{transform:rotate(360deg)}}@keyframes cg-turn{from{transform:rotate(-90deg)}to{transform:rotate(270deg)}}",
    "@keyframes cg-breathe{0%{opacity:.6;transform:scale(1)}100%{opacity:0;transform:scale(2.7)}}",
    "@keyframes cg-ring{0%{opacity:.55;transform:scale(.86)}100%{opacity:0;transform:scale(1.35)}}",
    "@keyframes cg-scan{0%{top:-30%}100%{top:100%}}@keyframes cg-draw{to{stroke-dashoffset:0}}",
    "@keyframes cg-shine{to{left:130%}}@keyframes cg-shim{from{transform:translateX(-100%)}to{transform:translateX(100%)}}",
    "@keyframes cg-grow{to{transform:scaleX(.55)}}@keyframes cg-pt{0%,100%{transform:scale(1)}50%{transform:scale(1.12)}}",
    "@keyframes cg-popin{0%{transform:scale(.4)}100%{transform:scale(1)}}",
    "@keyframes cg-dbl{0%{opacity:.85;transform:scale(.45)}22%{opacity:0;transform:scale(1.2)}30%{opacity:.85;transform:scale(.45)}52%{opacity:0;transform:scale(1.2)}100%{opacity:0;transform:scale(1.2)}}",
    "@media (prefers-reduced-motion:reduce){.cg *,.cg *::before,.cg *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}",
  ].join("");

  // The panel, built when the script runs (2026-11-29; it used to wait for the SDK's scripts, see the end of this file),
  // and the windows (buildWindows), built in init once the scripts and the Arabic words are there, as before.
  function buildPanel() {
    var host = el("div"); host.id = "continuum-guard-host";
    // The HOST is the fixed anchor (bottom-right); the panel inside is normal-flow.
    // This way the panel's position never depends on its own `fixed` resolving
    // against a transformed ancestor (which put it up in the header before).
    host.style.cssText = "position:fixed;z-index:2147483647;right:16px;bottom:16px";
    // Attach to <html>, not <body>: a page whose <body> (or a wrapper) has a
    // transform/filter/backdrop-filter would otherwise become the containing block
    // for our position:fixed panel and pin it to that element (top-left) instead of
    // the viewport's bottom-right. <html> can't be a fixed-positioning containing block.
    (document.documentElement || document.body).appendChild(host);
    shadow = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    var st = el("style"); st.textContent = CSS; shadow.appendChild(st);
    // One root carries the language (lang, dir) and the colours (data-theme); the host, which the page's own CSS can
    // reach, carries nothing but its position.
    rootEl = el("div", "cg"); shadow.appendChild(rootEl);
    applyLook();

    var panel = el("div", "panel" + (SNAP ? " still" : "")); panelEl = panel;
    panel.setAttribute("role", "region"); panel.setAttribute("aria-label", "Continuum");
    var hd = el("div", "hd");
    logoEl = el("span", "logo"); logoEl.innerHTML = svg("logo") + '<span class="rp"></span>';
    var ttl = el("span", "ttl"), sum = el("span", "sum");
    ttl.appendChild(el("b", null, "Continuum"));
    sumDotEl = el("span", "sdot"); sumEl = el("span"); sum.appendChild(sumDotEl); sum.appendChild(sumEl);
    sum.setAttribute("aria-live", "polite"); ttl.appendChild(sum);
    var cx = el("button", "cx"); cx.type = "button"; cx.innerHTML = svg("chevron");
    hd.appendChild(logoEl); hd.appendChild(ttl); hd.appendChild(cx);
    panel.appendChild(hd);
    var pbody = el("div", "pbody"), pin = el("div", "pin"), rows = el("div", "rows");
    KS = channelRow("keyboard", "Typing", "keystroke:", reinforceKeystroke, "Add typing samples", toggleKeystrokeCtl, "Typing protection");
    MS = channelRow("mouse", "Mouse", "mouse:", reinforceMouse, "Add mouse samples", toggleMouseCtl, "Mouse protection");
    kbEl = KS.st; ksAddEl = KS.add; ksToggleEl = KS.tgl; mouseEl = MS.st; msAddEl = MS.add; toggleEl = MS.tgl;
    // The work session still to do (2026-11-29): the mouse row says so, and a click on it opens the session where it was
    // left, as "+" does (showWorkRow).
    MS.st.addEventListener("click", function () { if (MS.state && MS.state.o && MS.state.o.go) reinforceMouse(); });
    rows.appendChild(KS.row); rows.appendChild(MS.row);
    pin.appendChild(rows); pbody.appendChild(pin); panel.appendChild(pbody); rootEl.appendChild(panel);
    setKb("mut", "idle"); setMouseRow("mut", "off");
    applyPanel();
    if (SNAP) paintSnapshot(SNAP);   // the last page's panel over the defaults, in the same frame

    // ---- collapse / expand (persisted) ----
    var collapsed = false; try { collapsed = localStorage.getItem(LS_COLLAPSE) === "1"; } catch (e) {}
    function applyCollapse() {
      panel.classList[collapsed ? "add" : "remove"]("collapsed");
      var k = collapsed ? "Expand" : "Collapse";
      cx.setAttribute("data-tt", k); cx.setAttribute("data-ta", k); cx.title = t(k); cx.setAttribute("aria-label", t(k));
      cx.setAttribute("aria-expanded", String(!collapsed));
    }
    cx.addEventListener("click", function (e) { e.stopPropagation(); collapsed = !collapsed; try { localStorage.setItem(LS_COLLAPSE, collapsed ? "1" : "0"); } catch (e2) {} applyCollapse(); setTimeout(clampPos, 450); });
    applyCollapse();

    // ---- drag by the header (persisted) ----
    // A placed panel stays whole inside the window: a position saved for a narrower panel (or a smaller window)
    // used to leave its switches past the right edge.
    function inside(l, tp) {
      var w = host.offsetWidth || 276, hh = host.offsetHeight || 60;
      return { left: Math.max(4, Math.min(window.innerWidth - w - 4, l)), top: Math.max(4, Math.min(window.innerHeight - hh - 4, tp)) };
    }
    function clampPos() {
      if (!host.style.left || host.style.left === "auto") return;   // still anchored to the corner
      var p = inside(parseFloat(host.style.left) || 0, parseFloat(host.style.top) || 0);
      host.style.left = p.left + "px"; host.style.top = p.top + "px";
    }
    try { var sp = JSON.parse(localStorage.getItem(LS_POS) || "null"); if (sp && sp.left != null) { host.style.left = sp.left + "px"; host.style.top = sp.top + "px"; host.style.right = "auto"; host.style.bottom = "auto"; clampPos(); } } catch (e) {}
    window.addEventListener("resize", clampPos);
    var dragging = false, ox = 0, oy = 0, sx = 0, sy = 0;
    hd.addEventListener("mousedown", function (e) {
      if (cx.contains(e.target)) return;
      var r = host.getBoundingClientRect(); ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      host.style.right = "auto"; host.style.bottom = "auto"; host.style.left = ox + "px"; host.style.top = oy + "px";
      dragging = true; e.preventDefault();
    });
    window.addEventListener("mousemove", function (e) {
      if (!dragging) return;
      var p = inside(ox + (e.clientX - sx), oy + (e.clientY - sy));
      host.style.left = p.left + "px"; host.style.top = p.top + "px";
    });
    window.addEventListener("mouseup", function () {
      if (!dragging) return; dragging = false;
      try { var r = host.getBoundingClientRect(); localStorage.setItem(LS_POS, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) })); } catch (e) {}
    });
  }

  function buildWindows() {
    // ---- the passkey step-up ----
    modalEl = el("div", "ov");
    modalEl.innerHTML = '<div class="card center" role="dialog" aria-modal="true"><button class="wizx" type="button">' + svg("x") + "</button>"
      + '<div class="brand"><span class="b2">' + svg("logo") + '</span>CONTINUUM</div><div class="hero"><div class="orb"></div></div>'
      + '<div class="t"></div><div class="d"></div><button class="b" type="button"></button><div class="e"></div></div>';
    modalBtnEl = modalEl.querySelector(".b"); modalErrEl = modalEl.querySelector(".e");
    var modalX = modalEl.querySelector(".wizx");
    modalX.addEventListener("click", doLogout);
    if (!cfg.loginUrl) modalX.style.display = "none";   // nowhere to send the user: the passkey is the way out
    modalBtnEl.addEventListener("click", stepUp); rootEl.appendChild(modalEl);
    modalText("Identity check required", "Your recent activity no longer matches your profile. Verify with your passkey to continue.", "Verify with passkey", "finger");

    wizEl = el("div", "ov"); rootEl.appendChild(wizEl); // onboarding wizard overlay

    // Floating adaptive-learning prompt (positioned above the active text field).
    learnEl = el("div", "learn"); learnEl.setAttribute("role", "status");
    learnEl.innerHTML = '<div class="lt"><span class="li">' + svg("refresh") + "</span><span>" + h("Your typing looks like you") + "</span></div>"
      + '<div class="lm">' + h("Add this clean sample so your model keeps learning your rhythm.") + '</div><div class="lp"><i></i></div>'
      + '<div class="lb"><button class="go" type="button">' + h("Contribute sample") + '</button><button class="gh" type="button" data-t="Not now">' + h("Not now") + "</button></div>";
    learnEl.querySelector(".go").addEventListener("click", function () { if (learnMode === "retrain") retrainWithPasskey(); else contributeSample(); });
    learnEl.querySelector(".gh").addEventListener("click", function () { dismissLearn(); });
    rootEl.appendChild(learnEl);
    // The real-use mouse sample question (learning from real use, stage 1), bottom right, after a verified passkey.
    useEl = el("div", "learn"); useEl.setAttribute("role", "status");
    useEl.style.right = "16px"; useEl.style.bottom = "16px";
    useEl.innerHTML = '<div class="lt"><span class="li">' + svg("mouse") + "</span><span>" + h("Record your real mouse use?") + '</span></div><div class="lm"></div>'
      + '<div class="lp"><i></i></div><div class="lb"><button class="go" type="button">' + h("Record") + '</button><button class="gh" type="button">' + h("Not now") + "</button></div>";
    useEl.querySelector(".go").addEventListener("click", startUseSample);
    useEl.querySelector(".gh").addEventListener("click", function () { useOffer = null; hideUse(); });
    rootEl.appendChild(useEl);
    // A first mouse enrolment's samples being collected from ordinary use (MOUSE_ENROL_FROM=use), or waiting for the
    // passkey: how far it is, then the passkey (drawMouseUse). Top right, clear of the panel.
    museEl = el("div", "learn"); museEl.setAttribute("role", "status"); museEl.id = "cgmuse";
    museEl.style.right = "16px"; museEl.style.top = "16px";
    museEl.innerHTML = '<div class="lt"><span class="li">' + svg("mouse") + '</span><span class="ltt"></span></div><div class="lm"></div>'
      + '<div class="lp"><i></i></div><div class="lb"><button class="go" type="button"></button><button class="gh" type="button"></button></div>'
      + '<div class="le" style="display:none;margin-top:8px;font-size:12px;color:#dc2626"></div>';
    museEl.querySelector(".go").addEventListener("click", function () { confirmMouseUse(museEl.querySelector(".le"), this); });
    museEl.querySelector(".gh").addEventListener("click", function () {
      if (mouseUse && mouseUse.ready) useReadyLater = true;
      else { useCardHidden = true; try { sessionStorage.setItem(SS_USE_HIDE, "1"); } catch (e) {} }
      drawMouseUse();
    });
    rootEl.appendChild(museEl);
    // Keep the prompt glued to the field as the page scrolls/resizes.
    window.addEventListener("scroll", positionLearn, true);
    window.addEventListener("resize", positionLearn);
  }

  // One channel's line in the panel: a ring (its progress, in the colour of its state) around the channel's icon,
  // the label, the status, "+" (add samples) and the switch. The status starts with the channel's name for screen
  // readers ("keystroke: verified"), hidden on screen where the label says it.
  function channelRow(icon, label, prefix, onAdd, addTitle, onToggle, toggleLabel) {
    var row = el("div", "row mut"), ring = el("span", "ring");
    ring.innerHTML = '<svg class="r" viewBox="0 0 36 36" aria-hidden="true"><circle class="tr" cx="18" cy="18" r="15.9155"/>'
      + '<circle class="pr" cx="18" cy="18" r="15.9155" pathLength="100"/></svg><span class="ic">' + svg(icon) + "</span>";
    var info = el("span", "info"), lbl = el("span", "lbl", t(label)), stEl = el("span", "st mut");
    lbl.setAttribute("data-t", label);
    info.appendChild(lbl); info.appendChild(stEl);
    var add = el("button", "add"); add.type = "button"; add.innerHTML = svg("plus");
    add.setAttribute("data-tt", addTitle); add.setAttribute("data-ta", addTitle); add.title = t(addTitle); add.setAttribute("aria-label", t(addTitle));
    add.addEventListener("click", onAdd);
    var tg = el("button", "tgl", "off"); tg.type = "button"; tg.setAttribute("role", "switch"); tg.setAttribute("aria-checked", "false");
    tg.setAttribute("data-ta", toggleLabel); tg.setAttribute("aria-label", t(toggleLabel));
    tg.addEventListener("click", onToggle);
    row.appendChild(ring); row.appendChild(info); row.appendChild(add); row.appendChild(tg);
    var pr = ring.querySelector(".pr"); pr.style.strokeDashoffset = "100";
    return { row: row, pr: pr, st: stEl, add: add, tgl: tg, prefix: prefix, state: null };
  }

  function applyLook() {
    LANG = lookHold ? lookHold.lang : resolveLang(LANG_PREF); THEME = lookHold ? lookHold.theme : resolveTheme(THEME_PREF);
    if (!rootEl) return;
    rootEl.setAttribute("lang", LANG); rootEl.setAttribute("dir", LANG === "ar" ? "rtl" : "ltr"); rootEl.setAttribute("data-theme", THEME);
  }
  // The language or the colours changed (the organisation's settings arrived, or the device changed mode): load the
  // Arabic when needed, then redraw the panel's own words. A window already open keeps its words until it redraws.
  function relook() { return loadLang().then(redraw); }
  function redraw() {
    applyLook();
    if (!rootEl) return;
    var each = function (sel, f) { var n = rootEl.querySelectorAll(sel); for (var i = 0; i < n.length; i++) f(n[i]); };
    each("[data-t]", function (n) { n.textContent = t(n.getAttribute("data-t")); });
    each("[data-tt]", function (n) { n.title = t(n.getAttribute("data-tt")); });
    each("[data-ta]", function (n) { n.setAttribute("aria-label", t(n.getAttribute("data-ta"))); });
    if (KS && KS.state) drawRow(KS);
    if (MS && MS.state) drawRow(MS);
    drawMouseUse();
    updateSummary();
    if (workHook) workHook();   // a work session on screen follows the new language (mouseWorkFlow)
  }

  // ---- the panel handed from one page of the tab to the next (SS_PANEL, 2026-11-29) ----
  // What the panel shows, as paintSnapshot draws it on the next page: the two rows (their state, as setRow keeps it), the
  // summary, the switches and which controls are shown, the language and colours, and, in Arabic, the panel's own words.
  // Typing starts again on the next page unless its carry goes with it (ksGoesOn, SS_KS_CARRY), so without one its row is
  // written as it will be there.
  var PANEL_WORDS = ["Typing", "Mouse", "keystroke:", "mouse:", "Add typing samples", "Add mouse samples", "Typing protection", "Mouse protection",
    "Collapse", "Expand", "type {n} characters to start"];
  function panelSnapshot(ksGoesOn) {
    // go: the status is a link (the work session still to do), so the next page draws it as one too
    var row = function (ch) { var st = ch && ch.state; return st ? { cls: st.cls, text: st.text, vars: st.o.vars || null, pct: st.o.pct != null ? st.o.pct : null, prog: st.prog, go: !!st.o.go } : null; };
    var shown = function (n) { return !!n && n.style.display !== "none"; }, on = function (n) { return !!n && n.classList.contains("on"); };
    var s = { v: 1, at: Date.now(), lang: LANG, theme: THEME, hide: panelEl.style.display === "none", ks: row(KS), ms: row(MS),
      sum: { cls: String(sumDotEl.className).replace(/^sdot\s*/, "") || "mut", key: sumEl.getAttribute("data-t") || "" },
      ksOn: on(ksToggleEl), msOn: on(toggleEl), ksAdd: shown(ksAddEl), ksSwitch: shown(ksToggleEl), msAdd: shown(msAddEl), msSwitch: shown(toggleEl) };
    if (!ksGoesOn && started && ksOn && !ksBuilding && !locked && !signedOut && cfg.keystroke !== "off" && s.ks && s.ks.cls !== "mut") s.ks = { cls: "col", text: "type {n} characters to start", vars: { n: KS_MIN_CHARS }, pct: null, prog: 0 };
    var d = LANG === "ar" ? window.continuumGuardAR : null;
    if (d) {
      s.dict = {};
      PANEL_WORDS.concat([s.sum.key, s.ks && s.ks.text, s.ms && s.ms.text]).forEach(function (k) { if (k && typeof d[k] === "string") s.dict[k] = d[k]; });
    }
    return s;
  }
  // The last page's panel, read when the script starts (readHandOver), drawn at once and without its entrance. A row's
  // words go into the page as markup (drawRow), so a stored one is taken only if it has none.
  function snapshotFrom(o) {
    var plain = function (x) { return typeof x === "string" && !/[<>]/.test(x); };
    var rowOk = function (r) { return !r || (plain(r.text) && plain(r.cls) && (r.vars == null || typeof r.vars === "object")); };
    if (!o || o.v !== 1 || !recent(o.at, CARRY_NAV_MS) || !rowOk(o.ks) || !rowOk(o.ms)) return null;
    if (o.lang !== "en" && o.lang !== "ar") return null;
    if (o.theme !== "light" && o.theme !== "dark") return null;
    var dict = null;
    if (o.dict && typeof o.dict === "object") { dict = {}; for (var k in o.dict) if (Object.prototype.hasOwnProperty.call(o.dict, k) && plain(o.dict[k])) dict[k] = o.dict[k]; }
    o.dict = dict;
    return o;
  }
  function paintSnapshot(s) {
    var row = function (ch, r) {
      if (!r) return;
      ch.state = { cls: r.cls, text: r.text, o: { vars: r.vars || null, pct: r.pct != null && isFinite(r.pct) ? Number(r.pct) : null, go: r.go === true }, prog: Math.max(0, Math.min(1, Number(r.prog) || 0)) };
      drawRow(ch);
    };
    row(KS, s.ks); row(MS, s.ms);
    var sw = function (tg, on) { if (tg) { tg.className = "tgl" + (on ? " on" : ""); tg.textContent = on ? "on" : "off"; tg.setAttribute("aria-checked", String(!!on)); } };
    sw(ksToggleEl, s.ksOn); sw(toggleEl, s.msOn);
    var show = function (n, v) { if (n) n.style.display = v ? "" : "none"; };
    show(ksAddEl, s.ksAdd); show(ksToggleEl, s.ksSwitch); show(msAddEl, s.msAdd); show(toggleEl, s.msSwitch);
    panelEl.style.display = s.hide ? "none" : "";
    if (s.sum && typeof s.sum.key === "string" && s.sum.key) { sumDotEl.className = "sdot " + String(s.sum.cls || "mut"); sumEl.setAttribute("data-t", s.sum.key); sumEl.textContent = t(s.sum.key); }
  }
  if (darkMq) {
    var onScheme = function () { if (THEME_PREF === "auto") applyLook(); };
    if (darkMq.addEventListener) darkMq.addEventListener("change", onScheme); else if (darkMq.addListener) darkMq.addListener(onScheme);
  }

  // The panel's one-line summary under its title, from the two channels.
  function updateSummary() {
    if (!sumEl) return;
    var k = KS && KS.state ? KS.state.cls : "mut", m = MS && MS.state ? MS.state.cls : "mut", has = function (c) { return k === c || m === c; };
    var cls = signedOut || locked || has("bad") ? "bad" : has("warn") ? "warn" : has("ok") ? "ok" : has("col") ? "col" : "mut";
    var key = signedOut ? "Signed out" : locked ? "Locked: verify it's you" : cls === "bad" ? "Attention needed" : cls === "warn" ? "Watching closely"
      : cls === "ok" ? "Protected" : cls === "col" ? "Getting ready" : "Standing by";
    sumDotEl.className = "sdot " + cls; sumEl.setAttribute("data-t", key); sumEl.textContent = t(key);
  }

  // A check is on its way: the logo's line runs once and a ring goes out from it.
  function pulse() {
    if (!logoEl) return;
    play(logoEl.querySelector(".beat"), [{ strokeDashoffset: 44 }, { strokeDashoffset: 0 }], { duration: 900, easing: "ease-out" });
    play(logoEl.querySelector(".rp"), [{ opacity: 0.7, transform: "scale(.9)" }, { opacity: 0, transform: "scale(1.5)" }], { duration: 900, easing: "ease-out" });
  }
  // Last scored verdict per channel, kept so TRANSIENT states ("analyzing…", "checking…")
  // can still show it. Dropping the number mid-check made the panel look like it had lost
  // track of the user, when in fact the previous verdict is exactly what is still in force
  // until the next one lands.
  var lastKsPct = null, lastMousePct = null;
  // A channel's state. cls: ok | col (collecting) | warn | bad | mut; text: English with {slots}, shown in the panel's
  // language; o.vars fill the slots, o.pct is the last score (after the text), o.prog 0..1 fills the ring, o.busy
  // spins it while a check is on its way, o.keep stays in the previous colour and ring (between checks the last
  // verdict still holds), o.go makes the status a link to what it names (showWorkRow). Kept, so a change of language
  // redraws it.
  function setRow(ch, cls, text, o) {
    if (!ch) return;
    o = o || {};
    var prev = ch.state;
    if (o.keep && prev) { cls = prev.cls; if (o.prog == null) o.prog = prev.prog; }
    var prog = o.prog != null ? o.prog : cls === "ok" || cls === "bad" ? 1 : cls === "mut" ? 0 : prev ? prev.prog : 0;
    ch.state = { cls: cls, text: text, o: o, prog: Math.max(0, Math.min(1, Number(prog) || 0)) };
    drawRow(ch, prev);
    if (cls === "bad" && (!prev || prev.cls !== "bad")) {
      play(panelEl, [{ transform: "translateX(0)" }, { transform: "translateX(-5px)" }, { transform: "translateX(5px)" }, { transform: "translateX(-3px)" }, { transform: "translateX(0)" }], { duration: 420, easing: "ease-in-out" });
    }
    updateSummary();
  }
  function drawRow(ch, prev) {
    var s = ch.state, o = s.o;
    ch.st.className = "st " + s.cls;
    ch.st.innerHTML = '<span class="sr">' + esc(t(ch.prefix)) + " </span>" + h(s.text, o.vars) + (o.pct != null ? ' · <b class="pct">' + Number(o.pct) + "%</b>" : "");
    ch.row.className = "row " + s.cls + (o.busy ? " busy" : "") + (o.go ? " go" : "");
    ch.pr.style.strokeDashoffset = String(100 - s.prog * 100);
    if (prev && prev.cls !== s.cls) play(ch.st, [{ opacity: 0.2, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 380, easing: "ease-out" });
  }
  function setKb(cls, text, o) { setRow(KS, cls, text, o); }
  function setMouseRow(cls, text, o) { setRow(MS, cls, text, o); }
  // The step-up window's words (English, shown in the panel's language) and its picture (finger: a passkey check;
  // door: signed out).
  function modalText(title, text, button, pic) {
    if (!modalEl) return;
    modalEl.querySelector(".t").textContent = t(title);
    modalEl.querySelector(".d").textContent = t(text);
    modalBtnEl.textContent = t(button);
    var x = modalEl.querySelector(".wizx"); x.title = t("Sign out"); x.setAttribute("aria-label", t("Sign out"));
    var orb = modalEl.querySelector(".orb");
    orb.className = "orb" + (pic === "door" ? " bad" : "");
    orb.innerHTML = (pic === "door" ? "" : '<span class="scan"></span>') + svg(pic === "door" ? "door" : "finger");
  }
  // A question in the panel's own window (window.confirm cannot follow its language or colours). Resolves true when
  // the user confirms.
  function confirmBox(title, text, ok) {
    return new Promise(function (resolve) {
      if (!cfmEl) { cfmEl = el("div", "ov"); rootEl.appendChild(cfmEl); }
      cfmEl.innerHTML = '<div class="card center" role="alertdialog" aria-modal="true"><div class="hero"><div class="orb bad">' + svg("trash") + "</div></div>"
        + '<div class="t">' + h(title) + '</div><div class="d">' + h(text) + '</div><div class="row2"><button class="b sec" type="button" id="cfmNo">'
        + h("Cancel") + '</button><button class="b bad" type="button" id="cfmYes">' + h(ok) + "</button></div></div>";
      function done(v) { cfmEl.style.display = "none"; cfmEl.innerHTML = ""; resolve(v); }
      cfmEl.querySelector("#cfmNo").addEventListener("click", function () { done(false); });
      cfmEl.querySelector("#cfmYes").addEventListener("click", function () { done(true); });
      cfmEl.style.display = "flex";
    });
  }
  var stepUpOnSuccess = null; // optional callback for external step-up requests
  function chain(a, b) { if (!a) return b || null; if (!b) return a; return function (x) { try { a(x); } catch (e) {} b(x); }; }
  var stepUpOnFail = null;    // optional callback for a failed attempt (requireStepUp's onFail)
  var onProbation = false;    // after a step-up: any suspicious verdict re-challenges (no grace) until a genuine one clears it
  // Show the single passkey step-up modal, with the REASON (which modality flagged it).
  // verdict: the check's answer, when there is one (a paste lock says so instead of blaming the rhythm).
  function showModal(modality, verdict) {
    // A lock: no movement from here on is the user's until the passkey says so. Nor is any from before it handed to the
    // next page (markBoundary): what the buffers hold may be the person the lock is about. Nor any typing (markKsBoundary).
    markBoundary(); markKsBoundary();
    abortUseSample();
    if (museEl) museEl.style.display = "none";   // the server drops what was collected around a lock (drawMouseUse)
    // The adaptive prompt sits above every window of the panel, and its sample would be refused while locked (2026-11-25).
    hideLearn();
    stepUpReason = modality === "mouse" ? "mouse" : "keystroke";
    if (!modalEl) return;
    if (signedOut) { modalEl.style.display = "flex"; updateSummary(); return; }   // a passkey cannot help until the user signs in again
    var pasted = !!(verdict && verdict.typingEvaluation && verdict.typingEvaluation.modelType === "paste-policy");
    modalText("Identity check required", pasted ? "Text was pasted into this field more times than allowed. Verify with your passkey to continue."
      : modality === "mouse" ? "Your mouse movement no longer matches your profile. Verify with your passkey to continue."
      : modality ? "Your typing rhythm no longer matches your profile. Verify with your passkey to continue."
      : "Your recent activity no longer matches your profile. Verify with your passkey to continue.", "Verify with passkey", "finger");
    modalEl.style.display = "flex";
    updateSummary();
  }
  function hideModal() { if (modalEl) { modalEl.style.display = "none"; modalErrEl.style.display = "none"; } }
  // Demo mode: the app's own sign-in has ended (its API answers 401, as after a restart of a server that keeps its
  // sessions in memory). No check can run until the user signs in again, so the checks stop, the panel says so instead
  // of a stale verdict, and the modal offers the sign-in page instead of a passkey that cannot be verified.
  var signedOut = false;
  function sessionEnded() {
    if (signedOut) return;
    signedOut = true;
    markBoundary(); markKsBoundary(); handOverBlocked = true;   // the next page (after the sign-in) starts from nothing
    stopMouse(); abortUseSample();
    setKb("bad", "signed out — sign in again");
    if (mouseOn) setMouseRow("bad", "signed out — sign in again");
    if (!modalEl) return;
    modalText("Signed out", "Your session has ended. Sign in again to continue.", "Sign in again", "door");
    modalErrEl.style.display = "none";
    modalEl.style.display = "flex";
  }

  // ---------- passkey WebAuthn (mode-aware) ----------
  function webauthn() { var w = window.SimpleWebAuthnBrowser; if (!w || !w.startAuthentication) throw new Error(t("Passkey library unavailable")); return w; }

  async function registerPasskey() {
    var W = webauthn();
    var opt = MODE === "gateway"
      ? await reqJson(EP.pkRegOpts, "POST", {})
      : await (async function () { var me = await req("/api/auth/me").then(function (r) { return r.json(); }); return reqJson("/api/webauthn/register/options", "POST", {}); })();
    if (!opt.ok) throw new Error(opt.d.error || t("Could not start registration"));
    var att = await W.startRegistration(opt.d);
    var done = MODE === "gateway"
      ? await reqJson(EP.pkRegDone, "POST", { credential: att })
      : await reqJson("/api/webauthn/register/complete", "POST", { credential: att });
    if (!done.ok) throw new Error(done.d.error || t("Registration failed"));
    return true;
  }

  // A bare passkey ceremony for authorising a DESTRUCTIVE action (profile reset). Deliberately
  // separate from stepUp(): that one is bound to the lock modal's UI and also resets the
  // trackers/counters to resume monitoring, none of which applies here. Resolves to the verified
  // answer only on a verified assertion. The server re-checks independently: the demo's backend its
  // fresh verification (middleware/requireFreshPasskey), the gateway the step-up token this answer
  // carries (2 minutes, once). This call exists to PROMPT the user, not to be the authorisation.
  async function verifyPasskeyForAction() {
    var W = webauthn(), opt, ver;
    if (MODE === "gateway") {
      opt = await reqJson(EP.pkAuthOpts, "POST", {});
      if (!opt.ok) throw new Error((opt.d && opt.d.error) || t("Could not start verification"));
      var as1 = await W.startAuthentication(opt.d);
      ver = await reqJson(EP.pkAuthDone, "POST", { challengeId: opt.d.challengeId, assertion: as1 });
    } else {
      var me = await req("/api/auth/me").then(function (r) { return r.json(); });
      opt = await reqJson("/api/webauthn/auth/options", "POST", { userId: me.userId });
      if (!opt.ok) throw new Error((opt.d && opt.d.error) || t("Could not start verification"));
      var as2 = await W.startAuthentication(opt.d);
      ver = await reqJson("/api/webauthn/auth/complete", "POST", { userId: me.userId, challengeId: opt.d.challengeId, assertion: as2 });
    }
    if (!ver.ok) throw new Error((ver.d && ver.d.error) || t("Verification failed"));
    // Every passkey verified is a boundary for the typing carried between pages (ca-service changes the user's carry
    // epoch at each one): nothing typed before it goes on to another page. This page keeps its own typing.
    markKsBoundary();
    return ver.d || {};
  }

  // Shared by both training popups. Order matters: confirm, then verify, then delete — the
  // user is told exactly what is about to be destroyed before the ceremony, and nothing is
  // deleted if they cancel the prompt or the assertion fails.
  async function resetProfile(kind, errEl, onDone) {
    var ask = kind === "mouse" ? "Delete your enrolled mouse movement profile?" : "Delete your enrolled typing rhythm profile?";
    if (!(await confirmBox(ask, "This cannot be undone: you will need to train again from scratch. You will be asked for your passkey to confirm.", "Delete"))) return;
    errEl.style.display = "none";
    try {
      var verified = await verifyPasskeyForAction();
      // Gateway mode: the gateway deletes a profile only with the step-up token of that verification.
      var r = await reqJson(kind === "mouse" ? EP.mouseReset : EP.ksReset, "POST", MODE === "gateway" ? { stepUpToken: verified.stepUpToken } : {});
      if (!r.ok) throw new Error((r.d && r.d.error) || t("Reset failed"));
      if (onDone) onDone(r.d);
    } catch (err) {
      errEl.textContent = (err && err.message) || t("Reset failed");
      errEl.style.display = "block";
    }
  }

  // ---- more samples for a trained profile (2026-11-25) ----
  // A trained profile takes no enrolment sample, or anyone at an open session could teach it their own behaviour. Its
  // user may add samples after the passkey ("Add samples" on the trained screens): the first enrolment stays in one
  // session, and a profile made in one sitting can be widened on another day. The passkey buys a grant from the
  // server, good for a quarter of an hour: the gateway returns it and it goes with each sample; the demo app's
  // backend keeps it in the session. Resolves to { token } (no token in demo mode), or null when the user cancelled
  // or the server refused, with the reason shown in errEl.
  // The samples wait on the server and reach the model only at the end, after the passkey is given a second time
  // (confirmTopUp, 2026-11-26): the grant alone let whoever sat down within its quarter of an hour finish the samples.
  var TOPUP_NOTE = "The passkey confirmation ran out before the samples were finished. Press “Add samples” to go on.";
  var TOPUP_CONFIRM = "Confirm with your passkey to add them to your model, and only if you made all of them yourself. Unconfirmed samples are removed after a quarter of an hour, and your model stays as it is.";
  var TOPUP_GONE = "These samples waited too long and were removed. Press “Add samples” to start again.";
  // a mouse top-up's tasks refused because it is not open any more (its hour ran out, it was confirmed, or it never opened)
  var TOPUP_ENDED = "This top-up has ended: it stays open for an hour after your passkey. Press “Add samples” to start again.";
  var topUpUntil = {}, topUpWas = {};
  async function startTopUp(kind, errEl) {
    errEl.style.display = "none";
    try {
      var verified = await verifyPasskeyForAction();
      var r = await reqJson(kind === "mouse" ? EP.mouseTopUp : EP.ksTopUp, "POST", MODE === "gateway" ? { stepUpToken: verified.stepUpToken } : {});
      if (!r.ok) throw new Error((r.d && (r.d.note || r.d.error)) || t("Verification failed"));
      topUpUntil[kind] = Date.now() + (Number(r.d && r.d.expiresInMs) || 15 * 60000);
      // open: the mouse top-up is open on the server for an hour, and its samples are the work session's four tasks
      // (mouseTopUpWork, 2026-11-30); never the user's ordinary use
      return { token: (r.d && r.d.topUpToken) || null, open: !!(r.d && r.d.open), topUp: (r.d && r.d.topUp) || null };
    } catch (err) {
      errEl.textContent = (err && err.message) || t("Verification failed");
      errEl.style.display = "block";
      return null;
    }
  }
  // The end of a top-up: the passkey again, then the server adds the waiting samples to the profile and rebuilds the
  // model. Resolves to the server's answer, or to null when the passkey was not given (the reason is shown in errEl and
  // the samples go on waiting).
  async function confirmTopUp(kind, errEl) {
    errEl.style.display = "none";
    try {
      var verified = await verifyPasskeyForAction();
      return await reqJson(kind === "mouse" ? EP.mouseTopUpConfirm : EP.ksTopUpConfirm, "POST", MODE === "gateway" ? { stepUpToken: verified.stepUpToken } : {});
    } catch (err) {
      errEl.textContent = (err && err.message) || t("Verification failed");
      errEl.style.display = "block";
      return null;
    }
  }
  // The movement in a mouse top-up's window is a sample's for the browser extension too, should it watch the same page:
  // while the window is open the page carries data-continuum-samples. An attribute, not an event: the extension's script
  // lives in another world. Any script on the page can write it, so the extension takes it as a request only: it sends
  // no mouse check from the page, and drops what it holds, only while the server says this user's top-up is open, and
  // until its end at the latest (extension/src/content.js sdkSamples, background.js topUpUntilFromServer).
  function samplesMark(on) {
    try { if (on) document.documentElement.setAttribute("data-continuum-samples", "mouse"); else document.documentElement.removeAttribute("data-continuum-samples"); } catch (e) {}
  }
  // When an open top-up ends (the server's `until`: milliseconds, or an ISO time), or 0.
  function topUpTime(x) { var n = Number(x); if (n > 0) return n; var p = Date.parse(x); return isFinite(p) ? p : 0; }
  // While a channel's top-up screen is open that channel is not judged: the screen covers the page, the passkey was
  // verified to open it, and a model made in one sitting would turn its own top-up down (that is what the top-up is
  // for). The pause ends with the screen or with the grant, whichever comes first, and what was collected meanwhile is
  // dropped, so the samples' own movement or typing is never judged afterwards.
  function topUpPause(kind) {
    var on = !!topUpUntil[kind] && Date.now() < topUpUntil[kind] && wizEl.style.display !== "none" && !!wizEl.querySelector('[data-topup="' + kind + '"]');
    if (on) { topUpWas[kind] = true; return true; }
    if (topUpWas[kind]) {
      topUpWas[kind] = false;
      if (kind === "mouse") { dropCarry(); restartStream(); }
      else { dropKsCarry(); ksBufferAnew(); contribEndIdx = 0; lastCheckedWindowCount = 0; ksMissedWindow = false; ksPastePending = false; }
    }
    return false;
  }

  async function stepUp() {
    if (signedOut) { location.href = cfg.loginUrl; return; }
    modalErrEl.style.display = "none"; modalBtnEl.disabled = true; modalBtnEl.textContent = t("Verifying…");
    try {
      var W = webauthn(), opt, ver;
      if (MODE === "gateway") {
        opt = await reqJson(EP.pkAuthOpts, "POST", {}); if (!opt.ok) throw new Error(opt.d.error || t("Could not start verification"));
        var assertion = await W.startAuthentication(opt.d);
        ver = await reqJson(EP.pkAuthDone, "POST", { challengeId: opt.d.challengeId, assertion: assertion, reason: stepUpReason });
      } else {
        var me = await reqJson("/api/auth/me");
        if (me.status === 401 || !me.d.userId) { sessionEnded(); return; }
        opt = await reqJson("/api/webauthn/auth/options", "POST", { userId: me.d.userId }); if (!opt.ok) throw new Error(opt.d.error || t("Could not start verification"));
        var a2 = await W.startAuthentication(opt.d);
        ver = await reqJson("/api/webauthn/auth/complete", "POST", { userId: me.d.userId, challengeId: opt.d.challengeId, assertion: a2, reason: stepUpReason });
      }
      if (!ver.ok) throw new Error(ver.d.error || t("Verification failed"));
      // Clean resume after step-up: reset BOTH the trackers AND the per-modality
      // check counters, so the window baseline restarts from zero with the tracker.
      // (Resetting the tracker alone left lastCheckedWindowCount stale-high, which
      // silently froze keystroke checks until ~200 more keystrokes caught up.)
      // The unlock is a boundary for every page of the site: no step from before it is taken over by the next page
      // either, and no typing (markKsBoundary); the typing after it starts under the new mark (ksBufferAnew).
      markKsBoundary(); ksBufferAnew();
      contribEndIdx = 0;
      lastCheckedWindowCount = 0; checkInFlight = false; ksMissedWindow = false; ksPastePending = false;
      markBoundary(); restartStream();
      lastKsPct = null; lastMousePct = null;   // the verdict that caused the lock is over: no stale score beside the next "analyzing"
      locked = false; onProbation = true; hideModal(); setKb("ok", "verified ✓"); if (mouseOn) setMouseRow("ok", "watching");
      // The lock dropped the samples of ordinary use collected so far (the server): the collection starts again.
      if (mouseUse && !mouseUse.building) {
        if (mouseUse.kind === "enrol" && mouseHalf === "work") {
          // the samples of the work session that waited for the passkey went with the lock too (ca-service lib/lock.js):
          // the session again. Its checks stop, as in phase "work" (they collect nothing), so the row keeps its link.
          mouseUse = null; useReadyLater = false; mouseWork = { added: 0, needed: mouseWork.needed || 4 };
          if (obState) obState.mousePhase = "work";
          stopMouse(); mouseOn = false; updateToggle();
          showWorkRow();
        } else {
          mouseUse.added = 0; mouseUse.pending = 0; mouseUse.ready = false; useReadyLater = false;
          if (obState && mouseUse.kind === "enrol") obState.mousePhase = "use";
        }
      }
      drawMouseUse();
      stepUpOnFail = null;
      var verified = ver.d || {};
      if (stepUpOnSuccess) { var cb = stepUpOnSuccess; stepUpOnSuccess = null; try { cb(verified); } catch (e2) {} }
      openMousePending();   // a page asked for the mouse enrolment's window while the passkey came first (2026-11-29)
      offerUseSample(verified.mouseUseSample);
    } catch (e) {
      modalErrEl.textContent = e.message || t("Verification failed"); modalErrEl.style.display = "block";
      if (stepUpOnFail) { try { stepUpOnFail(e.message || t("Verification failed")); } catch (e3) {} }
    }
    finally { modalBtnEl.disabled = false; modalBtnEl.textContent = t(signedOut ? "Sign in again" : "Verify with passkey"); }
  }

  // `force` (post-step-up probation): re-challenge on a raw suspicious verdict too,
  // not only when the server flags requiresPasskeyChallenge (which it suppresses
  // during the warmup that a step-up's tracker reset re-enters).
  function maybeChallenge(d, modality, force) {
    if (d && d.enrolled === false) return false;
    // Probation (force) re-challenges on any suspicious verdict backed by REAL
    // scored windows — even during warmup. After a step-up the tracker resets and
    // re-enters warmup; the check then returns isSuspicious:true either because
    //   (a) no scorable window exists yet — a PLACEHOLDER (scoredWindowCount 0):
    //       firing here would loop a genuine user forever, so we must NOT; or
    //   (b) real windows scored low (scoredWindowCount > 0): a genuine user scores
    //       HIGH here, so a low score means the impostor is back — re-challenge at
    //       once with no grace, which is the whole point of probation.
    // A clean verdict clears probation (see runKsCheck).
    var scored = d && Number(d.scoredWindowCount) > 0;
    var trigger = (d && d.requiresPasskeyChallenge) || (force && d && d.isSuspicious && scored);
    if (trigger && !locked) { locked = true; showModal(modality, d); return true; }
    return false;
  }

  // ================= LEARNING FROM REAL USE (stage 1) =================
  // A passkey just verified means the movement right after it is the user's. When the server says a sample may be
  // recorded (ca-service lib/mouseUse.js: a trained mouse profile, at most one sample every few hours), the user is
  // asked; if they agree, a fresh recorder takes the next MOUSE_SAMPLE_WINDOWS windows of ordinary use and sends them.
  // They are stored for the evaluation and train nothing. The recorder starts only after the answer and is dropped at
  // any lock, so no movement from before the passkey or around a lock is ever sent.
  var stepUpReason = "keystroke", useOffer = null, useRec = null, useHideT = null;
  function hideUse() { clearTimeout(useHideT); if (useEl) useEl.style.display = "none"; }
  function showUse(mode, text) {
    if (!useEl) return;
    clearTimeout(useHideT);
    var m = useEl.querySelector(".lm"), b = useEl.querySelector(".lb"), p = useEl.querySelector(".lp>i");
    if (mode === "ask") {
      m.textContent = t("You just confirmed it's you. If you agree, keep using the page as usual: Continuum records about 16 s of your mouse movement (only how the pointer moves, nothing you type or click on). It is kept to test whether learning from real use lowers false passkey requests. Your profile does not change.");
      b.style.display = "flex"; p.style.width = "0";
      useHideT = setTimeout(function () { useOffer = null; hideUse(); }, Math.max(0, useOffer.until - Date.now()));
    } else if (mode === "rec") {
      m.textContent = t("Recording your movement… {s} of 16 s. Keep using the page as usual.", { s: text });
      b.style.display = "none";
    } else {
      m.textContent = text; b.style.display = "none"; p.style.width = "0";
      useHideT = setTimeout(hideUse, 6000);
    }
    useEl.style.display = "block";
  }
  function offerUseSample(o) {
    // Both modes: on a tenant's own pages its backend passes the offer and the sample on (the demo app: /api/mouse/use-sample).
    if (!EP.mouseUseSample || !o || !o.offer || !mouseOn || !window.mouseFeatures || !useEl) return;
    abortUseSample();
    // A few seconds short of the server's limit, so a sample that completes is never refused for arriving late.
    useOffer = { until: Date.now() + Math.max(0, Number(o.expiresInMs) || 0) - 5000, need: Number(o.sampleWindows) || MOUSE_SAMPLE_WINDOWS };
    showUse("ask");
  }
  function startUseSample() {
    var o = useOffer; useOffer = null;
    if (!o || Date.now() > o.until || locked) { hideUse(); return; }
    useRec = { tracker: window.mouseFeatures.createMouseTracker(document.documentElement), until: o.until, need: o.need, sending: false };
    useRec.iv = setInterval(useTick, 400);
    showUse("rec", 0);
  }
  function useTick() {
    var r = useRec;
    if (!r || r.sending) return;
    if (locked) { abortUseSample(); return; }
    if (Date.now() > r.until) { abortUseSample(); showUse("done", t("Not saved: the time for this sample ran out.")); return; }
    var w = window.mouseFeatures.stepsToWindows(window.mouseFeatures.eventsToSteps(r.tracker.getEvents()));
    var n = w ? w.length : 0;
    var bar = useEl.querySelector(".lp>i"); if (bar) bar.style.width = Math.min(100, Math.round((100 * n) / r.need)) + "%";
    if (n < r.need) { showUse("rec", Math.min(16, Math.floor((16 * n) / r.need))); return; }
    r.sending = true; clearInterval(r.iv); r.tracker.stop();
    reqJson(EP.mouseUseSample, "POST", { windows: w.slice(0, r.need) }).then(function (res) {
      if (useRec !== r) return;
      useRec = null;
      showUse("done", res.ok ? t("Saved, thank you.") : t("Not saved: {why}.", { why: (res.d && (res.d.note || res.d.error)) || t("refused") }));
    }).catch(function () { if (useRec === r) { useRec = null; showUse("done", t("Not saved: Continuum could not be reached.")); } });
  }
  function abortUseSample() {
    if (useRec) { clearInterval(useRec.iv); try { useRec.tracker.stop(); } catch (e) {} useRec = null; }
    useOffer = null;
    hideUse();
  }

  // ================= HALF OF A MOUSE ENROLMENT FROM ORDINARY USE (2026-11-27) =================
  // A mouse profile made in one sitting on the pad turned its own user down: on the pad a person moves slowly and
  // exactly, in ordinary use he does not. So the pad gives half of the samples, and the server takes the other half
  // from the windows this page's checks carry while there is no model to score them (ca-service lib/mouse.js
  // collectUse). The page goes on sending its checks, shows how far the collection is, and at the end asks for the
  // passkey: the user's word that the movement was his. Since 2026-11-29 this is the legacy flow (MOUSE_ENROL_FROM=use):
  // the second half is the work session's tasks. "Add samples" on a trained profile collected ordinary use this way from
  // 27 to 30 Nov; it now gives the work session's tasks too (mouseTopUpWork).
  //   mouseUse: { kind: "enrol", added, needed, pending, per, ready, building } while such samples are collected or
  //   wait; null otherwise. obState.mousePhase is the server's word for where the enrolment stands.
  var mouseUse = null, useCardHidden = false, useReadyLater = false, useBuildT = null, mouseEnrolledCbs = [];
  var SS_USE_HIDE = "continuum-guard-use-hide";
  try { useCardHidden = sessionStorage.getItem(SS_USE_HIDE) === "1"; } catch (e) {}
  var USE_CONFIRM_ENROL = "Confirm with your passkey to build your mouse model, and only if all the mouse movement since the pad was yours. Unconfirmed samples are removed after an hour.";
  var USE_GONE = "These samples waited too long and were removed. Carry on using the site: they are collected again.";
  // No model yet, the pad's samples on file: the checks feed the collection (or, after a work session, its samples wait
  // for the passkey: "confirm" either way).
  function mouseLearning() { return !!obState && !obState.mouse && (obState.mousePhase === "use" || obState.mousePhase === "confirm"); }
  // The pad is still to be done (a server from before the phases says only whether a model exists), or since 2026-11-29
  // the work session after it ("work"): both are the enrolment's own window.
  function mousePadNeeded(ob) { return cfg.mouse !== "off" && !!ob && !ob.mouse && (!ob.mousePhase || ob.mousePhase === "pad" || ob.mousePhase === "work"); }
  // The words that ask for the passkey at the end of a first enrolment: its second half was the work session or
  // ordinary use (mouseHalf).
  function enrolConfirmText() { return mouseHalf === "work" ? WORK_CONFIRM_ENROL : USE_CONFIRM_ENROL; }
  function useFrom(u, kind, ready) {
    u = u || {};
    var needed = Number(u.needed) || 4, added = Math.min(needed, Number(u.added) || 0);
    return { kind: kind, added: added, needed: needed, pending: Number(u.pendingWindows) || 0, per: Number(u.sampleWindows) || MOUSE_SAMPLE_WINDOWS,
      ready: ready != null ? !!ready : added >= needed, building: false };
  }
  function useProgress() { var m = mouseUse; return m ? Math.min(1, (m.added * m.per + (m.ready ? 0 : m.pending)) / (m.needed * m.per)) : 0; }
  // The panel's mouse row (an enrolment: there is no verdict to show yet) and the small card, from mouseUse.
  function drawMouseUse() {
    var m = mouseUse;
    if (!museEl) return;
    if (!m || locked || signedOut || !mouseOn) { museEl.style.display = "none"; return; }
    if (m.kind === "enrol") {
      if (m.building) setMouseRow("col", "building your model…", { busy: true, prog: 1 });
      else if (m.ready) setMouseRow("warn", "samples ready — confirm", { prog: 1 });
      else setMouseRow("col", "learning from your use {a}/{n}", { vars: { a: m.added, n: m.needed }, prog: useProgress() });
    }
    if (!(m.building || (m.ready ? !useReadyLater : !useCardHidden))) { museEl.style.display = "none"; return; }
    var tt = museEl.querySelector(".ltt"), lm = museEl.querySelector(".lm"), bar = museEl.querySelector(".lp>i"), lb = museEl.querySelector(".lb"),
      go = museEl.querySelector(".go"), gh = museEl.querySelector(".gh");
    bar.style.width = Math.round(100 * (m.building || m.ready ? 1 : useProgress())) + "%";
    if (m.building) {
      tt.textContent = t("Building your mouse model…");
      lm.textContent = t("Training on your samples, usually under a minute. You can leave this open.");
      lb.style.display = "none"; museEl.querySelector(".le").style.display = "none";
    } else if (m.ready) {
      tt.textContent = t("Your samples are ready");
      lm.textContent = t(enrolConfirmText());
      lb.style.display = "flex"; go.style.display = ""; go.textContent = t("Confirm with passkey"); gh.textContent = t("Later");
    } else {
      var v = { a: Math.min(m.added + 1, m.needed), n: m.needed };
      tt.textContent = t("Learning your mouse movement");
      lm.textContent = t("Carry on using the site as usual: sample {a} of {n} of your normal mouse movement. Your passkey is asked once when they are collected.", v);
      lb.style.display = "flex"; go.style.display = "none"; gh.textContent = t("Hide");
    }
    museEl.style.display = "block";
  }
  // The pad's last sample is on file (or was already): from here the samples are the user's ordinary use.
  function beginMouseUse(d) {
    mouseUse = useFrom(d && d.use, "enrol", !!d && d.phase === "confirm");
    useReadyLater = false;
    if (obState) obState.mousePhase = mouseUse.ready ? "confirm" : "use";
    // The page's own recorder holds the pad's movement: the samples of ordinary use start after it.
    dropCarry(); restartStream();
    if (started && cfg.mouse !== "off" && !mouseOn) setMouse(true);   // the checks carry the windows the server collects
    drawMouseUse();
  }
  // A check's answer while there is no model: the server collected its windows.
  function onMouseLearning(d) {
    var was = mouseUse;
    mouseUse = useFrom(d.use, "enrol", d.phase === "confirm");
    if (!was || was.ready !== mouseUse.ready) useReadyLater = false;
    if (obState) obState.mousePhase = mouseUse.ready ? "confirm" : "use";
    drawMouseUse();
  }
  // The end of the collection: the passkey, then the server moves the samples in and builds (or rebuilds) the model.
  // Resolves to the server's answer, or to null when the passkey was not given (the reason is shown in errEl).
  async function confirmMouseUse(errEl, btn) {
    var m = mouseUse;
    if (!m || !m.ready || m.building) return null;
    if (btn) btn.disabled = true;
    var r = await confirmTopUp("mouse", errEl);
    if (btn) btn.disabled = false;
    if (!r || mouseUse !== m) return r;
    if (r.status === 423) { drawMouseUse(); return r; }   // locked meanwhile: the passkey prompt is up (reqJson)
    if (r.ok && r.d && r.d.training) { m.building = true; drawMouseUse(); watchMouseBuild(); return r; }
    if (r.status === 409 && r.d && r.d.error === "topup_incomplete" && m.kind === "enrol" && (r.d.phase === "work" || mouseHalf === "work")) {
      // the work session's samples waited longer than an hour and were removed: the session again, from the first task
      // not on file, which says why (2026-11-29)
      var wk = r.d.work || {};
      mouseUse = null; useReadyLater = false; mouseWork = { added: Number(wk.added) || 0, needed: Number(wk.needed) || 4 };
      if (obState) obState.mousePhase = "work";
      if (mouseOn) { stopMouse(); mouseOn = false; updateToggle(); }
      drawMouseUse(); showWorkRow();
      mouseSamples(t(WORK_GONE));
      return r;
    }
    if (r.status === 409 && r.d && r.d.error === "topup_incomplete") {
      // they waited longer than an hour and were removed: the collection goes on
      m.ready = false; m.added = Math.min(m.needed, Number(r.d.topUp && r.d.topUp.added) || 0); m.pending = 0;
      if (obState && m.kind === "enrol") obState.mousePhase = "use";
      drawMouseUse();
      errEl.textContent = t(USE_GONE); errEl.style.display = "block";
      return r;
    }
    errEl.textContent = (r.d && (r.d.note || r.d.error)) || t("Verification failed");
    errEl.style.display = "block";
    return r;
  }
  // The server builds the model from its queue: ask until it is there. From then on the checks are scored.
  function watchMouseBuild() {
    clearTimeout(useBuildT);
    var m = mouseUse, since = Date.now();
    if (!m) return;
    (async function poll() {
      if (mouseUse !== m || !m.building) return;
      var d = {};
      try { var s = await reqJson(EP.mouseStatus); d = (s && s.d) || {}; } catch (e) {}
      if (mouseUse !== m) return;
      if (d.enrolled && !d.training) {
        mouseUse = null; useCardHidden = false; useReadyLater = false;
        try { sessionStorage.removeItem(SS_USE_HIDE); } catch (e2) {}
        if (obState) { obState.mouse = true; obState.mousePhase = "enrolled"; }
        markBoundary(); restartStream();   // the movement the model was built from is not judged by it
        drawMouseUse();
        // The row says so whether or not the mouse is on: a work session closed while its model was built (2026-11-29) left
        // the switch off and the row on "building…". What that window would have done next comes now (mouseBuiltNext).
        if (mouseOn) setMouseRow("ok", "watching"); else if (cfg.mouse !== "off") setMouseRow("mut", "off");
        var next = mouseBuiltNext; mouseBuiltNext = null;
        if (next) { try { next(); } catch (e4) {} }
        var cbs = mouseEnrolledCbs; mouseEnrolledCbs = [];
        cbs.forEach(function (cb) { try { cb(); } catch (e3) {} });
        return;
      }
      if (!d.training && d.trainingError) {
        mouseBuiltNext = null;
        // the mouse off (the switch, as a work session left it): the row asks for the passkey again ("+" opens it)
        if (!mouseOn && cfg.mouse !== "off") setMouseRow("warn", "samples ready — confirm", { prog: 1 });
        m.building = false; drawMouseUse();
        var le = museEl && museEl.querySelector(".le");
        if (le) { le.textContent = t("Building your model failed ({why})", { why: d.trainingError }); le.style.display = "block"; }
        return;
      }
      if (Date.now() - since < MOUSE_TRAIN_GIVE_UP_MS) useBuildT = setTimeout(poll, MOUSE_TRAIN_POLL_MS);
    })();
  }
  // A reset deleted the profile, its samples and whatever was being collected.
  function mouseWasReset() {
    markBoundary();
    mouseUse = null; clearTimeout(useBuildT); useReadyLater = false; mouseWork = { added: 0, needed: mouseWork.needed || 4 }; mouseBuiltNext = null;
    if (obState) { obState.mouse = false; obState.mousePhase = "pad"; }
    try { stopMouse(); } catch (e) {}
    mouseOn = false; updateToggle(); setMouseRow("mut", "not enrolled");
    drawMouseUse();
  }
  // After the pad's last sample: what happens next, said once.
  // m: the minutes of ordinary use the rest takes at least (the server's pace, 2026-11-29; 0 or absent: no pace)
  function padDoneWindow(n, onOk, m) {
    openWiz('<div class="hero"><div class="orb ok">' + svg("check") + '</div></div><div class="t">' + h("The pad is done ✓") + '</div><div class="d">'
      + (m > 0
        ? h("Now just use the site as usual for about {m} minutes. Continuum takes the other {n} samples from your normal mouse movement, spread over that time, then asks for your passkey once to build your mouse model.", { n: n, m: m })
        : h("Now just use the site as usual. Continuum takes the other {n} samples from your normal mouse movement, then asks for your passkey once to build your mouse model.", { n: n }))
      + '</div><button class="b" id="mgot">' + h("Got it") + "</button>", onOk, "center");
    wizEl.querySelector("#mgot").addEventListener("click", onOk);
  }
  // The "+ train" window while a first enrolment's samples of ordinary use are collected or wait for the passkey (or the
  // work session's wait for it, or are being built into the model).
  function renderMouseLearning() {
    if (endSampleFlow) endSampleFlow();
    openWiz('<div class="t" id="mlt"></div><div class="d" id="mld"></div><div class="bar"><i id="mlbar"></i></div>'
      + '<div class="row2"><button class="b" id="mconf" style="display:none">' + h("Confirm with passkey") + '</button><button class="b sec" id="mdone" style="flex:0 0 96px">' + h("Close") + "</button></div>"
      + '<div class="foot"><a href="#" id="mreset" class="danger">' + svg("trash") + h("Reset my mouse profile") + "</a></div>"
      + '<div class="e"></div>', closeWiz);
    var tt = wizEl.querySelector("#mlt"), dd = wizEl.querySelector("#mld"), bar = wizEl.querySelector("#mlbar"), conf = wizEl.querySelector("#mconf"), e = wizEl.querySelector(".e");
    wizEl.querySelector("#mdone").addEventListener("click", closeWiz);
    conf.addEventListener("click", function () { confirmMouseUse(e, conf).then(paint); });
    wizEl.querySelector("#mreset").addEventListener("click", function (ev) {
      ev.preventDefault();
      resetProfile("mouse", e, function () { mouseWasReset(); mouseSamples(); });
    });
    // repainted while the window is on screen: the count comes in with the checks' answers
    var iv = setInterval(paint, 600);
    function paint() {
      if (!tt.isConnected) { clearInterval(iv); return; }
      var m = mouseUse;
      if (!m) { clearInterval(iv); closeWiz(); return; }   // built meanwhile
      var v = { a: m.added, n: m.needed };
      bar.style.width = Math.round(100 * (m.building || m.ready ? 1 : useProgress())) + "%";
      conf.style.display = m.ready && !m.building ? "" : "none";
      if (m.building) {
        tt.textContent = t("Building your mouse model…");
        dd.textContent = t("Training on your samples, usually under a minute. You can leave this open.");
      } else if (m.ready) {
        tt.textContent = t("Your samples are ready");
        dd.textContent = t(enrolConfirmText());
      } else {
        tt.textContent = t("Your mouse model is learning from your use");
        dd.textContent = t("Samples of your normal use: {a} of {n}. Carry on as usual; your passkey is asked once they are collected.", v);
      }
    }
    paint();
  }

  // ================= ONBOARDING WIZARD =================
  var KS_ENROLL_SAMPLES = 5;
  // Enrolment passages: a fixed pool in A1 (beginner) English, the same as the browser extension's
  // own enrolment had. Enrolment must capture the user's NATURAL rhythm, so the text must never make
  // them stop to read, think or hunt for an unfamiliar word; fetched text (a random Wikipedia
  // summary, used here until Oct 2026) still did, and it made every enrolling page call a third
  // party. A local pool is simple every time, works offline, and sends nothing anywhere. The order
  // is shuffled per page, so the five samples get five different passages ("new text" moves on).
  // Each is long enough for the 100-keystroke gate below.
  // Sharing passages between users is harmless: the model's negatives come from the Aalto dataset,
  // not from other users (ca-service keystrokeSecurity.js), and duplicate-text refusal applies only
  // to free-typing contributions, not to these samples.
  var ENROL_PASSAGES = [
    "I get up early every day. I make a cup of tea and open the window. The birds sing in the tree near my house. I like to sit and drink my tea in the morning. After that I walk to work. I say hello to my friends on the way. We talk about the day and the weather. At night I read a book and go to sleep.",
    "My family is small but we are happy. My mum cooks good food for us. We eat dinner at the table every night. After we eat, we talk and we laugh. My dad likes to watch films. My sister plays with the dog in the garden. On the weekend we go to the park. We take some food and sit on the grass in the sun.",
    "I like to cook easy food at home. Today I make rice and eggs for lunch. First I wash the rice and put it in a pot. Then I cook the eggs in a pan. I add some salt and a little oil. When the food is ready, I sit down to eat. I drink a glass of water with my meal. Cooking is easy and fun for me every day.",
    "My friend and I like to walk in the park. We go there when the sun is out. We see many dogs and children play. The trees are tall and green. Some people sit on the grass and read. We walk near the lake and feed the birds. Then we buy ice cream from a small shop. We sit on a bench and talk for a long time.",
    "I work in a small shop near my home. I open the shop at nine in the morning. People come in to buy bread, milk, and fruit. I help them find the things they need. I like to talk to the people who come in. At noon I stop and eat a sandwich for lunch. In the afternoon more people come to the shop to buy things.",
    "The weather is nice today. The sun is out and the sky is blue. There are no clouds and there is no rain. I want to go for a walk in the park. I put on my shoes and a light coat. The air is warm and the wind is soft. I see many people out today. Some ride bikes and some walk their dogs on the long path.",
    "I like to read books in my free time. I have many books at home on a shelf. Some are about animals and some are about far away places. In the evening I sit in my chair and read. I make a cup of tea and turn on the lamp. The house is quiet and calm at night. I read for one hour and then I go to sleep.",
    "On Saturday I clean my house. First I open all the windows for fresh air. Then I wash the floor and the dishes. I put my clothes in the machine to wash. I make the bed and I clean the shelves. When the house is clean, I feel very good. After that I sit down and rest for a while and watch a film with my tea.",
    "I have a small garden behind my house. I grow flowers and some green plants. Every morning I give them water. The flowers are red, yellow, and white. Bees and birds come to the garden too. I like to sit outside and look at my plants. In the summer the garden is full of colour. I pick some flowers for the table.",
    "My town is small and quiet. There is one shop, one school, and a park. The people here are kind and friendly. In the morning I hear the birds and the wind. I walk to the shop to buy bread and milk. On the way I meet my neighbours and say hello. The streets are clean and there are many green trees on them.",
  ];
  var passageOrder = ENROL_PASSAGES.map(function (_, i) { return i; });
  for (var pi = passageOrder.length - 1; pi > 0; pi--) { var pj = Math.floor(Math.random() * (pi + 1)), pt = passageOrder[pi]; passageOrder[pi] = passageOrder[pj]; passageOrder[pj] = pt; }
  var passageAt = 0;
  function nextPassage() { return ENROL_PASSAGES[passageOrder[passageAt++ % passageOrder.length]]; }

  function wizStepBar(active, total, doneN) {
    var names = ["Passkey", "Typing", "Mouse"], s = '<div class="steps">';
    for (var i = 0; i < total; i++) s += '<div class="s ' + (i < doneN ? "done" : i === active ? "on" : "") + '"><i></i><span>' + h(names[i] || "") + "</span></div>";
    return s + "</div>";
  }
  // Sign the user out (the × on mandatory popups). Same-origin so the app's session
  // cookie is cleared; a consumer overrides the endpoints via data-logout-url/login-url.
  function doLogout() {
    markBoundary(); markKsBoundary(); handOverBlocked = true;   // nothing of this session goes to the next page
    // The typing carried between pages ends with the session at Continuum too, so a carry kept anywhere is refused after
    // it (2026-11-29). The demo app's backend does it at its own sign-out; an organisation's backend may call its route.
    if (MODE === "gateway" && sessionToken) {
      try { fetch(url(EP.ksCarryEnd), { method: "POST", keepalive: true, headers: { "Content-Type": "application/json", Authorization: "Bearer " + sessionToken }, body: "{}" }).catch(function () {}); } catch (e) {}
    }
    var toSignIn = function () { location.href = cfg.loginUrl; };
    if (!cfg.logoutUrl) { toSignIn(); return; }
    try { fetch(cfg.logoutUrl, { method: "POST", credentials: "include" }).finally(toSignIn); }
    catch (e) { toSignIn(); }
  }
  // onClose defaults to logout (onboarding/step-up can only be escaped by signing
  // out, so there is no × when the page names no sign-in page); optional popups (reinforcement) pass closeWiz to just dismiss.
  // cls: optional extra class on the card. "wide" is used by the mouse steps — the click
  // target spawns inside the pad, so a narrow pad confines every hop to a small area and
  // teaches the model one cramped amplitude. A wide pad lets the target land far apart, which
  // is what produces the range of movement the guard actually sees on a full page.
  function openWiz(html, onClose, cls) {
    var canClose = (onClose && onClose !== doLogout) || !!cfg.loginUrl;
    var x = esc(t(!onClose || onClose === doLogout ? "Sign out" : "Close"));
    wizEl.innerHTML = '<div class="card' + (cls ? " " + cls : "") + '" role="dialog" aria-modal="true">'
      + (canClose ? '<button class="wizx" type="button" title="' + x + '" aria-label="' + x + '">' + svg("x") + "</button>" : "")
      + '<div class="brand"><span class="b2">' + svg("logo") + "</span>CONTINUUM · " + h("secure onboarding") + "</div>" + html + "</div>";
    if (canClose) wizEl.querySelector(".wizx").addEventListener("click", onClose || doLogout);
    wizEl.style.display = "flex";
  }
  function closeWiz() { wizEl.style.display = "none"; wizEl.innerHTML = ""; }

  // ---- Mouse enrolment tasks (2026-11-24) ----
  // Until now the pad showed one dot to chase. That teaches long, fast hops, and ordinary use is smaller and slower: in
  // the owner's browsing of 22-24 Nov the median step was 5.4 px against 10.6 px in his dot samples, a window covered
  // half the path, and his own profile turned 31% of those windows down (2% once they were rescaled to the size of his
  // enrolment). So the pad now asks for the small things people do on a page: click a dot near or far, click numbers
  // in a row, double-click a word, select words by dragging, drag a handle, click a thin bar, follow a line of text,
  // pick from a menu, drag a card. Tasks come in shuffled rounds of every kind, so a sample holds several kinds and no
  // kind is left to one sample (the threshold is leave-one-sample-out). Recording is unchanged: the same tracker on the
  // whole page and the same windows. Only what the user is asked to do is new.
  // 2026-11-25: that pad ran sideways. In the owner's seven samples from it 64% of the steps were sideways, 24% slanted
  // and 12% up or down, a window travelled 63 px up and down and 3% of the steps were 25 px or longer; his real use the
  // same day was 41 / 35 / 24, 188 px and 9%. The text, the bars and the hops (a hop that did not fit the low, wide
  // stage was drawn again, so it came out sideways) made it so. Now the direction of a hop is drawn first and the hop
  // shortened to fit, half the texts are set as a list (one word a line), both bars stand upright every other time,
  // and half the cards are dropped a good way above or below. The pad itself is as tall as the window and at most 1.8
  // times as wide as high (the CSS, ".card.wide"). The test's robot, whose straight moves show what the tasks ask for,
  // went from 68% sideways and 7% up or down to 45% and 18% (docs/MOUSE_MODALITY.md). A person's samples on this pad
  // are not measured yet.
  // 2026-11-29: the whole pad, and the whole range of the user's movement. The owner: the pad has room and the tasks do
  // not use it (numbers to click close to each other, words set one under the other). His samples from it on 28-29 Nov
  // were finer and slower than his ordinary use: median step 4.0-5.8 px against 5.4-6.1, 15-21% of the steps under 2 px
  // against 5-12.5% (90th percentile 18 px against 13-22). So the tasks now spread over the whole pad, and what comes
  // next is chosen from what the user has done on it, toward the mix of ordinary use: mostly middling movements, a share
  // of long fast ones, some short and exact ones, and every direction, a little more across than up and down. Not the
  // most effort: the dot of September, which asked for long fast hops only, was as far from ordinary use on the other
  // side.
  //   - A ring: ISO/TS 9241-411's multi-directional tapping task (ISO 9241-9 before it), the standard test of pointing
  //     devices (Soukoreff & MacKenzie 2004, Int. J. Human-Computer Studies 61, 751-789). An odd number of circles
  //     evenly round a circle, each clicked in turn, always the one across from the last, so the movements cross the ring
  //     and their direction turns all the way round at one distance. Its size (the distance) and the circles' size (how
  //     exactly they are hit) change from ring to ring; a large ring has five circles and a smaller one seven, so a ring
  //     asks for about as much movement as another task.
  //   - Dots one at a time anywhere on the pad, as in the click game SapiMouse recorded (Antal, Fejer & Buza, IEEE SACI
  //     2021; the data the model's feature extractor was trained on), each where its hop fills what is missing, of a
  //     chosen size.
  //   - Long drags: a card into a box a middling or long way off, in any direction (not only above or below).
  //   - The page-like tasks as before (numbers in order, a word, a phrase, a slider, a seek bar, following a text, a menu),
  //     each begun a chosen way from the pointer; the numbers spread over the pad, the texts mostly in wide lines.
  //   - What the user did steers what comes next: every movement between two presses or releases of the button on the
  //     pad is counted by direction (eight) and distance (three, PAD_BANDS), and the next targets go where that count is
  //     furthest below the mix wanted (PAD_BAND_SHARE), in the parts of the pad used least so far. The targets are mostly
  //     middling and large, and the text to follow is short.
  // Tasks still come in rounds of every kind (a sample holds several kinds; the threshold is leave-one-sample-out), the
  // next kind drawn with more weight where its movements are missing. Recording is unchanged.
  // The test's robot, which now moves as a person does in its timing (Fitts' law and a bell-shaped speed), measured
  // the pad of 25 Nov and then this one (14 samples each, a stage of 880 x 395 px, extension/scripts/
  // e2e_headless_sdk_mouse.mjs): movements between clicks short / middling / long 39 / 50 / 11% then 23 / 53 / 24%
  // (median 178 then 297 px); right 16 and left 22% then 19 and 18%, up-left 6% then 9% (now every direction 8% or more,
  // each as its opposite); the middle 90% of the presses across 74% x 73% of the pad then 82% x 81%; its steps' median
  // 5.0 then 6.0 px, 90th percentile 17.5 then 22.4 px, and as the model sees their directions 42 / 35 / 23 then
  // 39 / 38 / 24 (sideways / slanted / up or down; the owner's real use 41 / 35 / 24). A person's samples on this pad
  // are not measured yet.
  // Each task marks its start with data-tk-a, its end with data-tk-b and what is to be clicked next with data-tk-next
  // (the headless test reads them).
  var TASK_TEXTS = [
    "The quiet river carries small boats past the old stone bridge every morning before the market opens.",
    "A good map shows the high mountains, the long roads and the small villages that lie between them.",
    "She opened the window and listened to the soft rain falling on the garden below.",
    "Fresh bread and warm tea make a simple breakfast for the whole family on cold days.",
    "The library keeps thousands of old and new books on wooden shelves under a soft yellow light.",
    "Children fly bright kites over the green hill when the afternoon wind is strong.",
  ];
  var TASK_MENU = ["Open", "Rename", "Share", "Download", "Move", "Archive"];
  var SHAKE = [{ transform: "translateX(0)" }, { transform: "translateX(-5px)" }, { transform: "translateX(5px)" }, { transform: "translateX(-3px)" }, { transform: "translateX(0)" }];
  // The mix the pad steers to (2026-11-29). A movement is the straight way between two presses or releases of the button
  // on the pad, 24 px or more: one of PAD_SECTORS directions (every 45 degrees from the right, counter-clockwise as seen)
  // and one of three distances, short (under PAD_BANDS[0] px), middling and long (PAD_BANDS[1] px or more).
  // The directions are wanted in the shares PAD_DIR_SHARE: every one of them, each side alike, a little more across than
  // up and down as in ordinary use (the owner's real use of 25 Nov: 41% of the steps sideways, 35% slanted, 24% up or
  // down), the movements a little less sideways than that because the steps of a movement come out a few points more
  // sideways than the movement itself (the test's robot: 4). Every direction alike gave the robot's steps 35 / 43 / 22.
  // The distances are wanted in the shares PAD_BAND_SHARE: mostly middling, as between the controls of a page, a good
  // share of long ones (across the screen, to its edges) and short exact ones. The round targets are small, middling or
  // large in the shares PAD_SIZE_SHARE, and the text to follow is PAD_LINE_WORDS words: the owner's samples of 28-29 Nov
  // had too many fine, slow steps (15-21% under 2 px against 5-12.5% in his use), which small targets and long reading
  // give. As built, this mix came from a switch on the pointer's pace (30 / 45 / 25 and more small targets until more
  // than 15% of the pad's steps were slower than 300 px/s); the test's robot always turned it on (47% of its steps), so
  // every number measured was this mix. A switch whose thresholds come from one laptop, and which cannot know a new
  // user's ordinary pace before it has seen it, is not kept: the mix is the same for everyone.
  // The pad is counted in PAD_GRID parts (columns, rows) for where the targets have been.
  var PAD_SECTORS = 8, PAD_DIR_SHARE = [0.185, 0.0925, 0.13, 0.0925, 0.185, 0.0925, 0.13, 0.0925], PAD_BANDS = [150, 400], PAD_BAND_SHARE = [0.2, 0.45, 0.35];
  var PAD_SIZE_SHARE = [0.1, 0.45, 0.45], PAD_LINE_WORDS = 6, PAD_GRID = [6, 4];
  function mouseTasks(pad) {
    var KINDS = ["ring", "dots", "chips", "drop", "slider", "seek", "word", "phrase", "line", "menu"], TASKS = {};
    // the distances a kind's own movements mostly have (its first, from wherever the pointer is, can have any)
    var FIT = { ring: [1, 2], dots: [0, 1, 2], chips: [0, 1], drop: [1, 2], slider: [1], seek: [1], word: [0], phrase: [0], line: [0], menu: [0] };
    var bag = [], kind = "", seq = 0, done = 0, stopped = false, offs = [], timers = [], shown = {};
    var px = null, py = null;   // the pointer inside the stage: the next target is put a chosen way from it
    pad.classList.add("tasks");
    pad.innerHTML = '<div class="tk-top"><span class="tk-ic"></span><span class="tk-say" aria-live="polite"></span><span class="tk-n"></span></div>'
      + '<div class="tk-stage"></div><button type="button" class="tk-skip">' + h("Skip this task") + "</button>";
    var icEl = pad.querySelector(".tk-ic"), sayEl = pad.querySelector(".tk-say"), nEl = pad.querySelector(".tk-n"),
      stage = pad.querySelector(".tk-stage"), skipEl = pad.querySelector(".tk-skip");
    function rnd(a, b) { return a + Math.random() * (b - a); }
    function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
    function on(node, type, fn) { node.addEventListener(type, fn); offs.push(function () { node.removeEventListener(type, fn); }); }
    function later(fn, ms) { timers.push(setTimeout(function () { if (!stopped) fn(); }, ms)); }
    function clear() { for (var i = 0; i < offs.length; i++) { try { offs[i](); } catch (e) {} } offs = []; timers.forEach(clearTimeout); timers = []; skipEl.style.display = "none"; }
    function size() { return { w: stage.clientWidth, h: stage.clientHeight }; }
    function at(node, x, y) { node.style.left = Math.round(x) + "px"; node.style.top = Math.round(y) + "px"; return node; }
    function add(cls, text) { var n = el("div", cls, text); stage.appendChild(n); return n; }
    function local(e) { var r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
    function mid(node) { var r = node.getBoundingClientRect(), s = stage.getBoundingClientRect(); return { x: r.left + r.width / 2 - s.left, y: r.top + r.height / 2 - s.top }; }
    function disc(node, d) { var r = Math.round(d / 2); node.style.width = node.style.height = 2 * r + "px"; node.style.margin = -r + "px 0 0 " + -r + "px"; }   // a round target d px across
    function pips() { var s = ""; for (var i = 0; i < MOUSE_TASKS_PER_SAMPLE; i++) s += "<i" + (i < done ? ' class="on"' : "") + "></i>"; nEl.innerHTML = s; }
    function say(key, icon, vars) {
      sayEl.textContent = t(key, vars); icEl.innerHTML = svg(icon);
      play(sayEl, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 260, easing: "ease-out" });
    }

    // ---- what the user has done on this pad, which the next tasks fill (2026-11-29) ----
    // cells: the movements made, by direction and distance; tent: those the task on screen is about to ask for (counted
    // while it is laid out, so that its own targets spread); visits: the targets put in each part of the pad.
    var cells = [], tent = [], nCells = 0, nTent = 0, visits = [], anchor = null, held = null;
    for (var ci = 0; ci < PAD_SECTORS * 3; ci++) { cells.push(0); tent.push(0); }
    for (var vi = 0; vi < PAD_GRID[0] * PAD_GRID[1]; vi++) visits.push(0);
    // 0 is to the right, then every 45 degrees round as seen on the screen: 2 up, 4 left, 6 down
    function sector(dx, dy) { return Math.floor(((Math.atan2(-dy, dx) + 2.125 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI / PAD_SECTORS)) % PAD_SECTORS; }
    function band(d) { return d < PAD_BANDS[0] ? 0 : d < PAD_BANDS[1] ? 1 : 2; }
    function wanted() { return PAD_BAND_SHARE; }
    // A long way that hardly fits the stage in a direction gives its share to the middling way in that direction: up and
    // down a pad of about 400 px (a laptop's), the longest way at any angle of the direction is a quarter short of a long
    // way and its margins, and only a ring as tall as the pad could give it.
    function fits(sec) {
      var s = size(), most = 0;
      for (var e = -2; e <= 2; e++) {
        var a = (sec + e / 5) * 2 * Math.PI / PAD_SECTORS, c = Math.abs(Math.cos(a)), n = Math.abs(Math.sin(a));
        most = Math.max(most, Math.min(c > 1e-6 ? (s.w - 48) / c : 1e9, n > 1e-6 ? (s.h - 48) / n : 1e9));
      }
      return most >= PAD_BANDS[1] * 1.25;
    }
    // How far a cell of direction and distance is below its share: 1 when it is empty, 0 at its share or above. Four
    // movements of the wanted mix are counted in from the start, so one or two movements do not steer the first tasks.
    function gap(sec, b, want) {
      var long = fits(sec), w = (b === 1 && !long ? want[1] + want[2] : b === 2 && !long ? 0 : want[b]) * PAD_DIR_SHARE[sec];
      if (!w) return 0;
      var k = sec * 3 + b, share = (cells[k] + tent[k] + 4 * w) / (nCells + nTent + 4);
      return Math.max(0, w - share) / w;
    }
    // how much a distance band is missing, over all directions (0 to 1)
    function bandGap(b, want) { var g = 0; for (var k = 0; k < PAD_SECTORS; k++) g += PAD_DIR_SHARE[k] * gap(k, b, want); return g; }
    function draw(weights) { var r = Math.random() * weights.reduce(function (x, y) { return x + y; }, 0), j = 0; while (j < weights.length - 1 && r >= weights[j]) { r -= weights[j]; j++; } return j; }
    function count(list, a, b) {
      var dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
      if (d < 24) return;   // a click, a double click
      list[sector(dx, dy) * 3 + band(d)]++;
      if (list === cells) nCells++; else nTent++;
    }
    function plan(a, b) { if (a) count(tent, a, b); }
    function part(p) {
      var s = size(), c = Math.floor(p.x / Math.max(1, s.w) * PAD_GRID[0]), r = Math.floor(p.y / Math.max(1, s.h) * PAD_GRID[1]);
      return Math.max(0, Math.min(PAD_GRID[1] - 1, r)) * PAD_GRID[0] + Math.max(0, Math.min(PAD_GRID[0] - 1, c));
    }
    function visit(p) { visits[part(p)]++; }
    function fresh(p) { return 1 / (1 + visits[part(p)]); }
    function here() { return px == null ? null : { x: px, y: py }; }
    // A spot for a target a chosen way from `from` (the pointer, or the target before), inside the stage o.m px from its
    // edges and o.gap px from the spots in o.avoid. Of 48 drawn in every direction and in the allowed distance bands
    // (o.bands, short ones from o.min px; a band drawn the more often the more it is missing, since a long way often does
    // not fit the pad from where the pointer is), the one whose movement fills the emptiest cell, in a part of the pad
    // used least so far. (Until 2026-11-29 the hops had fixed shares of distance, and four chips sat within 120 px.)
    function aim(from, o) {
      o = o || {};
      var s = size(), m = o.m || 24, bands = o.bands || [0, 1, 2], want = wanted(), best = null, top = -1;
      var f = from || { x: s.w / 2, y: s.h / 2 }, reach = Math.hypot(Math.max(f.x, s.w - f.x), Math.max(f.y, s.h - f.y));
      var bw = bands.map(function (b) { return 0.25 + bandGap(b, want); });
      for (var i = 0; i < 48; i++) {
        var b = bands[draw(bw)], lo = b ? PAD_BANDS[b - 1] : o.min || 60, hi = Math.min(b < 2 ? PAD_BANDS[b] : reach, o.max || 1e9);
        if (hi <= lo) continue;
        var sec = Math.floor(Math.random() * PAD_SECTORS), a = (sec + rnd(-0.5, 0.5)) * 2 * Math.PI / PAD_SECTORS, d = rnd(lo, hi);
        var p = { x: f.x + d * Math.cos(a), y: f.y - d * Math.sin(a) };
        if (p.x < m || p.x > s.w - m || p.y < m || p.y > s.h - m) continue;
        if (o.avoid && o.avoid.some(function (q) { return Math.hypot(q.x - p.x, q.y - p.y) < (o.gap || 50); })) continue;
        var sc = (from ? gap(sec, b, want) : 0) + 0.4 * fresh(p) + 0.15 * Math.random();
        if (sc > top) { top = sc; best = p; }
      }
      return best || { x: rnd(m, Math.max(m, s.w - m)), y: rnd(m, Math.max(m, s.h - m)) };   // a stage too small for any band
    }
    // How large a round target is, px across: small, middling or large, in the shares PAD_SIZE_SHARE.
    function tsize() {
      var r = Math.random();
      return r < PAD_SIZE_SHARE[0] ? rnd(14, 18) : r < PAD_SIZE_SHARE[0] + PAD_SIZE_SHARE[1] ? rnd(24, 30) : rnd(38, 48);
    }

    // The task is done: a tick where it ended, then the next one.
    function finish(x, y) {
      clear();
      done += 1; pips();
      var s = size(), k = add("tk-ok"); k.innerHTML = svg("check");
      at(k, Math.max(20, Math.min(s.w - 20, x)), Math.max(20, Math.min(s.h - 20, y)));
      later(next, 430);
    }
    function next() {
      if (stopped) return;
      clear(); stage.innerHTML = "";
      for (var z = 0; z < tent.length; z++) tent[z] = 0;   // the last task's plan is done, or was skipped
      nTent = 0;
      if (!bag.length) bag = KINDS.slice();   // a new round: every kind once
      // the next kind: drawn from those the round has left, with more weight for one whose own movements are missing
      // most, and never the kind just done (unless it is all the round has left)
      var want = wanted(), wts = [];
      for (var i = 0; i < bag.length; i++) {
        var f = FIT[bag[i]], g = 0;
        for (var b = 0; b < f.length; b++) g += bandGap(f[b], want);
        wts.push(bag[i] === kind && bag.length > 1 ? 0 : 1 + 2 * g / f.length);
      }
      kind = bag.splice(draw(wts), 1)[0];
      shown[kind] = (shown[kind] || 0) + 1;
      stage.setAttribute("data-kind", kind); stage.setAttribute("data-seq", String(++seq));
      TASKS[kind]();
      later(function () { skipEl.style.display = "block"; }, MOUSE_TASK_SKIP_MS);
    }
    // A short text, one <span> a word: lines across a good part of the pad, or (one time in four, on a tall pad) a list,
    // one word a line. (Until 2026-11-29 half were lists: the owner saw the pad's words set one under the other.)
    // o.words: at most so many words.
    function passage(o) {
      var s = size(), words = t(pick(TASK_TEXTS)).split(/\s+/), box = add("tk-text"), widest = Math.max(200, s.w - 40);
      var list = Math.random() < 0.25 && s.h >= 340;
      if (o && o.words) words = words.slice(0, o.words);
      if (list) { words = words.slice(0, Math.max(5, Math.min(8, Math.floor((s.h - 60) / 36)))); box.classList.add("col"); }   // as many lines as the stage takes
      else box.style.width = Math.round(Math.min(widest, Math.max(260, s.w * rnd(0.35, 0.8)))) + "px";
      var spans = words.map(function (w) { var sp = el("span", "tk-w", w); box.appendChild(sp); box.appendChild(document.createTextNode(" ")); return sp; });
      for (var g = 0; !list && g < 12 && box.offsetHeight > s.h - 40 && box.offsetWidth < widest; g++) box.style.width = Math.min(widest, box.offsetWidth + 70) + "px";   // a low stage: wider, fewer lines
      return { box: box, spans: spans };
    }
    // Where a word is in its text (its middle, from the text's corner), and the text placed so that its word i is at
    // `spot`, as near as the stage allows.
    function inText(sp) { return { x: sp.offsetLeft + sp.offsetWidth / 2, y: sp.offsetTop + sp.offsetHeight / 2 }; }
    function lay(p, i, spot) {
      var s = size(), o = inText(p.spans[i]);
      at(p.box, Math.max(8, Math.min(s.w - p.box.offsetWidth - 8, spot.x - o.x)), Math.max(6, Math.min(s.h - p.box.offsetHeight - 28, spot.y - o.y)));
      visit(mid(p.spans[i]));
    }
    // The word under a point of the page, else the nearest one within `reach` px (a line apart counts four times).
    function wordAt(spans, x, y, reach) {
      var best = -1, bd = reach || 0;
      for (var i = 0; i < spans.length; i++) {
        var r = spans[i].getBoundingClientRect();
        var dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0, dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
        if (!dx && !dy) return i;
        if (dx + dy * 4 <= bd) { bd = dx + dy * 4; best = i; }
      }
      return best;
    }
    // Shown the first two times a kind comes up: a pointer that makes the drag, or a double ring for a double click.
    function hintDrag(aEl, bEl) {
      if (reduceMotion || shown[kind] > 2) return;
      var a = mid(aEl), b = mid(bEl), g = add("tk-ghost"); g.innerHTML = svg("pointer");
      var A = "translate(" + Math.round(a.x) + "px," + Math.round(a.y) + "px)", B = "translate(" + Math.round(b.x) + "px," + Math.round(b.y) + "px)";
      try {
        g.animate([{ opacity: 0, transform: A + " scale(1.2)" }, { opacity: 0.9, transform: A + " scale(.92)", offset: 0.2 }, { opacity: 0.9, transform: B + " scale(.92)", offset: 0.8 },
          { opacity: 0, transform: B + " scale(1.2)" }], { duration: 1500, delay: 350, iterations: 2, easing: "ease-in-out" }).onfinish = function () { g.remove(); };
      } catch (e) { g.remove(); }
    }
    function hintTap(aEl) {
      if (reduceMotion || shown[kind] > 2) return;
      var a = mid(aEl), g = add("tk-tap"); at(g, a.x, a.y);
      later(function () { g.remove(); }, 3200);
    }

    // 1. The ring. Its size: long movements while those are missing more than middling ones (if the pad has room), else
    // middling. Where it goes, how it is turned, which circle comes first and which way round: of 40 drawn, the one whose
    // movements fill the emptiest cells, over the least used part of the pad.
    TASKS.ring = function () {
      say("Click the highlighted circle each time", "target");
      var s = size(), want = wanted(), w = tsize(), edge = w / 2 + 12, room = Math.min(s.w, s.h) - 2 * edge;
      var D = room < PAD_BANDS[1] + 40 ? Math.max(120, room) : bandGap(2, want) >= bandGap(1, want) ? rnd(Math.max(PAD_BANDS[1] + 20, room * 0.7), room) : rnd(PAD_BANDS[0] + 60, PAD_BANDS[1] - 10);
      var n = D >= 300 ? 5 : 7, R = D / 2, hop = (n + 1) / 2, from = here(), best = null, top = -1;
      for (var i = 0; i < 40; i++) {
        var c = { x: rnd(R + edge, Math.max(R + edge, s.w - R - edge)), y: rnd(R + edge, Math.max(R + edge, s.h - R - edge)) };
        var turn = rnd(0, 2 * Math.PI), first = Math.floor(Math.random() * n), way = Math.random() < 0.5 ? 1 : -1, ps = [], run = [];
        for (var j = 0; j < n; j++) { var a = turn + 2 * Math.PI * j / n; ps.push({ x: c.x + R * Math.cos(a), y: c.y - R * Math.sin(a) }); }
        for (var q = 0; q < n; q++) run.push((((first + way * q * hop) % n) + n) % n);   // each circle once, across from the last
        var sc = 0.3 * fresh(c) + 0.1 * Math.random(), prev = from;
        for (q = 0; q < n; q++) {
          var p = ps[run[q]];
          if (prev) { var dx = p.x - prev.x, dy = p.y - prev.y, d = Math.hypot(dx, dy); if (d >= 24) sc += gap(sector(dx, dy), band(d), want) / n; }
          prev = p;
        }
        if (sc > top) { top = sc; best = { ps: ps, run: run }; }
      }
      var pts = best.ps, order = best.run, step = 0, before = from;
      order.forEach(function (idx) { plan(before, pts[idx]); before = pts[idx]; visit(pts[idx]); });
      var dots = pts.map(function (p) { var d = add("tk-rt"); disc(d, w); at(d, p.x, p.y); return d; });
      dots[order[0]].setAttribute("data-tk-a", ""); dots[order[n - 1]].setAttribute("data-tk-b", "");
      function light() {
        dots.forEach(function (d, idx) {
          var now = step < n && idx === order[step];
          d.classList.toggle("next", now);
          if (now) d.setAttribute("data-tk-next", ""); else d.removeAttribute("data-tk-next");
        });
      }
      dots.forEach(function (d, idx) {
        on(d, "mousedown", function (e) {
          if (step >= n || idx !== order[step]) return;
          d.classList.add("done"); step += 1; light();
          if (step >= n) { var m = local(e); finish(m.x, m.y); }
        });
      });
      light();
    };
    // 2. Dots one at a time, anywhere on the pad: each a chosen way from where the last was clicked, of a chosen size.
    TASKS.dots = function () {
      say("Click the dot", "target");
      var hits = 0, total = Math.random() < 0.5 ? 3 : 4, dot = add("pt");
      dot.setAttribute("data-tk-next", "");
      function place(from) { var w = tsize(), p = aim(from, { m: w / 2 + 12 }); disc(dot, w); at(dot, p.x, p.y); visit(p); }
      on(dot, "mousedown", function (e) { hits += 1; var q = local(e); if (hits >= total) { dot.remove(); finish(q.x, q.y); } else place(q); });
      place(here());
    };
    // 3. Four numbered chips, shown at once and clicked in order as a row of controls is: each a short or middling way
    // from the one before, in a direction that is missing.
    TASKS.chips = function () {
      say("Click the numbers in order", "target");
      var pts = [], chips = [], want = 0, prev = here();
      for (var i = 0; i < 4; i++) { var p = aim(prev, { m: 30, bands: i ? [0, 1] : [0, 1, 2], min: 80, avoid: pts, gap: 60 }); plan(prev, p); visit(p); pts.push(p); prev = p; }
      pts.forEach(function (p, i) {
        var chip = add("tk-chip" + (i === 0 ? " next" : ""), String(i + 1)); at(chip, p.x, p.y); chips.push(chip);
        on(chip, "mousedown", function (e) {
          if (i !== want) { if (i > want) play(chip, SHAKE, { duration: 300 }); return; }
          chip.className = "tk-chip done"; want += 1;
          if (want >= chips.length) { var m = local(e); finish(m.x, m.y - 30); } else chips[want].classList.add("next");
        });
      });
    };
    // 4. Drag a card into a box a middling or long way off, in any direction.
    TASKS.drop = function () {
      say("Drag the card into the box", "move");
      var from = here(), a = aim(from, { m: 50 }), b = aim(a, { m: 72, bands: [1, 2] });
      plan(from, a); plan(a, b); visit(a); visit(b);
      var zone = add("tk-zone", t("Drop here")); at(zone, b.x, b.y); zone.setAttribute("data-tk-b", "");
      var card = add("tk-card", t("File")); at(card, a.x, a.y); card.setAttribute("data-tk-a", "");
      var drag = false, ox = 0, oy = 0;
      function inZone(x, y) { return Math.abs(x - b.x) <= 60 && Math.abs(y - b.y) <= 43; }
      on(card, "mousedown", function (e) { var q = local(e); drag = true; ox = q.x - a.x; oy = q.y - a.y; card.classList.add("drag"); e.preventDefault(); });
      on(window, "mousemove", function (e) { if (!drag) return; var q = local(e); at(card, q.x - ox, q.y - oy); zone.classList.toggle("over", inZone(q.x - ox, q.y - oy)); });
      on(window, "mouseup", function (e) {
        if (!drag) return;
        drag = false; card.classList.remove("drag");
        var q = local(e);
        if (inZone(q.x - ox, q.y - oy)) { at(card, b.x, b.y); finish(b.x, b.y - 58); } else { at(card, a.x, a.y); zone.classList.remove("over"); }
      });
      hintDrag(card, zone);
    };
    // 5 and 6. A bar with a mark: drag its handle to the mark, or click the thin bar at the mark (the seek bar of a
    // recording, a scroll bar). It lies across or stands upright, whichever way is missing more, about as long as the pad
    // allows; the slider's way from the handle to the mark is the distance and the side missing most, and the bar is put
    // so that its handle (the seek bar: its mark) is a chosen way from the pointer.
    function bar(seek) {
      say(seek ? "Click the bar exactly at the mark" : "Drag the handle to the mark", "slider");
      var s = size(), want = wanted(), across = 0, upright = 0;
      for (var g = 0; g < 3; g++) { across += gap(0, g, want) + gap(4, g, want); upright += gap(2, g, want) + gap(6, g, want); }
      var vert = s.h >= 260 && (upright > across || (upright === across && Math.random() < 0.5));
      var len = Math.round(Math.max(180, Math.min(vert ? 560 : 820, ((vert ? s.h : s.w) - 70) * rnd(0.55, 0.92))));
      var a = rnd(0.04, 0.96), b = rnd(0.06, 0.94);   // the handle and the mark, as parts of the bar
      if (!seek) {
        var best = null, top = -1;
        for (var i = 0; i < 24; i++) {
          var d = rnd(Math.min(70, len * 0.3), len * 0.92), fa = rnd(0.04, Math.max(0.05, 0.96 - d / len)), fb = Math.min(0.96, fa + d / len);
          if (Math.random() < 0.5) { var sw = fa; fa = fb; fb = sw; }
          var sc = gap(vert ? (fb > fa ? 6 : 2) : (fb > fa ? 0 : 4), band(Math.abs(fb - fa) * len), want) + 0.15 * Math.random();
          if (sc > top) { top = sc; best = [fa, fb]; }
        }
        a = best[0]; b = best[1];
      }
      var f0 = seek ? b : a, spot = aim(here(), { m: 30 });
      var x0 = Math.max(24, Math.min(s.w - (vert ? 24 : len + 24), vert ? spot.x : spot.x - f0 * len));
      var y0 = Math.max(16, Math.min(s.h - (vert ? len + 16 : 24), vert ? spot.y - f0 * len : spot.y));
      var track = add("tk-track" + (vert ? " v" : "") + (seek ? " seek" : ""));
      at(track, x0, y0); track.style[vert ? "height" : "width"] = len + "px";
      function onBar(f) { return { x: x0 + (vert ? 3 : f * len), y: y0 + (vert ? f * len : 3) }; }
      if (!seek) plan(onBar(a), onBar(b));
      visit(onBar(f0));
      var mark = el("div", "tk-mark"), knob = el("div", "tk-knob"), pos = a;
      track.appendChild(mark); track.appendChild(knob);
      function put(node, f) { node.style[vert ? "top" : "left"] = Math.round(f * len) + "px"; }
      put(mark, b); put(knob, a);
      knob.setAttribute("data-tk-a", ""); mark.setAttribute("data-tk-b", "");
      function frac(e) { var r = track.getBoundingClientRect(); return (vert ? e.clientY - r.top : e.clientX - r.left) / len; }
      function check() { if (Math.abs(pos - b) * len > 11) return false; knob.classList.add("ok"); var q = mid(knob); finish(q.x + (vert ? 36 : 0), q.y - (vert ? 0 : 32)); return true; }
      if (seek) {
        on(track, "mousedown", function (e) { pos = Math.max(0, Math.min(1, frac(e))); put(knob, pos); if (!check()) play(knob, SHAKE, { duration: 300 }); e.preventDefault(); });
        return;
      }
      var drag = false, off = 0;
      on(knob, "mousedown", function (e) { drag = true; off = frac(e) - pos; knob.classList.add("drag"); e.preventDefault(); });
      on(window, "mousemove", function (e) { if (!drag) return; pos = Math.max(0, Math.min(1, frac(e) - off)); put(knob, pos); });
      on(window, "mouseup", function () { if (!drag) return; drag = false; knob.classList.remove("drag"); check(); });
      hintDrag(knob, mark);
    }
    TASKS.slider = function () { bar(false); };
    TASKS.seek = function () { bar(true); };
    // 7. Double-click one word of a text, the text put so that the word is a chosen way from the pointer.
    TASKS.word = function () {
      say("Double-click the highlighted word", "text");
      var p = passage(), cands = [];
      p.spans.forEach(function (sp, i) { if (sp.textContent.length >= 4) cands.push(i); });
      var want = pick(cands.length ? cands : [0]), target = p.spans[want];
      lay(p, want, aim(here(), { m: 30 }));
      target.classList.add("mark"); target.setAttribute("data-tk-a", "");
      on(stage, "dblclick", function (e) {
        var i = wordAt(p.spans, e.clientX, e.clientY, 0);
        if (i === want) { target.className = "tk-w sel"; var q = mid(target); finish(q.x, q.y - 30); }
        else if (i >= 0) play(p.spans[i], SHAKE, { duration: 300 });
      });
      hintTap(target);
    };
    // 8. Select three to five words by dragging over them, as a text selection is made (drawn here, so it looks and
    // behaves the same in every browser and inside the shadow root). Which words: of every run of three to five, the one
    // whose drag fills the emptiest cell (on one line it runs across, over a line's end it slants, down a list it goes
    // down).
    TASKS.phrase = function () {
      say("Select the highlighted words by dragging over them", "text");
      var p = passage(), n = p.spans.length, want = wanted(), best = [0, Math.min(n, 3) - 1], top = -1;
      for (var len = 3; len <= Math.min(5, n); len++) for (var i0 = 0; i0 + len <= n; i0++) {
        var u = inText(p.spans[i0]), v = inText(p.spans[i0 + len - 1]), dx = v.x - u.x, dy = v.y - u.y, d = Math.hypot(dx, dy);
        var sc = (d >= 24 ? gap(sector(dx, dy), band(d), want) : 0) + 0.25 * Math.random();
        if (sc > top) { top = sc; best = [i0, i0 + len - 1]; }
      }
      var from = best[0], to = best[1];
      lay(p, from, aim(here(), { m: 30 }));
      plan(inText(p.spans[from]), inText(p.spans[to]));
      for (var i = from; i <= to; i++) p.spans[i].classList.add("mark");
      p.spans[from].setAttribute("data-tk-a", ""); p.spans[to].setAttribute("data-tk-b", "");
      var anchorW = -1, focus = -1;
      function paint() {
        var lo = Math.min(anchorW, focus), hi = Math.max(anchorW, focus);
        p.spans.forEach(function (sp, k) { sp.classList.toggle("sel", anchorW >= 0 && k >= lo && k <= hi); });
      }
      on(stage, "mousedown", function (e) { var k = wordAt(p.spans, e.clientX, e.clientY, 30); if (k < 0) return; anchorW = focus = k; paint(); e.preventDefault(); });
      on(window, "mousemove", function (e) { if (anchorW < 0) return; var k = wordAt(p.spans, e.clientX, e.clientY, 1e9); if (k >= 0 && k !== focus) { focus = k; paint(); } });
      on(window, "mouseup", function () {
        if (anchorW < 0) return;
        var lo = Math.min(anchorW, focus), hi = Math.max(anchorW, focus), dragged = lo !== hi;
        // the words asked for, and at most one more at either end
        if (lo >= from - 1 && lo <= from && hi >= to && hi <= to + 1) { var q = mid(p.spans[to]); finish(q.x, q.y - 30); return; }
        anchorW = focus = -1; paint();
        if (dragged) play(p.box, SHAKE, { duration: 320 });
      });
      hintDrag(p.spans[from], p.spans[to]);
    };
    // 9. Follow a text with the pointer, word by word, as some people do while they read: a short one (PAD_LINE_WORDS
    // words), begun a chosen way from the pointer.
    TASKS.line = function () {
      say("Move the pointer along the text, word by word", "text");
      var p = passage({ words: PAD_LINE_WORDS }), reached = 0;
      lay(p, 0, aim(here(), { m: 30 }));
      p.spans[0].setAttribute("data-tk-a", ""); p.spans[p.spans.length - 1].setAttribute("data-tk-b", "");
      function cur() { p.spans.forEach(function (sp, k) { sp.classList.toggle("cur", k === reached); }); }
      on(stage, "mousemove", function (e) {
        var k = wordAt(p.spans, e.clientX, e.clientY, 36);
        if (k < reached || k > reached + 2) return;   // in order; a short word may be passed over
        for (var j = reached; j <= k; j++) p.spans[j].classList.add("lit");
        reached = k + 1;
        if (reached >= p.spans.length) { var q = mid(p.spans[k]); anchor = here(); finish(q.x, q.y - 30); } else cur();   // no button here: the next movement starts where this one ended
      });
      cur();
      hintDrag(p.spans[0], p.spans[Math.min(3, p.spans.length - 1)]);
    };
    // 10. Open a menu and choose one item: the button a chosen way from the pointer, the menu opening downwards or
    // upwards, whichever is missing more (and has room).
    TASKS.menu = function () {
      var s = size(), labels = TASK_MENU.slice(0, s.h < 300 ? 4 : 6).map(function (k) { return t(k); }), want = Math.floor(Math.random() * labels.length);
      say("Open the menu and choose “{item}”", "menu", { item: labels[want] });
      var mh = labels.length * 34 + 14, g = wanted(), downGap = gap(6, 0, g) + gap(6, 1, g), upGap = gap(2, 0, g) + gap(2, 1, g);
      var spot = aim(here(), { m: 40 }), bx = Math.max(12, Math.min(s.w - 200, spot.x - 50)), by = Math.max(8, Math.min(s.h - 46, spot.y - 18));
      var below = s.h - by - 42 - mh, above = by - mh - 6;
      var up = below < 8 ? above > below : above < 8 ? false : upGap > downGap || (upGap === downGap && Math.random() < 0.4);
      if (up) by = Math.max(by, Math.min(s.h - 46, mh + 12)); else by = Math.min(by, Math.max(8, s.h - 48 - mh));
      var btn = add("tk-btn"); btn.innerHTML = esc(t("Options")) + svg("chevron"); at(btn, bx, by); btn.setAttribute("data-tk-a", "");
      var menu = add("tk-menu"); at(menu, bx, up ? by - mh - 6 : by + 42);
      visit({ x: bx + 50, y: by + 18 });
      labels.forEach(function (label, i) {
        var it = el("div", "tk-mi" + (i === want ? " want" : ""), label); menu.appendChild(it);
        if (i === want) it.setAttribute("data-tk-b", "");
        on(it, "click", function (e) { if (i === want) { var q = local(e); finish(q.x, q.y); } else play(it, SHAKE, { duration: 300 }); });
      });
      on(btn, "click", function () { menu.classList.toggle("open"); });
    };

    // The pointer on the pad: the next target is put a chosen way from where it is.
    function track(e) { var q = local(e); px = q.x; py = q.y; }
    // The button: a movement ends at each press, and a drag at its release.
    function press(e) { if (e.button) return; var q = local(e); if (anchor) count(cells, anchor, q); anchor = held = q; }
    function release(e) { if (!held) return; var q = local(e); count(cells, held, q); anchor = q; held = null; }
    pad.addEventListener("mousemove", track);
    pad.addEventListener("mousedown", press, true);
    window.addEventListener("mouseup", release, true);
    skipEl.addEventListener("click", function () { if (!stopped) next(); });   // a skipped task is not counted
    pips(); next();
    return {
      need: MOUSE_TASKS_PER_SAMPLE,
      done: function () { return done; },                 // tasks finished since the last saved sample
      saved: function () { done = 0; pips(); },           // a sample was sent: count again for the next one
      stop: function () {
        stopped = true; clear();
        pad.removeEventListener("mousemove", track); pad.removeEventListener("mousedown", press, true); window.removeEventListener("mouseup", release, true);
      },
    };
  }

  // ================= THE WORK SESSION (2026-11-29) =================
  // The second half of a FIRST mouse enrolment, in the same sitting, right after the pad (the owner's design of 29 Nov:
  // "follow the design, then we try"). Until then the four samples after the pad came from the checks of the user's
  // ordinary use of the site (ca-service lib/mouse.js collectUse). On the owner's laptop that evening the movement right
  // after the pad was filling movement, not work: the median step 13 px, against 5.4-7.3 px in his ordinary use of 22-29
  // Nov. Waiting for ordinary use cannot make a person move as he works; a task that occupies the mind can: on web pages
  // the pointer follows reading and searching (Chen, Anderson & Sohn, CHI 2001; Huang, White & Dumais, CHI 2011). So the
  // second half is four tasks, one sample each, in apps that look and behave like the sites people work on: a shop, a
  // mail inbox, a news article and account settings.
  //   - nothing is highlighted: the user searches, reads and decides (on the pad he aims at a target he already sees)
  //   - progress comes only from goals verified from the app's state (the cart, where each message is, the words
  //     selected, the values saved); moving about fills nothing
  //   - page scale: the session takes the whole window, so the distances are a page's, not a small pad's
  //   - every order, price, time and goal is drawn again on each run, and each sample comes from another kind of work
  //   - content and direction follow the panel's language (in Arabic the reading movement runs right to left)
  //   - a sample is the task's own movement: the windows of the whole task, 55 of them taken evenly across it
  // The recorder is the pad's (mouse-features.js, unchanged), on the session's own layer. The server takes each sample
  // with source "work" after the checks a pad sample passes, and keeps it waiting (as it kept the samples of ordinary
  // use) until the passkey confirms the four (confirmTopUp); then the model is built. A server that still takes the second
  // half from ordinary use (secondHalf "use", or none) keeps that flow (beginMouseUse). Since 2026-11-30 "Add samples" on a
  // trained profile runs the same session (opts.topUp, mouseTopUpWork): its samples wait in the open top-up and the
  // passkey given again rebuilds the model, while the present one stays in use. What the model makes of the session's
  // movement is measured on people, not by the test's robot.
  // The session marks its state with data-wk-* and each goal's targets with data-wk-goal (the headless test's robot reads
  // them; they are invisible and no help to a person).
  var WORK_TASKS = ["shop", "mail", "article", "settings"], WORK_SKIP_MS = 45000, WORK_NEXT_MS = 900, WORK_COVER_MS = 1200;
  var WORK_CONFIRM_ENROL = "Confirm with your passkey to build your mouse model, and only if you did the four tasks yourself. Unconfirmed samples are removed after an hour.";
  var WORK_CONFIRM_TOPUP = "Confirm with your passkey to add them to your mouse model, and only if you did the four tasks yourself. Unconfirmed samples are removed after an hour, and your model stays as it is.";
  var WORK_GONE = "These samples waited too long and were removed. The tasks start again.";
  // mouseHalf: what follows the pad in this user's first enrolment, "work" or "use" ("" until an answer of the server says);
  // mouseWork: the work session's samples on file; workHook: the session on screen, told when the language changes (redraw)
  // mouseBuiltNext: what a work session closed while its model was being built would have done once it is there (switch the
  // mouse on, the opener's own follow-up), run by watchMouseBuild
  var mouseHalf = "", mouseWork = { added: 0, needed: 4 }, workHook = null, mouseBuiltNext = null;
  // A page's call to open the enrolment's window (Continuum.confirmMouseSamples, connect.html) made while the passkey comes
  // first (a lock), the onboarding runs, or a window of the enrolment is open: it is opened once they are over
  // (openMousePending), never over them. obRunning: the onboarding is on screen (runOnboarding).
  var mouseOpenPending = false, obRunning = false;
  // What confirmMouseSamples opens: the window of the samples that wait (or of the build), or the session still to do.
  function openMouseEnrolment() {
    if (cfg.mouse === "off" || !window.mouseFeatures) return;
    if (mouseUse) renderMouseLearning(); else reinforceMouse();
  }
  function openMousePending() {
    if (!mouseOpenPending || locked || signedOut || obRunning || endSampleFlow || !started) return;
    mouseOpenPending = false;
    if (obState && obState.mouse) { var cbs = mouseEnrolledCbs; mouseEnrolledCbs = []; cbs.forEach(function (cb) { try { cb(); } catch (e) {} }); return; }
    openMouseEnrolment();
  }
  // A page that knows only the phase (the gateway's onboarding answer says no more): the status says which half the
  // waiting samples are, and how many of the work session's are on file.
  function learnMouse() {
    return reqJson(EP.mouseStatus).then(function (s) {
      var d = (s && s.d) || {};
      if (d.secondHalf) mouseHalf = String(d.secondHalf);
      if (d.workNeeded != null && !d.enrolled) mouseWork = { added: Math.min(Number(d.workNeeded) || 4, Number(d.workAdded) || 0), needed: Number(d.workNeeded) || 4 };
      drawMouseUse();
      if (MS && MS.state && MS.state.o && MS.state.o.go) showWorkRow();   // its ring follows the count
    }).catch(function () {});
  }
  function wkInt(a, b) { return a + Math.floor(Math.random() * (b - a + 1)); }
  function wkPick(a) { return a[Math.floor(Math.random() * a.length)]; }
  function wkShuffle(a) { var b = a.slice(); for (var i = b.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), x = b[i]; b[i] = b[j]; b[j] = x; } return b; }
  function wkDistinct(n, a, b) { var out = []; while (out.length < n) { var v = wkInt(a, b); if (out.indexOf(v) < 0) out.push(v); } return out; }
  function wkMoney(p) { return '<span dir="ltr">$' + Number(p) + "</span>"; }
  function wkGoal(g) { return g ? ' data-wk-goal="' + g + '"' : ""; }
  // A short fingerprint of a window (FNV-1a of its JSON): the test checks with it that a sample begins and ends with its
  // task's first and last windows (data-wk-ends), with no movement in the page.
  function wkHash(w) { var s = JSON.stringify(w), x = 2166136261; for (var i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; } return x.toString(16); }
  // The panel's mouse row while the work session is still to do: the enrolment goes on, and a click opens the session where
  // it was left (buildPanel). Its ring: the samples on file of the eight.
  function showWorkRow() {
    if (cfg.mouse === "off" || !MS) return;
    var need = mouseWork.needed || 4, all = Math.max(need, MOUSE_SAMPLES_REQUIRED);
    setMouseRow("col", "enrolment continues — click to go on", { prog: (all - need + Math.min(need, mouseWork.added || 0)) / all, go: true });
  }

  // 1. A shop: twelve products of four kinds in a shuffled grid, filters by kind and by stars, a sort menu, and a cart
  // that slides in. Two goals of four, then the checkout, which counts the cart. The cheapest headphones have 3.5 stars,
  // so that goal needs the stars read, not only the prices; one lamp costs under $40; one backpack has five stars.
  function workShop(c) {
    var root = c.root;
    var CAT = {
      head: { name: t("Headphones"), icon: "headphones", n: 1, items: [t("Studio headphones"), t("Wireless earbuds"), t("Over-ear headphones")] },
      lamp: { name: t("Lamps"), icon: "lamp", n: 2, items: [t("Desk lamp"), t("Floor lamp"), t("Clip-on reading lamp")] },
      bag: { name: t("Backpacks"), icon: "bag", n: 3, items: [t("Travel backpack"), t("Laptop backpack"), t("Day pack")] },
      mug: { name: t("Mugs"), icon: "mug", n: 4, items: [t("Ceramic mug"), t("Travel mug"), t("Glass cup")] },
    };
    var KINDS = ["head", "lamp", "bag", "mug"], SORTS = { featured: t("Featured"), lowhigh: t("Price: low to high"), highlow: t("Price: high to low") };
    var P = [], byId = {}, ans = {}, seq = 0, i, up = function (a, b) { return a - b; };
    function mk(cat, k, price, stars) { var p = { id: "p" + seq++, cat: cat, name: CAT[cat].items[k], price: price, stars: stars }; P.push(p); byId[p.id] = p; return p; }
    var pr = wkDistinct(3, 24, 139).sort(up), nm = wkShuffle([0, 1, 2]), st = wkShuffle([4, 4.5]);
    mk("head", nm[0], pr[0], 3.5); ans.head = mk("head", nm[1], pr[1], st[0]).id; mk("head", nm[2], pr[2], st[1]);
    nm = wkShuffle([0, 1, 2]); var hi = wkDistinct(2, 45, 95);
    ans.lamp = mk("lamp", nm[0], wkInt(22, 38), wkPick([3.5, 4, 4.5, 5])).id; mk("lamp", nm[1], hi[0], wkPick([3.5, 4, 4.5])); mk("lamp", nm[2], hi[1], wkPick([4, 4.5, 5]));
    nm = wkShuffle([0, 1, 2]); st = wkShuffle([3.5, 4, 5]); pr = wkDistinct(3, 30, 119);
    for (i = 0; i < 3; i++) { var bp = mk("bag", nm[i], pr[i], st[i]); if (st[i] === 5) ans.bag = bp.id; }
    nm = wkShuffle([0, 1, 2]); pr = wkDistinct(3, 6, 32);
    var mugs = []; for (i = 0; i < 3; i++) mugs.push(mk("mug", nm[i], pr[i], wkPick([3.5, 4, 4.5, 5])));
    ans.mug = mugs.slice().sort(function (a, b) { return a.price - b.price; })[0].id;
    var order = wkShuffle(P.map(function (p) { return p.id; }));
    var cart = [], placed = false, open = false, msg = "", shown = { head: true, lamp: true, bag: true, mug: true }, four = false, sort = "featured", q = "";
    function has(id) { return cart.indexOf(id) >= 0; }
    function hook(id) { for (var k in ans) if (ans[k] === id) return k; return ""; }
    var bank = [
      { id: "head", text: t("Add the cheapest headphones rated 4 stars or more to your cart."), check: function () { return has(ans.head); } },
      { id: "lamp", text: t("Add a lamp that costs less than $40."), check: function () { return has(ans.lamp); } },
      { id: "bag", text: t("Add the backpack with the most stars."), check: function () { return has(ans.bag); } },
      { id: "mug", text: t("Add the cheapest mug."), check: function () { return has(ans.mug); } },
    ];
    var chosen = wkShuffle(bank).slice(0, 2);
    root.innerHTML = '<div class="wk-app"><header class="wk-top"><div class="wk-mark"><span class="wk-mic">' + svg("bag") + "</span>" + esc(t("Lumen Store")) + "</div>"
      + '<label class="wk-search">' + svg("search") + '<input type="text" placeholder="' + esc(t("Search products")) + '" aria-label="' + esc(t("Search products")) + '" autocomplete="off"></label>'
      + '<button type="button" class="wk-cartb"' + wkGoal("cart") + ">" + svg("cart") + "<span>" + esc(t("Cart")) + '</span><b class="wk-badge">0</b></button></header>'
      + '<div class="wk-shop"><aside class="wk-filters"><div class="wk-fh">' + esc(t("Category")) + "</div>"
      + KINDS.map(function (k) { return '<label class="wk-ck"><input type="checkbox" data-cat="' + k + '" checked><span>' + esc(CAT[k].name) + "</span></label>"; }).join("")
      + '<div class="wk-fh">' + esc(t("Rating")) + '</div><label class="wk-ck"><input type="checkbox" data-four><span>' + esc(t("4 stars and up")) + "</span></label></aside>"
      + '<section class="wk-catalog"><div class="wk-catbar"><span class="wk-cnt"></span><div class="wk-dd" data-dd="sort"><button type="button" class="wk-dd-b"><span class="wk-dd-l">'
      + esc(t("Sort:")) + '</span><b class="wk-dd-v"></b>' + svg("chevron", "wk-ic") + '</button><div class="wk-dd-m" hidden>'
      + ["featured", "lowhigh", "highlow"].map(function (v) { return '<button type="button" class="wk-dd-o" data-v="' + v + '">' + esc(SORTS[v]) + "</button>"; }).join("") + "</div></div></div>"
      + '<div class="wk-grid"></div></section><aside class="wk-drawer" hidden></aside></div></div>';
    var grid = root.querySelector(".wk-grid"), drawer = root.querySelector(".wk-drawer"), menu = root.querySelector(".wk-dd-m");
    function stars(s) { return '<span class="wk-stars"><span class="wk-st"><span class="wk-stb">★★★★★</span><span class="wk-stf" style="width:' + (s / 5) * 100 + '%">★★★★★</span></span><em>' + s.toFixed(1) + "</em></span>"; }
    function paintGrid() {
      var list = order.map(function (id) { return byId[id]; }).filter(function (p) { return shown[p.cat] && (!four || p.stars >= 4) && (!q || p.name.toLowerCase().indexOf(q) >= 0); });
      if (sort === "lowhigh") list.sort(function (a, b) { return a.price - b.price; }); else if (sort === "highlow") list.sort(function (a, b) { return b.price - a.price; });
      root.querySelector(".wk-cnt").textContent = t("{n} products", { n: list.length });
      root.querySelector(".wk-dd-v").textContent = SORTS[sort];
      grid.innerHTML = list.map(function (p) {
        var did = has(p.id);
        return '<article class="wk-pc"><div class="wk-pt c' + CAT[p.cat].n + '">' + svg(CAT[p.cat].icon) + "</div><h4>" + esc(p.name) + "</h4>" + stars(p.stars)
          + '<div class="wk-pr"><b>' + wkMoney(p.price) + '</b><button type="button" class="wk-addb' + (did ? " did" : "") + '" data-add="' + p.id + '"' + wkGoal(hook(p.id)) + ">"
          + esc(did ? t("Added") : t("Add to cart")) + "</button></div></article>";
      }).join("");
    }
    function paintDrawer() {
      drawer.hidden = !open;
      if (!open) return;
      var items = cart.map(function (id) { return byId[id]; }), tot = items.reduce(function (s, p) { return s + p.price; }, 0);
      drawer.innerHTML = '<div class="wk-drh"><span>' + esc(t("Cart")) + '</span><button type="button" class="wk-x" data-close aria-label="' + esc(t("Close")) + '">' + svg("x") + "</button></div>"
        + '<div class="wk-drl">' + (items.length ? items.map(function (p) {
          return '<div class="wk-ci"><div class="wk-pt c' + CAT[p.cat].n + '">' + svg(CAT[p.cat].icon) + '</div><div class="wk-cit"><b>' + esc(p.name) + "</b><span>" + wkMoney(p.price) + "</span></div>"
            + '<button type="button" class="wk-rmv" data-rm="' + p.id + '">' + esc(t("Remove")) + "</button></div>";
        }).join("") : '<p class="wk-empty">' + esc(t("Your cart is empty.")) + "</p>") + "</div>"
        + '<div class="wk-drf"><div class="wk-tot"><span>' + esc(t("Subtotal")) + "</span><span>" + wkMoney(tot) + "</span></div>"
        + (msg ? '<div class="wk-drmsg ' + (placed ? "ok" : "bad") + '">' + esc(msg) + "</div>" : "")
        + '<button type="button" class="wk-primary" data-checkout' + wkGoal("checkout") + (items.length && !placed ? "" : " disabled") + ">" + esc(t("Check out")) + "</button></div>";
    }
    function badge() { var b = root.querySelector(".wk-badge"); b.textContent = String(cart.length); play(b, [{ transform: "scale(1)" }, { transform: "scale(1.35)" }, { transform: "scale(1)" }], { duration: 350, easing: "ease-out" }); }
    c.on(root, "click", function (e) {
      var b = e.target && e.target.closest ? e.target.closest("button,input") : null;
      if (!b || !root.contains(b)) return;
      if (b.hasAttribute("data-add")) { var id = b.getAttribute("data-add"); if (!has(id)) { cart.push(id); placed = false; msg = ""; badge(); paintGrid(); paintDrawer(); c.changed(); } }
      else if (b.classList.contains("wk-cartb")) { open = !open; paintDrawer(); }
      else if (b.hasAttribute("data-close")) { open = false; paintDrawer(); }
      else if (b.hasAttribute("data-rm")) { cart.splice(cart.indexOf(b.getAttribute("data-rm")), 1); badge(); paintGrid(); paintDrawer(); c.changed(); }
      else if (b.hasAttribute("data-checkout")) {
        // the goals of the list (a goal the user skipped is not asked for)
        var need = chosen.filter(function (g) { return !g.skipped; });
        if (need.every(function (g) { return g.check(); })) { placed = true; msg = t("Order placed. Thank you!"); } else msg = t("An item from your list is not in the cart yet.");
        paintDrawer(); c.changed();
      }
      else if (b.classList.contains("wk-dd-b")) menu.hidden = !menu.hidden;
      else if (b.classList.contains("wk-dd-o")) { sort = b.getAttribute("data-v"); menu.hidden = true; paintGrid(); }
      else if (b.hasAttribute("data-cat")) { shown[b.getAttribute("data-cat")] = !!b.checked; paintGrid(); }
      else if (b.hasAttribute("data-four")) { four = !!b.checked; paintGrid(); }
    });
    c.on(root.querySelector(".wk-search input"), "input", function (e) { q = String(e.target.value || "").trim().toLowerCase(); paintGrid(); });
    c.on(c.layer, "mousedown", function (e) { if (!(e.target && e.target.closest && e.target.closest(".wk-dd"))) menu.hidden = true; }, true);
    paintGrid(); paintDrawer();
    return { goals: chosen.concat([{ id: "checkout", text: t("Open your cart and check out."), check: function () { return placed; } }]),
      extras: bank.filter(function (g) { return chosen.indexOf(g) < 0; }) };
  }

  // 2. A mail inbox: folders, a list and a reading pane. The travel messages are dragged into their folder, and two goals
  // of three: a star on the electricity bill, a link in Lina Haddad's message, the design newsletter archived.
  function workMail(c) {
    var root = c.root;
    var MAIL = [
      { k: "t1", topic: "travel", from: t("Skyway Air"), subj: t("Your flight to Istanbul is confirmed"), snip: t("Booking ref K7Q2. Departure on Thursday at 08:40 from gate 12."), link: t("View booking") },
      { k: "t2", topic: "travel", from: t("Harbor Hotel"), subj: t("Hotel reservation: three nights"), snip: t("Check-in from 14:00. Breakfast is included every morning."), link: t("Manage reservation") },
      { k: "t3", topic: "travel", from: t("RailLink"), subj: t("Train tickets for Saturday"), snip: t("Two seats in coach 5, leaving at 10:15 from platform 3."), link: t("Show tickets") },
      { k: "b1", topic: "bills", from: t("City Power"), subj: t("Electricity bill for October"), snip: t("The amount due is $64.20, to be paid by 15 December."), link: t("Pay bill") },
      { k: "b2", topic: "bills", from: t("FiberNet"), subj: t("Your internet invoice is ready"), snip: t("Invoice 20431 for November, total $39.00."), link: t("Open invoice") },
      { k: "w1", topic: "work", from: t("Lina Haddad"), subj: t("Agenda for Monday’s meeting"), snip: t("Three items: the budget, the new site and hiring."), link: t("View agenda") },
      { k: "w2", topic: "work", from: t("Omar Saleh"), subj: t("Draft report attached"), snip: t("I added the numbers from the last quarter. Comments welcome."), link: t("Open draft") },
      { k: "f1", topic: "family", from: t("Mum"), subj: t("Dinner on Friday?"), snip: t("Your aunt is visiting. Come at seven and bring bread."), link: t("Reply") },
      { k: "n1", topic: "news", from: t("Design Weekly"), subj: t("This week in design"), snip: t("Five tools we liked this month, and one we did not."), link: t("Read online") },
    ];
    var TIMES = ["09:41", "09:12", "08:57", "08:30", "07:55", t("Mon"), t("Sun"), t("Sat"), t("Fri")];
    var M = wkShuffle(MAIL).map(function (m, i) { m.folder = "inbox"; m.star = false; m.unread = Math.random() < 0.55; m.time = TIMES[i]; return m; });
    function get(k) { for (var i = 0; i < M.length; i++) if (M[i].k === k) return M[i]; return null; }
    var FOLD = [["inbox", "inbox", t("Inbox")], ["starred", "star", t("Starred")], ["work", "folder", t("Work")], ["travel", "folder", t("Travel")], ["bills", "folder", t("Bills")],
      ["family", "folder", t("Family")], ["archive", "archive", t("Archives")]];
    function fname(f) { for (var i = 0; i < FOLD.length; i++) if (FOLD[i][0] === f) return FOLD[i][2]; return f; }
    var view = "inbox", sel = null, clicked = null, drag = null, ghost = null;
    var bank = [
      { id: "star", text: t("Star the electricity bill."), check: function () { return get("b1").star; } },
      { id: "agenda", text: t("Open the message from Lina Haddad and click “View agenda”."), check: function () { return clicked === "w1"; } },
      { id: "archive", text: t("Archive the design newsletter."), check: function () { return get("n1").folder === "archive"; } },
    ];
    var chosen = wkShuffle(bank).slice(0, 2);
    var travel = { id: "travel", text: t("Move the travel messages into the Travel folder."),
      check: function () { return M.filter(function (m) { return m.topic === "travel"; }).every(function (m) { return m.folder === "travel"; }); } };
    var goals = wkShuffle([travel].concat(chosen));
    var extras = bank.filter(function (g) { return chosen.indexOf(g) < 0; }).concat([
      { id: "invoice", text: t("Move the internet invoice into Bills."), check: function () { return get("b2").folder === "bills"; } },
      { id: "mum", text: t("Star the message from Mum."), check: function () { return get("f1").star; } }]);
    root.innerHTML = '<div class="wk-app"><header class="wk-top"><div class="wk-mark"><span class="wk-mic">' + svg("mail") + "</span>" + esc(t("Mail")) + "</div>"
      + '<label class="wk-search">' + svg("search") + '<input type="text" placeholder="' + esc(t("Search mail")) + '" aria-label="' + esc(t("Search mail")) + '" autocomplete="off"></label></header>'
      + '<div class="wk-mail"><nav class="wk-folders"></nav><section class="wk-mlist"></section><section class="wk-preview"></section></div></div>';
    var app = root.querySelector(".wk-app"), folds = root.querySelector(".wk-folders"), list = root.querySelector(".wk-mlist"), pv = root.querySelector(".wk-preview");
    function inView(m) { return view === "starred" ? m.star : m.folder === view; }
    // the test's way to each goal's target
    function rowHook(m) { return m.topic === "travel" ? "travel" : m.k === "w1" ? "agenda-row" : m.k === "n1" ? "archive-row" : m.k === "b2" ? "invoice" : ""; }
    function paintFolders() {
      folds.innerHTML = FOLD.map(function (f) {
        var n = M.filter(function (m) { return f[0] === "starred" ? m.star : m.folder === f[0]; }).length;
        return '<button type="button" class="wk-fold' + (f[0] === view ? " on" : "") + '" data-f="' + f[0] + '"' + wkGoal(f[0] === "travel" || f[0] === "bills" || f[0] === "archive" ? f[0] + "-folder" : "") + ">"
          + svg(f[1]) + "<span>" + esc(f[2]) + '</span><b class="wk-fc">' + (n || "") + "</b></button>";
      }).join("");
    }
    function paintList() {
      var here = M.filter(inView);
      list.innerHTML = here.length ? here.map(function (m) {
        return '<div class="wk-mrow' + (m.unread ? " unread" : "") + (m.k === sel ? " sel" : "") + '" data-k="' + m.k + '"' + wkGoal(rowHook(m)) + ">"
          + '<button type="button" class="wk-mstar' + (m.star ? " on" : "") + '" data-star="' + m.k + '" aria-label="' + esc(t("Star")) + '"' + wkGoal(m.k === "b1" ? "star" : m.k === "f1" ? "mum" : "") + ">" + svg("star") + "</button>"
          + '<div class="wk-mtext"><div class="wk-mfrom">' + esc(m.from) + '</div><div class="wk-msubj">' + esc(m.subj) + '</div><div class="wk-msnip">' + esc(m.snip) + "</div></div><time>" + esc(m.time) + "</time></div>";
      }).join("") : '<p class="wk-mempty">' + esc(t("No messages here.")) + "</p>";
    }
    function paintPv() {
      var m = sel && get(sel);
      if (!m) { pv.innerHTML = '<div class="wk-pvempty">' + esc(t("Select a message to read it.")) + "</div>"; return; }
      pv.innerHTML = '<div class="wk-pvh"><h4>' + esc(m.subj) + "</h4><span>" + esc(m.from) + " · " + esc(m.time) + "</span>"
        + '<div class="wk-pva"><button type="button" class="wk-smallb" data-arch="' + m.k + '"' + wkGoal(m.k === "n1" ? "archive" : "") + ">" + svg("archive") + esc(t("Archive")) + "</button>"
        + '<button type="button" class="wk-smallb" data-star="' + m.k + '" aria-label="' + esc(t("Star")) + '">' + svg("star") + (m.star ? "★" : "☆") + "</button></div></div>"
        + '<div class="wk-pvb"><p>' + esc(m.snip) + '</p><button type="button" class="wk-plink' + (clicked === m.k ? " did" : "") + '" data-link="' + m.k + '"' + wkGoal(m.k === "w1" ? "agenda" : "") + ">"
        + svg("link") + esc(m.link) + "</button><p>" + esc(t("Best regards,")) + "<br>" + esc(m.from) + "</p></div>";
    }
    function paint() { paintFolders(); paintList(); paintPv(); }
    function move(m, f) {
      if (f === "starred") m.star = true; else m.folder = f;
      if (sel === m.k && !inView(m)) sel = null;
      c.toast(f === "starred" ? "★" : t("Moved to {f}", { f: fname(f) }));
      paint(); c.changed();
    }
    function folderAt(x, y) {
      var b = folds.querySelectorAll(".wk-fold");
      for (var i = 0; i < b.length; i++) { var r = b[i].getBoundingClientRect(); if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return b[i]; }
      return null;
    }
    // a message is dragged by its row (not by its star); a press that does not move opens it
    c.on(root, "mousedown", function (e) {
      if (e.button) return;
      var row = e.target && e.target.closest ? e.target.closest(".wk-mrow") : null;
      if (!row || e.target.closest(".wk-mstar")) return;
      drag = { k: row.getAttribute("data-k"), x: e.clientX, y: e.clientY, on: false }; e.preventDefault();
    });
    c.on(window, "mousemove", function (e) {
      if (!drag) return;
      if (!drag.on && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 6) { drag.on = true; ghost = el("div", "wk-ghost", get(drag.k).subj); app.appendChild(ghost); }
      if (!drag.on) return;
      var r = app.getBoundingClientRect(), f = folderAt(e.clientX, e.clientY), b = folds.querySelectorAll(".wk-fold");
      ghost.style.left = e.clientX - r.left + "px"; ghost.style.top = e.clientY - r.top + "px";
      for (var i = 0; i < b.length; i++) b[i].classList.toggle("drop", b[i] === f);
    });
    c.on(window, "mouseup", function (e) {
      if (!drag) return;
      var d = drag, m = get(d.k), b = folds.querySelectorAll(".wk-fold");
      drag = null;
      if (ghost) { ghost.remove(); ghost = null; }
      for (var i = 0; i < b.length; i++) b[i].classList.remove("drop");
      if (d.on) { var f = folderAt(e.clientX, e.clientY); if (f && f.getAttribute("data-f") !== view) move(m, f.getAttribute("data-f")); return; }
      sel = d.k; m.unread = false; paint();
    });
    c.on(root, "click", function (e) {
      var b = e.target && e.target.closest ? e.target.closest("button") : null;
      if (!b || !root.contains(b)) return;
      if (b.hasAttribute("data-f")) { view = b.getAttribute("data-f"); sel = null; paint(); }
      else if (b.hasAttribute("data-star")) { var m = get(b.getAttribute("data-star")); m.star = !m.star; paint(); c.changed(); }
      else if (b.hasAttribute("data-arch")) move(get(b.getAttribute("data-arch")), "archive");
      else if (b.hasAttribute("data-link")) { clicked = b.getAttribute("data-link"); paintPv(); c.changed(); }
    });
    paint();
    return { goals: goals, extras: extras };
  }

  // 3. A news article: the sentence that says when the bridge opened is selected by dragging over its words, and two goals
  // of three: double-click the engineer's family name, select how many cars cross a day, open the related article about
  // the ferry. The selection is drawn here (one span a word), as the pad's is, so it behaves alike in every browser and
  // inside the shadow root; it runs over the lines in the language's own direction.
  function workArticle(c) {
    var root = c.root, words = [], sent = [], wi = 0;
    var STORY = [
      [t("For most of its history, Westbrook was a town of two halves."), t("The river that runs through it is wide and fast in spring, and the old ferry could carry only a dozen people at a time.")],
      [t("The idea of a bridge came from a local engineer, Samir Nassar, who drew the first plans on the back of a school timetable."), t("Work began in 1958 and took more than three years."),
        t("The bridge finally opened in October 1961, with almost two thousand people waiting on both banks.")],
      [t("Today the bridge carries about nine thousand cars a day."), t("The ferry still runs in summer, mostly for visitors who want to see the town from the water.")],
    ];
    STORY.forEach(function (par) { par.forEach(function (s) { var a = wi; s.split(/\s+/).forEach(function (w) { if (w) { words.push(w); wi++; } }); sent.push([a, wi - 1]); }); });
    function clean(w) { return w.replace(/[.,،؛:!?"“”'’()]/g, ""); }
    function find(w) { for (var i = 0; i < words.length; i++) if (clean(words[i]) === w) return i; return -1; }
    // the words the goals are about, found in the text of the panel's language: the family name, the year, "nine thousand cars"
    var engIx = find(t("Nassar")), beganIx = find("1958"), carsA = find(t("nine")), carsB = carsA >= 0 ? carsA + 2 : -1, open = sent[4];
    // the date in that sentence, "October 1961" (the year, and the month before it, in either language)
    var yearIx = -1;
    for (var yi = open[0]; yi <= open[1]; yi++) if (clean(words[yi]) === "1961") { yearIx = yi; break; }
    var hooks = {};
    hooks[open[0]] = "open-a"; hooks[open[1]] = "open-b";
    if (yearIx > open[0]) hooks[yearIx] = "open-y";
    if (engIx >= 0) hooks[engIx] = "eng";
    if (beganIx >= 0) hooks[beganIx] = "began";
    if (carsA >= 0) { hooks[carsA] = "cars-a"; hooks[carsB] = "cars-b"; }
    var html = "", k = 0;
    STORY.forEach(function (par) {
      html += "<p>";
      par.forEach(function (s) { s.split(/\s+/).forEach(function (w) { if (!w) return; html += '<span class="wk-w" data-i="' + k + '"' + wkGoal(hooks[k]) + ">" + esc(w) + "</span> "; k++; }); });
      html += "</p>";
    });
    var flag = { open: false, eng: false, cars: false, ferry: false, began: false };
    var bank = [
      { id: "eng", text: t("Double-click the engineer’s family name."), check: function () { return flag.eng; } },
      { id: "cars", text: t("Select how many cars cross the bridge each day."), check: function () { return flag.cars; } },
      { id: "ferry", text: t("Open the related article about the old ferry."), check: function () { return flag.ferry; } },
    ];
    var chosen = wkShuffle(bank).slice(0, 2);
    var goals = wkShuffle([{ id: "open", text: t("Select the sentence that says when the bridge opened."), check: function () { return flag.open; } }].concat(chosen));
    var extras = bank.filter(function (g) { return chosen.indexOf(g) < 0; }).concat([{ id: "began", text: t("Double-click the year work on the bridge began."), check: function () { return flag.began; } }]);
    var RELATED = [t("How the old ferry worked"), t("Ten walks along the river"), t("Trains that never came to Westbrook"), t("A short history of the market")];
    var MOST = [t("Market hours change for winter"), t("The school choir wins again"), t("Roadworks on Mill Street")];
    var NAV = [t("News"), t("Town"), t("Culture"), t("Weather")];
    var bridge = '<svg viewBox="0 0 600 150" role="img" aria-label="' + esc(t("Westbrook bridge, 1961")) + '"><rect class="wk-sky" width="600" height="150"/><rect class="wk-water" y="104" width="600" height="46"/>'
      + '<path class="wk-bank" d="M0 92h70l22 58H0Z"/><path class="wk-bank" d="M600 92H530l-22 58h92Z"/><rect class="wk-deck" x="60" y="86" width="480" height="9" rx="2"/>'
      + '<path class="wk-arch" d="M92 134a52 52 0 0 1 104 0M196 134a52 52 0 0 1 104 0M300 134a52 52 0 0 1 104 0M404 134a52 52 0 0 1 104 0"/></svg>';
    root.innerHTML = '<div class="wk-app"><header class="wk-top wk-paper"><div class="wk-mark">' + esc(t("The Riverside Journal")) + '</div><nav class="wk-pnav">'
      + NAV.map(function (x) { return '<a href="#" data-nav>' + esc(x) + "</a>"; }).join("") + "</nav></header>"
      + '<div class="wk-art"><article class="wk-story"><h2>' + esc(t("A bridge that changed a small town")) + '</h2><p class="wk-byl">' + esc(t("By Maya Karam · 4 min read")) + "</p>"
      + '<figure class="wk-fig">' + bridge + "<figcaption>" + esc(t("Westbrook bridge, 1961")) + '</figcaption></figure><div class="wk-body">' + html + "</div></article>"
      + '<aside class="wk-side"><h5>' + esc(t("Related")) + "</h5><ul>"
      + RELATED.map(function (r, i) { return '<li><a href="#" data-r="' + i + '"' + wkGoal(i === 0 ? "ferry" : "") + ">" + esc(r) + "</a></li>"; }).join("")
      + "</ul><h5>" + esc(t("Most read")) + '</h5><ul class="wk-most">' + MOST.map(function (r) { return '<li><a href="#" data-nav>' + esc(r) + "</a></li>"; }).join("") + "</ul></aside></div></div>";
    var body = root.querySelector(".wk-body"), spans = Array.prototype.slice.call(body.querySelectorAll(".wk-w"));
    var anchor = -1, focus = -1, down = false;
    // the word under a point, else the nearest one within `reach` px (a line apart counts four times), as the pad's
    function wordAt(x, y, reach) {
      var best = -1, bd = reach;
      for (var i = 0; i < spans.length; i++) {
        var r = spans[i].getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return i;
        var d = Math.max(r.left - x, 0, x - r.right) + 4 * Math.max(r.top - y, 0, y - r.bottom);
        if (d <= bd) { bd = d; best = i; }
      }
      return best;
    }
    function paintSel() { var lo = Math.min(anchor, focus), hi = Math.max(anchor, focus); spans.forEach(function (s, i) { s.classList.toggle("sel", anchor >= 0 && i >= lo && i <= hi); }); }
    // the words selected, at the release: the sentence (a word more or less at either end), or any part of it that holds
    // its date (the owner, 30 Nov: "The bridge finally opened in October 1961" was refused, since only the whole sentence
    // counted, though that part is the answer); the number of cars ("nine thousand" is the answer, "about nine thousand
    // cars a day" too)
    function judge() {
      if (anchor < 0) return;
      var lo = Math.min(anchor, focus), hi = Math.max(anchor, focus);
      if (Math.abs(lo - open[0]) <= 1 && Math.abs(hi - open[1]) <= 1) flag.open = true;
      if (yearIx > open[0] && lo >= open[0] - 1 && hi <= open[1] + 1 && lo <= yearIx - 1 && hi >= yearIx) flag.open = true;
      if (carsA >= 0 && lo >= carsA - 1 && lo <= carsA && hi >= carsA + 1 && hi <= carsB + 2) flag.cars = true;
      c.changed();
    }
    c.on(body, "mousedown", function (e) { if (e.button) return; var w = wordAt(e.clientX, e.clientY, 30); if (w < 0) return; anchor = focus = w; down = true; paintSel(); e.preventDefault(); });
    c.on(window, "mousemove", function (e) { if (!down) return; var w = wordAt(e.clientX, e.clientY, 1e9); if (w >= 0 && w !== focus) { focus = w; paintSel(); } });
    c.on(window, "mouseup", function () { if (!down) return; down = false; judge(); });
    c.on(body, "dblclick", function (e) {
      var w = wordAt(e.clientX, e.clientY, 0);
      if (w < 0) return;
      anchor = focus = w; paintSel();
      if (w === engIx) flag.eng = true;
      if (w === beganIx) flag.began = true;
      c.changed();
    });
    c.on(root, "click", function (e) {
      var a = e.target && e.target.closest ? e.target.closest("a") : null;
      if (!a || !root.contains(a)) return;
      e.preventDefault();
      if (a.hasAttribute("data-r")) { a.classList.add("vis"); if (a.getAttribute("data-r") === "0") { flag.ferry = true; c.changed(); } }
    });
    return { goals: goals, extras: extras };
  }

  // 4. Account settings: four tabs of switches, menus, radios, a slider and colours, and a save bar. Two goals of five are
  // made on the controls, then saved: the last goal counts the values saved.
  function workSettings(c) {
    var root = c.root;
    var COL = { indigo: "#6366f1", green: "#16a34a", orange: "#ea7a1a", rose: "#e11d63", teal: "#0d9488", slate: "#64748b" };
    var CNAME = { indigo: t("Indigo"), green: t("Green"), orange: t("Orange"), rose: t("Rose"), teal: t("Teal"), slate: t("Slate") };
    function copy(o) { var x = {}; for (var k in o) x[k] = o[k]; return x; }
    var val = { email: true, push: false, weekly: false, time: "08:00", quiet: 23, lang: LANG, datefmt: "mdy", tz: "dam", priv: false, online: true, search: true, msg: "all", accent: "indigo" };
    var saved = copy(val), savedOnce = false, tab = "profile", sliding = false;
    var bank = [
      { id: "weekly", text: t("Turn on the weekly report and set its delivery time to 09:00."), ok: function (v) { return v.weekly && v.time === "09:00"; } },
      { id: "dmy", text: t("Show dates as day/month/year."), ok: function (v) { return v.datefmt === "dmy"; } },
      { id: "priv", text: t("Make your profile private and hide when you’re online."), ok: function (v) { return v.priv && !v.online; } },
      { id: "quiet", text: t("Make quiet hours start at 22:00."), ok: function (v) { return v.quiet === 22; } },
      { id: "green", text: t("Change the accent colour to green."), ok: function (v) { return v.accent === "green"; } },
    ];
    var picked = wkShuffle(bank).slice(0, 2);
    var chosen = picked.map(function (g) { return { id: g.id, text: g.text, ok: g.ok, check: function () { return g.ok(val); } }; });
    var goals = chosen.concat([{ id: "save", text: t("Save your changes."),
      check: function () { return savedOnce && chosen.every(function (g) { return g.skipped || g.ok(saved); }); } }]);
    var extras = bank.filter(function (g) { return picked.indexOf(g) < 0; }).map(function (g) { return { id: g.id, text: g.text, check: function () { return g.ok(saved); } }; });
    function dirty() { for (var k in val) if (val[k] !== saved[k]) return true; return false; }
    var TABS = [["profile", "user", t("Profile")], ["notif", "bell", t("Notifications")], ["lang", "globe", t("Language and region")], ["priv", "lock", t("Privacy")]];
    function sw(k, g) { return '<button type="button" class="wk-sw" role="switch" aria-checked="' + !!val[k] + '" data-sw="' + k + '"' + wkGoal(g) + "><i></i></button>"; }
    function row(label, hint, ctl) { return '<div class="wk-srow"><div class="wk-sl"><b>' + esc(label) + "</b>" + (hint ? "<span>" + esc(hint) + "</span>" : "") + "</div>" + ctl + "</div>"; }
    // a menu (key, [[value, label]], disabled, {value: goal}), radios (key, [[value, label]], {value: goal})
    function dd(k, opt, dis, g) {
      var cur = opt.filter(function (o) { return o[0] === val[k]; })[0] || opt[0];
      return '<div class="wk-dd" data-dd="' + k + '"><button type="button" class="wk-dd-b"' + (dis ? " disabled" : "") + '><b class="wk-dd-v">' + esc(cur[1]) + "</b>" + svg("chevron", "wk-ic") + "</button>"
        + '<div class="wk-dd-m" hidden>' + opt.map(function (o) {
          return '<button type="button" class="wk-dd-o' + (o[0] === val[k] ? " on" : "") + '" data-v="' + esc(o[0]) + '"' + wkGoal(g && g[o[0]]) + ">" + esc(o[1]) + "</button>"; }).join("") + "</div></div>";
    }
    function radios(k, opt, g) {
      return '<div class="wk-radios">' + opt.map(function (o) {
        return '<button type="button" class="wk-ro" role="radio" aria-checked="' + (val[k] === o[0]) + '" data-ro="' + k + '" data-v="' + esc(o[0]) + '"' + wkGoal(g && g[o[0]]) + "><i></i><span>" + esc(o[1]) + "</span></button>";
      }).join("") + "</div>";
    }
    function pct() { return ((val.quiet - 18) / 5) * 100; }
    function pane() {
      if (tab === "profile") return "<h3>" + esc(t("Profile")) + "</h3>" + row(t("Display name"), "", '<div class="wk-inp">' + esc(t("Alex Morgan")) + "</div>")
        + row(t("Email"), "", '<div class="wk-inp" dir="ltr">alex.morgan@example.com</div>')
        + row(t("Accent colour"), t("Used for buttons and links"), '<div class="wk-sws">' + Object.keys(COL).map(function (k) {
          return '<button type="button" class="wk-swc' + (val.accent === k ? " on" : "") + '" data-col="' + k + '" style="--c:' + COL[k] + '" aria-label="' + esc(CNAME[k]) + '" title="' + esc(CNAME[k]) + '"'
            + wkGoal(k === "green" ? "green" : "") + "></button>"; }).join("") + "</div>");
      if (tab === "notif") return "<h3>" + esc(t("Notifications")) + "</h3>" + row(t("Email notifications"), t("A message for every new comment"), sw("email"))
        + row(t("Push notifications"), t("On this device"), sw("push")) + row(t("Weekly report"), t("A summary of your week"), sw("weekly", "weekly"))
        + row(t("Delivery time"), t("When the weekly report arrives"), dd("time", ["07:00", "08:00", "09:00", "10:00", "11:00"].map(function (x) { return [x, x]; }), !val.weekly, { "09:00": "weekly-time" }))
        + row(t("Quiet hours start"), t("No notifications after this time"), '<div class="wk-sld"><div class="wk-sldt" data-sld="quiet"' + wkGoal("quiet") + '><i class="wk-sldf" style="width:' + pct() + '%"></i>'
          + '<b class="wk-sldk" style="inset-inline-start:' + pct() + '%"></b></div><div class="wk-slds"><span dir="ltr">18:00</span><span class="wk-sldv" dir="ltr">' + val.quiet + ':00</span><span dir="ltr">23:00</span></div></div>');
      if (tab === "lang") return "<h3>" + esc(t("Language and region")) + "</h3>"
        + row(t("Language"), "", dd("lang", [["en", t("English")], ["ar", t("العربية")], ["fr", t("Français")], ["de", t("Deutsch")], ["tr", t("Türkçe")]]))
        + row(t("Date format"), "", radios("datefmt", [["dmy", "31/12/2026"], ["mdy", "12/31/2026"], ["ymd", "2026-12-31"]], { dmy: "dmy" }))
        + row(t("Time zone"), "", dd("tz", [["dam", t("Damascus (UTC+3)")], ["ist", t("Istanbul (UTC+3)")], ["ber", t("Berlin (UTC+1)")], ["lon", t("London (UTC+0)")]]));
      return "<h3>" + esc(t("Privacy")) + "</h3>" + row(t("Private profile"), t("Only people you approve see your posts"), sw("priv", "priv")) + row(t("Show when I’m online"), "", sw("online", "online"))
        + row(t("Let search engines find me"), "", sw("search")) + row(t("Who can message me"), "", radios("msg", [["all", t("Everyone")], ["follow", t("People I follow")], ["none", t("No one")]]));
    }
    function saveNote() { var d = dirty(); return { cls: "wk-savem" + (d ? " dirty" : ""), text: d ? t("You have unsaved changes") : savedOnce ? t("All changes saved") : "" }; }
    function paint() {
      var d = dirty(), n = saveNote();
      root.innerHTML = '<div class="wk-app"><header class="wk-top"><div class="wk-mark"><span class="wk-mic">' + svg("sliders") + "</span>" + esc(t("Account settings")) + "</div></header>"
        + '<div class="wk-set"><nav class="wk-stabs">' + TABS.map(function (x) {
          return '<button type="button" class="wk-stab' + (x[0] === tab ? " on" : "") + '" data-tab="' + x[0] + '">' + svg(x[1]) + "<span>" + esc(x[2]) + "</span></button>"; }).join("")
        + '</nav><div class="wk-spane"><div class="wk-sbody">' + pane() + '</div><div class="wk-save"><span class="' + n.cls + '">' + esc(n.text) + "</span>"
        + '<button type="button" class="wk-ghostb" data-act="discard"' + (d ? "" : " disabled") + ">" + esc(t("Discard")) + "</button>"
        + '<button type="button" class="wk-primary" data-act="save"' + wkGoal("save") + (d ? "" : " disabled") + ">" + esc(t("Save changes")) + "</button></div></div></div></div>";
    }
    // the slider follows the pointer while its button is held, right to left in Arabic
    function setQuiet(x) {
      var tr = root.querySelector("[data-sld]");
      if (!tr) return;
      var r = tr.getBoundingClientRect(), f = (x - r.left) / Math.max(1, r.width);
      if (getComputedStyle(tr).direction === "rtl") f = 1 - f;
      var v = Math.round(18 + Math.max(0, Math.min(1, f)) * 5);
      if (v === val.quiet) return;
      val.quiet = v;
      var p = pct(), n = saveNote(), m = root.querySelector(".wk-savem"), bs = root.querySelectorAll(".wk-save button");
      root.querySelector(".wk-sldf").style.width = p + "%"; root.querySelector(".wk-sldk").style.insetInlineStart = p + "%"; root.querySelector(".wk-sldv").textContent = v + ":00";
      m.className = n.cls; m.textContent = n.text;
      for (var i = 0; i < bs.length; i++) bs[i].disabled = !dirty();
      c.changed();
    }
    c.on(root, "mousedown", function (e) {
      var tg = e.target && e.target.closest ? e.target : null;
      if (!(tg && tg.closest(".wk-dd"))) { var ms = root.querySelectorAll(".wk-dd-m"); for (var i = 0; i < ms.length; i++) ms[i].hidden = true; }
      if (tg && tg.closest("[data-sld]") && !e.button) { sliding = true; setQuiet(e.clientX); e.preventDefault(); }
    });
    c.on(window, "mousemove", function (e) { if (sliding) setQuiet(e.clientX); });
    c.on(window, "mouseup", function () { if (sliding) { sliding = false; paint(); } });
    c.on(root, "click", function (e) {
      var b = e.target && e.target.closest ? e.target.closest("button") : null;
      if (!b || !root.contains(b)) return;
      if (b.hasAttribute("data-tab")) { tab = b.getAttribute("data-tab"); paint(); return; }
      if (b.hasAttribute("data-sw")) { var k = b.getAttribute("data-sw"); val[k] = !val[k]; }
      else if (b.classList.contains("wk-dd-b")) {
        var m = b.parentNode.querySelector(".wk-dd-m"), was = m.hidden, ms = root.querySelectorAll(".wk-dd-m");
        for (var i = 0; i < ms.length; i++) ms[i].hidden = true;
        m.hidden = !was;
        return;
      }
      else if (b.classList.contains("wk-dd-o")) val[b.closest("[data-dd]").getAttribute("data-dd")] = b.getAttribute("data-v");
      else if (b.hasAttribute("data-ro")) val[b.getAttribute("data-ro")] = b.getAttribute("data-v");
      else if (b.hasAttribute("data-col")) val.accent = b.getAttribute("data-col");
      else if (b.getAttribute("data-act") === "save") { saved = copy(val); savedOnce = true; c.toast(t("Changes saved")); }
      else if (b.getAttribute("data-act") === "discard") val = copy(saved);
      else return;
      paint(); c.changed();
    });
    paint();
    return { goals: goals, extras: extras };
  }

  var WORK_APPS = {
    shop: { icon: "cart", name: function () { return t("Shop"); }, build: workShop },
    mail: { icon: "mail", name: function () { return t("Mail"); }, build: workMail },
    article: { icon: "doc", name: function () { return t("Article"); }, build: workArticle },
    settings: { icon: "sliders", name: function () { return t("Settings"); }, build: workSettings },
  };

  // The session: a cover, the tasks from the first one not on file, then the passkey and the model, in one window.
  // opts: mouseSampleFlow's (onClose, dismissLabel, allowReset, onEnrolled, resolveOnTrained, onAlreadyEnrolled), and
  //       topUp: true for a trained profile's top-up (2026-11-30, mouseTopUpWork);
  // at: { added, needed (the samples the server has and wants), per (windows in a sample: the server takes a work sample
  //       of exactly this many), confirm (they all wait already), building (they are in and the model is being built),
  //       note (said above the cover) }
  // A top-up's samples wait in the user's open top-up (its answers count them in `topUp`), the passkey given again adds
  // them to the profile and the model is rebuilt; the present model stays in use until then, and judges none of the
  // session's movement (the window carries data-topup: topUpPause, samplesMark). None of the first enrolment's state
  // (its phase, its half, the panel's row) is touched by it.
  function mouseWorkFlow(opts, at) {
    if (endSampleFlow) endSampleFlow();
    var TU = !!opts.topUp;
    var needed = Math.max(1, Number(at.needed) || 4), per = Number(at.per) || MOUSE_SAMPLE_WINDOWS;
    var S = { i: Math.max(0, Math.min(needed, Number(at.added) || 0)), mode: "", active: false, sending: false, confirming: false, building: false, ended: false,
      goals: [], extras: [], cur: null, curAt: 0, tracker: null, iv: null, offs: [], seq: 0, lang: LANG, nextT: null, pollT: null, toastT: null, watch: null };
    if (at.building) S.i = needed;   // the samples are in: the model is being built
    if (!TU) {
      mouseHalf = "work"; mouseWork = { added: S.i, needed: needed };
      if (obState && !obState.mouse) obState.mousePhase = at.building ? "training" : at.confirm || S.i >= needed ? "confirm" : "work";
    }
    var TITLE = TU ? "More mouse samples" : "Work session";
    // In the onboarding the × signs out, as on the pad (and is shown only when the page names its sign-in page).
    openWiz('<div class="wk" id="cwork"' + (TU ? ' data-topup="mouse"' : "") + '>'
      + '<div class="wk-head"><div class="brand"><span class="b2">' + svg("logo") + '</span>CONTINUUM · <span data-t="secure onboarding">' + h("secure onboarding") + "</span></div>"
      + '<div class="wk-title" data-t="' + TITLE + '">' + h(TITLE) + '</div><div class="wk-pips" aria-hidden="true"></div></div>'
      + '<div class="wk-goal"><span class="wk-gic"></span><div class="wk-gtxt"><div class="wk-gnow" aria-live="polite"></div><ol class="wk-glist"></ol></div><span class="wk-gtask"></span></div>'
      + '<div class="wk-msg" role="alert"></div><div class="e"></div><div class="wk-scroll"><div class="wk-stage"></div></div>'
      + '<div class="wk-foot"><span class="wk-count"></span><span class="wk-sp"></span>'
      + (opts.allowReset ? '<a href="#" class="danger wk-reset">' + svg("trash") + h("Reset my mouse profile") + "</a>" : "")
      + '<button type="button" class="wk-lnk wk-skip" data-t="Skip this goal">' + h("Skip this goal") + "</button>"
      // outside the onboarding the session can wait: what is on file stays, the task on screen is drawn anew when it goes on
      + (opts.dismissLabel ? '<button type="button" class="wk-lnk wk-later">' + h("Continue later") + "</button>" : "")
      + '</div><div class="wk-toast" role="status" aria-live="polite"></div><div class="wizload"><span class="wizspin"></span><span class="wk-loadt"></span></div></div>',
      opts.onClose === doLogout ? doLogout : close, "work");
    var card = wizEl.querySelector("#cwork"), stage = card.querySelector(".wk-stage"), scroller = card.querySelector(".wk-scroll"), goalBar = card.querySelector(".wk-goal");
    var gic = card.querySelector(".wk-gic"), gnow = card.querySelector(".wk-gnow"), glist = card.querySelector(".wk-glist"), gtask = card.querySelector(".wk-gtask");
    var msgEl = card.querySelector(".wk-msg"), errEl = card.querySelector(":scope > .e"), count = card.querySelector(".wk-count"), skip = card.querySelector(".wk-skip"), toastEl = card.querySelector(".wk-toast");
    var load = card.querySelector(".wizload"), loadT = card.querySelector(".wk-loadt"), later = card.querySelector(".wk-later"), reset = card.querySelector(".wk-reset");
    if (TU) samplesMark(true);

    // every listener a task adds (on its app, the session's layer, the window) goes with the task
    function on(node, type, fn, opt) { node.addEventListener(type, fn, opt); S.offs.push(function () { node.removeEventListener(type, fn, opt); }); }
    function stopTask() {
      S.active = false;
      if (S.iv) clearInterval(S.iv);
      S.iv = null;
      while (S.offs.length) { try { S.offs.pop()(); } catch (e) {} }
      if (S.tracker) { S.tracker.stop(); S.tracker = null; }
    }
    function end() {
      if (S.ended) return;
      S.ended = true;
      stopTask();
      clearTimeout(S.nextT); clearTimeout(S.pollT); clearTimeout(S.toastT); clearInterval(S.watch);
      if (endSampleFlow === end) endSampleFlow = null;
      if (workHook === relang) workHook = null;
      if (TU) { samplesMark(false); S.building = false; return; }   // a top-up's rebuild: the present model judges until the new one is in
      if (S.building) {   // left while the model is being built: the panel follows the build from here (watchMouseBuild)
        S.building = false;
        mouseUse = useFrom({ added: needed, needed: needed }, "enrol", true); mouseUse.building = true;
        mouseBuiltNext = afterBuilt;   // and does then what this window would have done
        watchMouseBuild();
      }
    }
    // Once the model is there: the opener's follow-up (the panel's: the mouse on), or the mouse on unless the organisation
    // turned it off. Not before the guard has started (the onboarding's own end starts it).
    function afterBuilt() {
      if (opts.onEnrolled) opts.onEnrolled();
      else if (started && cfg.mouse !== "off" && !mouseOn) setMouse(true);
    }
    endSampleFlow = end; workHook = relang;
    // × (outside the onboarding) or "Continue later": what is on file stays, and the panel says where the enrolment is.
    // A top-up's samples wait in its open top-up, which ends by itself after its hour: "+" within it goes on from them.
    function close() {
      var mode = S.mode;
      end();
      opts.onClose();
      if (TU) return;
      if (mode === "confirm") beginMouseUse({ phase: "confirm", use: { added: needed, needed: needed } });   // its card asks for the passkey
      else if (mode !== "building") { if (obState && !obState.mouse) obState.mousePhase = "work"; showWorkRow(); }
    }
    // The account was locked meanwhile (the other channel, another tab): the passkey prompt comes first, and this window,
    // which would cover it, gives way. After the passkey the session goes on from what the server still holds (a lock
    // drops the samples that wait, so the tasks begin again).
    function lockedNow() {
      end(); closeWiz();
      if (!locked) { locked = true; showModal(); }
      stepUpOnSuccess = chain(stepUpOnSuccess, function () { if (TU) mouseFromStatus(); else mouseSampleFlow(opts); });
    }
    // the organisation turned the mouse off meanwhile (its console)
    // (in the onboarding it goes on without the mouse: "off", which it never takes for a model)
    function giveUp() {
      end(); closeWiz();
      if (opts.onClose !== doLogout) opts.onClose(); else if (opts.resolveOnTrained) opts.resolveOnTrained("off");
    }
    // the pad's samples are not all on file (a reset elsewhere); for a top-up, where the server says the profile stands
    function toPad() { end(); if (TU) mouseFromStatus(); else mouseSampleFlow(opts); }
    // A top-up's sample or passkey refused because the top-up is not open any more (its hour passed, or it was confirmed
    // or a reset made from another window): the window of the profile as it is, which says so (gone), or, the top-up
    // still open, its tasks again from what waits (note).
    function topUpOver(noteText) { end(); mouseFromStatus(noteText, t(TOPUP_ENDED)); }
    function watch() { if (S.ended) return; if (!card.isConnected) { end(); return; } if (locked && !signedOut) lockedNow(); }
    S.watch = setInterval(watch, 500);

    function setMode(m) { S.mode = m; card.setAttribute("data-wk", m); }
    function toast(m) {
      toastEl.textContent = m; toastEl.classList.add("on");
      clearTimeout(S.toastT); S.toastT = setTimeout(function () { toastEl.classList.remove("on"); }, 1600);
    }
    function note(m) { msgEl.textContent = m || ""; msgEl.classList.toggle("on", !!m); }
    function paintPips() {
      var s = "";
      for (var k = 0; k < needed; k++) s += "<i" + (k < S.i ? ' class="on"' : k === S.i && S.mode === "task" ? ' class="cur"' : "") + "></i>";
      card.querySelector(".wk-pips").innerHTML = s;
    }
    function head(icon, text) {
      gic.innerHTML = svg(icon); gnow.textContent = text; glist.innerHTML = ""; gtask.textContent = "";
      goalBar.setAttribute("data-wk-cur", ""); count.textContent = ""; skip.style.display = "none";
    }
    function current() { for (var k = 0; k < S.goals.length; k++) { var g = S.goals[k]; if (!g.done && !g.skipped) return g; } return null; }
    function doneN() { return S.goals.filter(function (g) { return g.done; }).length; }
    function paintGoals() {
      var c = current();
      gnow.textContent = c ? c.text : doneN() ? t("Goals done. Keep working a few seconds more.") : "—";
      glist.innerHTML = S.goals.map(function (g) {
        return '<li class="' + (g.done ? "done" : g.skipped ? "skip" : g === c ? "cur" : "") + '" data-wk-id="' + esc(g.id) + '"><i>' + (g.done ? svg("check") : "") + "</i>" + esc(g.text) + "</li>";
      }).join("");
      goalBar.setAttribute("data-wk-cur", c ? c.id : "");
      if (c !== S.cur) { S.cur = c; S.curAt = Date.now(); skip.style.display = "none"; }
    }

    // ---- the cover: what the session is, then Start (or Continue, from the first task not on file) ----
    function cover() {
      stopTask(); setMode("cover"); paintPips();
      head("sliders", t("A short working session"));
      stage.innerHTML = '<div class="wk-cover"><div class="wk-cc"><span class="wk-logo">' + svg("logo") + "</span><h3>" + h("A short working session") + "</h3><p>"
        + h("Four everyday tasks: a shop, an inbox, an article and settings. Each one becomes a mouse sample. Work at your usual pace. Nothing is highlighted, so look and read as you normally would.")
        + "</p><ol>" + WORK_TASKS.map(function (k, n) { var a = WORK_APPS[k]; return '<li class="' + (n < S.i ? "done" : "") + '">' + svg(n < S.i ? "check" : a.icon) + esc(a.name()) + "</li>"; }).join("") + "</ol>"
        + (S.i ? '<p class="wk-cnote">' + h("Done so far: {n} of {N}.", { n: S.i, N: needed }) + "</p>" : "")
        + "<p>" + (TU ? h("Then your passkey confirms them, and your mouse model is rebuilt with them. Until then it stays as it is and goes on protecting you.")
          : h("Then your passkey confirms them, and your mouse model is built.")) + "</p>"
        + '<button type="button" class="wk-primary" data-wk-go>' + (S.i ? h("Continue") : h("Start")) + '</button><span class="wk-cnote">' + h("About five minutes · mouse only") + "</span></div></div>";
      // The cover comes the moment the pad's last sample is saved, and a click the hand was already making on the pad
      // (the test's robot made one) can land on its button: the first moment's clicks start nothing.
      var shownAt = Date.now();
      stage.querySelector("[data-wk-go]").addEventListener("click", function () { if (Date.now() - shownAt < WORK_COVER_MS) return; note(""); loadTask(); });
    }

    // ---- a task: its app, its goals, and the recorder, all fresh ----
    function loadTask() {
      if (S.ended) return;
      stopTask();
      if (S.i >= needed) { confirmStep(); return; }
      // Chosen by the count on file (the server keeps no task names): after some samples expired, or an answer was lost
      // on the way, an app can come twice and another not at all. Accepted (review of 2026-11-29): each is still a task
      // of real work, and its sample its own movement.
      var key = WORK_TASKS[S.i % WORK_TASKS.length], app = WORK_APPS[key];
      S.seq += 1; S.lang = LANG; S.cur = null;
      stage.innerHTML = ""; scroller.scrollTop = 0; scroller.scrollLeft = 0;
      setMode("task");
      card.setAttribute("data-wk-task", key); card.setAttribute("data-wk-seq", String(S.seq)); card.setAttribute("data-wk-n", String(S.i)); card.removeAttribute("data-wk-win"); card.removeAttribute("data-wk-ends");
      var inst = app.build({ root: stage, layer: card, changed: checkGoals, toast: toast, on: on });
      S.goals = inst.goals; S.extras = inst.extras || [];
      S.goals.concat(S.extras).forEach(function (g) { g.done = false; g.skipped = false; });
      gic.innerHTML = svg(app.icon); gtask.textContent = t("Task {n} of {N} · {name}", { n: S.i + 1, N: needed, name: app.name() });
      // the session's own layer, as the pad's tracker on the page: the same steps and windows (mouse-features.js)
      S.tracker = window.mouseFeatures.createMouseTracker(card);
      S.active = true;
      paintPips(); paintGoals(); tick();
      S.iv = setInterval(tick, 400);
    }
    // The same task again, drawn anew (its order, prices and goals), and why.
    function restart(why) { note(why); loadTask(); }
    function windowsNow() { var F = window.mouseFeatures; return S.tracker ? F.stepsToWindows(F.eventsToSteps(S.tracker.getEvents())) || [] : []; }
    function more() { S.goals.push(S.extras.shift()); paintGoals(); toast(t("One more goal for this sample")); }
    // A sample once the goals are done (one at least; the others skipped) and the task holds a sample's windows. The goals
    // done before that: one more goal. Every goal skipped: nothing of the task was verified, so it starts again.
    function tick() {
      if (S.ended || !S.active || S.sending) return;
      if (!card.isConnected) { end(); return; }   // closed, or replaced by another window: stop recording
      var w = windowsNow();
      card.setAttribute("data-wk-w", String(w.length));
      count.textContent = t("this sample: goals {g}/{G} · movement {w}/{m} windows", { g: doneN(), G: S.goals.length, w: Math.min(w.length, per), m: per });
      if (S.cur && Date.now() - S.curAt > WORK_SKIP_MS) skip.style.display = "inline-block";
      if (current()) return;
      if (!doneN()) { if (S.extras.length) more(); else restart(t("Every goal was skipped. The task starts again with new goals.")); return; }
      if (w.length >= per) { send(w); return; }
      if (S.extras.length) more();
    }
    function checkGoals() {
      if (!S.active || S.sending) return;
      var any = false;
      S.goals.forEach(function (g) { if (!g.done && !g.skipped && g.check()) { g.done = true; any = true; } });
      if (any) { paintGoals(); note(""); goalBar.classList.remove("flash"); void goalBar.offsetWidth; goalBar.classList.add("flash"); }
      tick();
    }
    // `k` windows taken evenly across the whole task, its first and its last among them (not only its first k)
    function spread(w, k) {
      if (w.length <= k) return w.slice(0, k);
      var out = [], step = (w.length - 1) / (k - 1);
      for (var j = 0; j < k; j++) out.push(w[Math.round(j * step)]);
      return out;
    }
    // One sample, source "work". The server refuses one as it refuses a pad sample, in words guard-ar.js has:
    //   "Move between the targets at your natural speed — this movement is too uniform to learn from."
    //   "This movement is already in one of your samples. Keep moving for a new sample."
    async function send(w) {
      S.sending = true; S.active = false;
      if (S.iv) clearInterval(S.iv);
      S.iv = null;
      if (S.tracker) S.tracker.stop();
      card.setAttribute("data-wk-win", String(w.length)); card.setAttribute("data-wk-ends", wkHash(w[0]) + "," + wkHash(w[w.length - 1]));
      loadT.textContent = t("Saving sample {n}…", { n: S.i + 1 }); load.classList.add("on");
      var r = null;
      try { r = await reqJson(EP.mouseEnroll, "POST", { windows: spread(w, per), source: "work" }); } catch (e) { r = null; }
      if (S.ended) return;
      load.classList.remove("on");
      S.sending = false;
      var d = (r && r.d) || {};
      if (!r) { restart(t("Continuum could not be reached. The task starts again.")); return; }
      if (r.status === 423) { lockedNow(); return; }
      if (r.status === 409 && d.error === "mouse_disabled") { giveUp(); mouseTurnedOff(); return; }
      // A top-up: its four wait already (the last one sent from another window), the passkey next; any other refusal of
      // this kind, the top-up is not open any more
      if (TU && r.status === 409) { if (d.error === "topup_full") confirmStep(); else topUpOver(t(WORK_GONE)); return; }
      if (r.status === 409 && d.error === "already_enrolled") { end(); if (opts.onAlreadyEnrolled) opts.onAlreadyEnrolled(); else if (opts.resolveOnTrained) opts.resolveOnTrained(null); return; }
      // the last one was sent from another window: the passkey next, or (phase "training") the build already
      if (r.status === 409 && d.error === "work_full") { if (d.phase === "training") building(); else confirmStep(); return; }
      if (r.status === 409 && d.error === "work_not_open") { toPad(); return; }
      if (!r.ok) { restart(t("{why} — this task starts again with new content.", { why: t(d.error || "This sample was not accepted") })); return; }
      // a top-up's count is its own (topUp), a first enrolment's the work session's (work)
      var got = (TU ? d.topUp : d.work) || {};
      S.i = Math.max(S.i + 1, Math.min(needed, Number(got.added) || 0));
      if (!TU) {
        mouseWork = { added: Math.min(S.i, needed), needed: needed };
        if (obState && !obState.mouse) obState.mousePhase = d.phase === "confirm" || S.i >= needed ? "confirm" : "work";
      }
      paintPips(); toast(t("Sample saved"));
      var last = (TU ? !!got.ready : d.phase === "confirm") || S.i >= needed;
      S.nextT = setTimeout(function () { if (!S.ended) { if (last) confirmStep(); else loadTask(); } }, WORK_NEXT_MS);
    }

    // ---- the end: the passkey confirms the samples, then the model is built ----
    function confirmStep(errText) {
      stopTask(); setMode("confirm");
      S.i = needed;
      if (!TU) {
        mouseWork = { added: needed, needed: needed };
        if (obState && !obState.mouse) obState.mousePhase = "confirm";
      }
      paintPips(); head("check", t("Your samples are ready"));
      stage.innerHTML = '<div class="wk-cover"><div class="wk-cc"><span class="wk-okic">' + svg("check") + "</span><h3>" + h("Your samples are ready") + "</h3><p>" + h(TU ? WORK_CONFIRM_TOPUP : WORK_CONFIRM_ENROL) + "</p>"
        + '<div class="wk-cbtns"><button type="button" class="wk-primary" data-wk-confirm>' + h("Confirm with passkey") + "</button>"
        + (opts.dismissLabel ? '<button type="button" class="wk-ghostb" data-wk-later>' + h("Later") + "</button>" : "") + '</div><div class="e"></div></div></div>';
      var btn = stage.querySelector("[data-wk-confirm]"), e = stage.querySelector(".e"), lt = stage.querySelector("[data-wk-later]");
      if (errText) { e.textContent = errText; e.style.display = "block"; }
      if (lt) lt.addEventListener("click", close);
      btn.addEventListener("click", async function () {
        btn.disabled = true; S.confirming = true;
        var r = await confirmTopUp("mouse", e);
        S.confirming = false;
        if (S.ended || !btn.isConnected) return;
        btn.disabled = false;
        if (!r) return;   // the passkey was not given: e says why, and the samples go on waiting
        var d = r.d || {};
        if (r.status === 423) { lockedNow(); return; }
        if (r.ok && d.training) { building(); return; }
        // A top-up: they waited longer than an hour and were removed (topup_incomplete), and its tasks start again if it
        // is still open; or it is not open any more (another refusal of this kind)
        if (TU && r.status === 409) { topUpOver(d.error === "topup_incomplete" ? t(WORK_GONE) : ""); return; }
        // they waited longer than an hour and were removed: the tasks again, from the first one not on file
        if (r.status === 409 && d.error === "topup_incomplete" && d.phase === "work") {
          S.i = Math.max(0, Math.min(needed, Number(d.work && d.work.added) || 0)); mouseWork = { added: S.i, needed: needed };
          if (obState) obState.mousePhase = "work";
          cover(); note(t(WORK_GONE));
          return;
        }
        if (r.status === 409 && d.phase === "pad") { toPad(); return; }
        e.textContent = t(d.note || d.error || "Verification failed"); e.style.display = "block";
      });
    }
    function building() {
      stopTask();
      S.building = true; S.i = needed; setMode("building"); paintPips();
      // a top-up's model is rebuilt while the present one stays in use: the panel's row goes on showing its verdicts
      var BUILDING = TU ? "Updating your mouse model…" : "Building your mouse model…";
      if (!TU) {
        if (obState && !obState.mouse) obState.mousePhase = "training";
        setMouseRow("col", "building your model…", { busy: true, prog: 1 });
      }
      head("check", t(BUILDING));
      stage.innerHTML = '<div class="wk-cover"><div class="wk-cc"><span class="wizspin"></span><h3>' + h(BUILDING) + "</h3><p>"
        + h("Training on your samples, usually under a minute. You can leave this open.") + '</p><div class="e"></div></div></div>';
      var e = stage.querySelector(".e"), title = stage.querySelector("h3"), since = Date.now();
      (async function poll() {
        if (S.ended) return;
        var d = {};
        try { var s = await reqJson(EP.mouseStatus); d = (s && s.d) || {}; } catch (x) {}
        if (S.ended) return;
        if (d.enrolled && !d.training) { built(d); return; }
        // a top-up's rebuild failed (its samples are in the profile, and the present model stays), or the profile was
        // reset meanwhile: the window of the profile as the server has it, and why
        if (TU && !d.training && (d.trainingError || d.enrolled === false)) {
          end(); mouseFromStatus("", d.trainingError ? t("Building your model failed ({why})", { why: d.trainingError }) : "");
          return;
        }
        // the build failed: the passkey given again queues it again (ca-service confirmTopUp)
        if (!d.training && d.trainingError) { S.building = false; confirmStep(t("Building your model failed ({why})", { why: d.trainingError })); return; }
        // the samples are not all in after all (a reset elsewhere, say): back to where the server says the enrolment is
        if (!d.training && !d.enrolled && (d.phase === "pad" || d.phase === "work" || d.phase === "confirm")) {
          S.building = false;
          if (d.phase === "pad") toPad();
          else if (d.phase === "confirm") confirmStep();
          else { S.i = Math.max(0, Math.min(needed, Number(d.workAdded) || 0)); mouseWork = { added: S.i, needed: needed }; if (obState) obState.mousePhase = "work"; cover(); }
          return;
        }
        var waited = Date.now() - since;
        if (waited >= MOUSE_TRAIN_GIVE_UP_MS) {
          // never a spinner for ever: the job stays queued on the server, and the panel follows it
          e.textContent = TU ? t("Your model is still being rebuilt. You can close this: nothing is lost, and your present model stays in use until the new one is ready.")
            : t("Your model is still being built. You can close this: nothing is lost, and mouse protection starts once it is ready.");
          e.style.display = "block";
          var go = el("button", "wk-primary", t("Continue")); go.type = "button"; e.parentNode.appendChild(go);
          // the onboarding goes on with the model still "training" (never taken for built: runOnboarding)
          go.addEventListener("click", function () { end(); if (opts.onClose === doLogout) { if (opts.resolveOnTrained) opts.resolveOnTrained("training"); } else opts.onClose(); });
          return;
        }
        if (waited >= MOUSE_TRAIN_SLOW_MS) title.textContent = t(BUILDING) + " " + t("(taking longer than usual)");
        S.pollT = setTimeout(poll, MOUSE_TRAIN_POLL_MS);
      })();
    }
    function built(d) {
      S.building = false;
      end();
      if (obState) { obState.mouse = true; obState.mousePhase = "enrolled"; }
      markBoundary(); restartStream();   // the movement the model was built from is not judged by it
      if (!TU) { if (mouseOn) setMouseRow("ok", "watching"); else if (cfg.mouse !== "off") setMouseRow("mut", "off"); }
      if (opts.onEnrolled) opts.onEnrolled();
      var cbs = mouseEnrolledCbs; mouseEnrolledCbs = [];
      cbs.forEach(function (cb) { try { cb(); } catch (x) {} });
      if (opts.resolveOnTrained) opts.resolveOnTrained(d);
    }
    // The language changed while the session is on screen (the organisation's console): the task begins again in it.
    function relang() {
      if (S.ended || S.lang === LANG) return;
      S.lang = LANG;
      if (S.mode === "task" && !S.sending) { loadTask(); toast(t("Task restarted in English")); }
      else if (S.mode === "cover") cover();
      else if (S.mode === "confirm" && !S.confirming) confirmStep();
    }

    skip.addEventListener("click", function () {
      var g = current();
      if (!g || !S.active) return;
      g.skipped = true;
      if (S.extras.length) S.goals.push(S.extras.shift());   // replaced by another goal
      paintGoals(); tick();
    });
    if (later) later.addEventListener("click", close);
    if (reset) reset.addEventListener("click", function (ev) {
      ev.preventDefault();
      resetProfile("mouse", errEl, function () { end(); mouseWasReset(); mouseSamples(); });
    });
    if (at.building) building(); else if (at.confirm || S.i >= needed) confirmStep(); else cover();
    if (at.note) note(at.note);
  }

  // Step 1 — passkey registration
  function wizPasskey() {
    return new Promise(function (resolve) {
      openWiz(wizStepBar(0, 3, 0) + '<div class="hero"><div class="orb"><span class="scan"></span>' + svg("finger") + '</div></div><div class="t">' + h("Create your passkey") + '</div><div class="d">'
        + h("This device becomes your key. It is used to verify you if your typing or mouse rhythm ever looks off.") + '</div><button class="b" id="cw">' + h("Set up passkey") + '</button><div class="e"></div>', null, "center");
      var b = wizEl.querySelector("#cw"), e = wizEl.querySelector(".e");
      b.addEventListener("click", async function () {
        e.style.display = "none"; b.disabled = true; b.textContent = t("Waiting for device…");
        try { await registerPasskey(); resolve(); }
        catch (err) { e.textContent = err.message; e.style.display = "block"; b.disabled = false; b.textContent = t("Set up passkey"); }
      });
    });
  }

  // Step 2 — keystroke enrollment (N samples). A different fixed passage per sample (ENROL_PASSAGES).
  // `optional`: lazy-mode standalone use — dismissable × (no logout), no step bar.
  function wizKeystroke(optional) {
    return new Promise(function (resolve) {
      var got = 0;               // seeded from samples already on file (below)
      async function render() {
        openWiz((optional ? "" : wizStepBar(1, 3, 1)) + '<div class="t">' + h("Teach your typing rhythm") + '</div><div class="d">' + h("Type the passage below naturally.") + " <b>"
          + h("Sample {n} of {total}", { n: got + 1, total: KS_ENROLL_SAMPLES }) + '</b> · <a href="#" id="cnew">' + h("new text") + '</a></div><div class="passage" id="cpass" lang="en"></div>'
          + '<textarea class="ta" id="cta" lang="en" placeholder="' + esc(t("Type it here…")) + '"></textarea><div class="bar"><i id="cbar"></i></div><div class="diag" id="cdiag">'
          + h("typed {chars} · captured {keys} keystrokes", { chars: 0, keys: 0 }) + '</div><button class="b" id="cs" disabled>' + h("Submit sample") + '</button><div class="e"></div>', optional ? function () { closeWiz(); resolve(false); } : null);
        var ta = wizEl.querySelector("#cta"), bar = wizEl.querySelector("#cbar"), btn = wizEl.querySelector("#cs"), e = wizEl.querySelector(".e"), diag = wizEl.querySelector("#cdiag"), pass = wizEl.querySelector("#cpass"), newBtn = wizEl.querySelector("#cnew");
        var tracker = window.continuumKeystrokes.createTracker(ta);
        var NEED_KEYS = 100, NEED_CHARS = 120;
        function loadPassage() { pass.textContent = nextPassage(); }
        newBtn.addEventListener("click", function (ev) { ev.preventDefault(); loadPassage(); });
        function refresh() {
          var chars = ta.value.trim().length;
          var keys = window.continuumKeystrokes.analyze(tracker.getEvents()).keyCount || 0;
          bar.style.width = Math.min(100, Math.round((keys / NEED_KEYS) * 100)) + "%";
          diag.textContent = t("typed {chars} · captured {keys} keystrokes", { chars: chars, keys: keys });
          // Gate on CAPTURED keystrokes so a sample with no real timing is never
          // submitted (which would be silently rejected server-side).
          btn.disabled = keys < NEED_KEYS || chars < NEED_CHARS;
        }
        ta.addEventListener("input", refresh);
        ta.addEventListener("keyup", refresh);
        btn.addEventListener("click", async function () {
          e.style.display = "none"; btn.disabled = true; btn.textContent = t("Saving…");
          var events = tracker.getEvents(), timings = window.continuumKeystrokes.analyze(events);
          var r = await reqJson(EP.ksEnroll, "POST", { textContent: ta.value.trim(), keystrokeEvents: events, keystrokeTimings: timings, sourcePath: "onboarding" });
          console.debug("[continuum] keystroke enroll", r.status, r.d);
          if (!r.ok) { e.textContent = "(" + r.status + ") " + ((r.d && r.d.error) || t("rejected")); e.style.display = "block"; btn.disabled = false; btn.textContent = t("Submit sample"); return; }
          got += 1;
          if (r.d.training) watchKsBuild();   // the model is built from the queue: no waiting here
          if ((r.d.typingStatus && r.d.typingStatus.trained) || r.d.training || got >= KS_ENROLL_SAMPLES) return resolve();
          render();
        });
        await loadPassage();
      }
      // Continue the count from samples already collected (so a user who did 3
      // resumes at 4/5 rather than restarting at 1/5). If already enough, finish.
      (async function () {
        try {
          var st = await reqJson(EP.ksStatus); got = Math.min(Number((st.d && st.d.sampleCount) || 0), KS_ENROLL_SAMPLES);
          if (st.d && st.d.training) { watchKsBuild(); return resolve(); }   // e.g. after a reload: already being built
          if (st.d && st.d.trainingError) got = Math.min(got, KS_ENROLL_SAMPLES - 1);   // one more sample queues a new build
        } catch (e) {}
        if (got >= KS_ENROLL_SAMPLES) return resolve();
        render();
      })();
    });
  }

  // ---- Mouse enrolment, in SAMPLES (the unit the typing channel also shows as "sample 2 / 5") ----
  // One sample = MOUSE_SAMPLE_WINDOWS windows holding MOUSE_TASKS_PER_SAMPLE finished tasks (mouseTasks); a profile is built
  // once MOUSE_SAMPLES_REQUIRED samples are on file (8 x 55 = 440 windows).
  // Each sample saves itself the moment it is complete, so the user only ever sees a counter.
  // The server enforces the same numbers (ca-service lib/mouse.js) and reports them in /status.
  // It builds the model in its training queue (F2 since T3.4: a logistic head per leave-one-sample-out
  // fold on the frozen embedding, about 6 s; S1's nine networks took 2-3 minutes), so the sample that completes the set comes back with
  // `training: true` and the wizard polls /status until the build is done.
  // One sample recorder at a time, and a closed one stops recording. Until 2026-10-24 a second flow (the "+ train"
  // button pressed again) ran beside the first: both trackers recorded the same movement and both saved it, which put
  // two copies into the owner's profile on 2026-09-19 and raised his threshold. A flow closed with × or covered by
  // another popup also kept its page-wide tracker and its timer, and went on saving samples in the background.
  var endSampleFlow = null;
  function mouseSampleFlow(opts) {
    // opts: { title, intro, introWork (the intro when the work session follows the pad), stepBar, onClose, dismissLabel,
    //         allowReset, onEnrolled, resolveOnTrained(result), onAlreadyEnrolled,
    //         onPadDone(d): the pad's share of a first enrolment is on file and the rest comes from ordinary use,
    //         note: said on the work session's cover (why it is there again) }
    if (endSampleFlow) endSampleFlow();
    // st.half: what follows the pad in a first enrolment (the server says), so `required` is the pad's share: "work" (the
    // work session, 2026-11-29), "use" (ordinary use, 2026-11-27), or "" (a server that takes all eight on the pad)
    var st = { onFile: 0, required: MOUSE_SAMPLES_REQUIRED, perSample: MOUSE_SAMPLE_WINDOWS, enrolled: false, half: "" };
    var tracker = null, tasks = null, iv = null, saving = false, addedNow = 0, building = false, pollT = null, note = "", ended = false;
    function end() {
      ended = true; stop(); clearTimeout(pollT);
      if (tracker) { tracker.stop(); tracker = null; }
      if (tasks) { tasks.stop(); tasks = null; }
      if (endSampleFlow === end) endSampleFlow = null;
    }
    endSampleFlow = end;
    function close() { end(); opts.onClose(); }
    // The profile exists: it takes no more enrolment samples, so the flow ends here.
    function finish(d) { end(); if (opts.resolveOnTrained) opts.resolveOnTrained(d); }
    // The pad's share is on file: the pad closes, and the page goes on to collect from ordinary use (beginMouseUse).
    function padDone(d) {
      end();
      beginMouseUse(d);
      if (opts.onPadDone) opts.onPadDone(d || {}); else if (opts.resolveOnTrained) opts.resolveOnTrained(null);
    }
    // The pad's share is on file and the work session follows (2026-11-29), at its first task not on file, or at the
    // passkey when its samples all wait already, or at the build when they are in (phase "training": the phase decides,
    // not the counts). The same window goes on, now as large as the page.
    function workNext(d) {
      end();
      var w = (d && d.work) || {}, ph = (d && d.phase) || "";
      mouseWorkFlow(opts, { added: Number(w.added) || 0, needed: Number(w.needed) || 4, per: st.perSample, confirm: ph === "confirm", building: ph === "training", note: opts.note || "" });
    }
    function pips() {
      var h = "";
      for (var i = 0; i < st.required; i++) h += '<span class="mpip' + (i < st.onFile ? " on" : "") + '"></span>';
      return h;
    }
    function headline() {
      if (building) return t(st.enrolled ? "Updating your mouse model…" : "Building your mouse model…");
      if (st.onFile >= st.required) return t(st.enrolled ? "Mouse protection is on ✓" : "Building your mouse model…");
      return t("Sample {n} of {total}", { n: st.onFile + 1, total: st.required });
    }
    function subline() {
      if (building) return t("Training on your samples, usually under a minute. You can leave this open.");
      if (note) return note;
      if (st.onFile >= st.required) return st.enrolled ? t("All {n} samples on file.", { n: st.required }) : "";
      return t("{n} more to go · about {m} min", { n: st.required - st.onFile, m: Math.max(1, Math.round((st.required - st.onFile) * 0.5)) });
    }
    // The reset deletes the samples on file and the model: with neither, the link has nothing to do and is not shown.
    function canReset() { return st.onFile > 0 || st.enrolled || building; }
    function render() {
      openWiz((opts.stepBar || "") + '<div class="wizload" id="mwl"><span class="wizspin"></span><span id="mwlt">' + h("Saving sample…") + "</span></div>"
        // one row above the pad and one below it, so the pad has the height of the window (the CSS, ".card.wide")
        + '<div class="mtop"><div class="mtt"><div class="t">' + opts.title + '</div><div class="d">' + (st.half === "work" && opts.introWork ? opts.introWork : opts.intro) + "</div></div>"
        + '<div class="msamp"><div class="mhead" id="mhead">' + esc(headline()) + '</div><div class="mpips">' + pips() + "</div>"
        + '<div class="msub" id="msub">' + esc(subline()) + "</div></div></div>"
        + '<div class="pad" id="cpad"></div><div class="bar"><i id="mbar"></i></div>'
        + '<div class="mbot"><div class="diag" id="mdiag"></div><div class="mact">'
        + (opts.allowReset ? '<div class="foot" id="mresetrow"' + (canReset() ? "" : ' style="display:none"') + '><a href="#" id="mreset" class="danger">' + svg("trash") + h("Reset my mouse profile") + "</a></div>" : "")
        + (opts.dismissLabel ? '<div class="row2"><button class="b sec" id="mdone">' + opts.dismissLabel + "</button></div>" : "")
        + "</div></div>"
        + '<div class="e"></div>', close, "wide");
      var pad = wizEl.querySelector("#cpad"), bar = wizEl.querySelector("#mbar"), diag = wizEl.querySelector("#mdiag"),
        e = wizEl.querySelector(".e"), load = wizEl.querySelector("#mwl"), loadT = wizEl.querySelector("#mwlt");
      var doneBtn = wizEl.querySelector("#mdone");
      if (doneBtn) doneBtn.addEventListener("click", close);
      if (opts.allowReset) {
        wizEl.querySelector("#mreset").addEventListener("click", function (ev) {
          ev.preventDefault();
          resetProfile("mouse", e, function () {
            stop();
            mouseWasReset();
            st.onFile = 0; st.enrolled = false; addedNow = 0; building = false; note = ""; clearTimeout(pollT); render();
          });
        });
      }
      // Track on documentElement, NOT the pad: the live guard scores motion across the whole page,
      // so the sample must be the same kind of movement. The pad is only a visual target.
      if (tracker) tracker.stop();
      tracker = window.mouseFeatures.createMouseTracker(document.documentElement);
      if (tasks) tasks.stop();
      tasks = mouseTasks(pad);
      function tick() {
        if (ended || saving) return;
        if (!pad.isConnected) { end(); return; }   // closed, or replaced by another popup: stop recording
        var w = window.mouseFeatures.stepsToWindows(window.mouseFeatures.eventsToSteps(tracker.getEvents()));
        var n = w ? w.length : 0, k = tasks ? tasks.done() : 0, need = tasks ? tasks.need : 0;
        // Both are needed, enough movement and the tasks done; the bar follows whichever is behind.
        bar.style.width = Math.round(Math.min(1, n / st.perSample, need ? k / need : 1) * 100) + "%";
        diag.textContent = t("this sample: tasks {k} / {j} · movement {n} / {m} windows", { k: Math.min(k, need), j: need, n: Math.min(n, st.perSample), m: st.perSample });
        // Its last windows: the sample ends with the tasks just done, and movement made before them falls away.
        if (n >= st.perSample && k >= need) save(w.slice(-st.perSample));
      }
      async function save(windows) {
        saving = true; e.style.display = "none";
        var last = st.onFile + 1 >= st.required;
        loadT.textContent = last && !st.enrolled && !st.half ? t("Saving sample {n} and building your model…", { n: st.onFile + 1 }) : t("Saving sample {n}…", { n: st.onFile + 1 });
        load.classList.add("on");
        var r = await reqJson(EP.mouseEnroll, "POST", { windows: windows });
        if (ended) return;
        load.classList.remove("on");
        tracker.reset();
        if (tasks) tasks.saved();
        saving = false;
        if (r.status === 409 && r.d && r.d.error === "already_enrolled") {
          // The profile exists (built meanwhile, or from another page) and takes no more enrolment samples.
          end();
          if (opts.onAlreadyEnrolled) opts.onAlreadyEnrolled(); else if (opts.resolveOnTrained) opts.resolveOnTrained(null);
          return;
        }
        // The pad's share was on file already (its last sample sent from another window): the rest is the work session, or
        // ordinary use.
        // Its phase "training": the samples are in and the model is being built, so no pad and no session: the build.
        if (r.status === 409 && r.d && r.d.error === "pad_full") {
          if (r.d.secondHalf === "work" || r.d.phase === "work" || st.half === "work") workNext(r.d);
          else if (r.d.phase === "training") waitForModel();
          else padDone(r.d);
          return;
        }
        // The organisation turned the mouse off meanwhile (its console): the pad closes and the panel says so.
        if (r.status === 409 && r.d && r.d.error === "mouse_disabled") { close(); mouseTurnedOff(); return; }
        if (!r.ok) {
          // e.g. the step-size gate: a mechanical or jittering movement is not stored. Redo it.
          e.textContent = t("{why} — this sample starts again.", { why: (r.d && r.d.error) || t("This sample was not accepted") });
          e.style.display = "block";
          return;
        }
        addedNow += 1; note = "";
        var total = Number((r.d && r.d.totalWindows) || 0);
        st.onFile = Math.min(st.required, Math.floor(total / st.perSample)) || (st.onFile + 1);
        if (r.d && r.d.trained) { if (!st.enrolled && opts.onEnrolled) opts.onEnrolled(); st.enrolled = true; }
        if (r.d && r.d.phase === "work") { workNext(r.d); return; }   // the pad's last sample: the work session next
        if (r.d && r.d.phase === "use") { padDone(r.d); return; }   // the pad's last sample (ordinary use next)
        if (r.d && r.d.training) { waitForModel(); return; }
        if (st.enrolled) { finish(r.d); return; }
        refresh();
      }
      function refresh() {
        wizEl.querySelector("#mhead").textContent = headline();
        wizEl.querySelector("#msub").textContent = subline();
        var p = wizEl.querySelectorAll(".mpip");
        for (var i = 0; i < p.length; i++) p[i].className = "mpip" + (i < st.onFile ? " on" : "");
        var rr = wizEl.querySelector("#mresetrow");
        if (rr) rr.style.display = canReset() ? "" : "none";
      }
      // The server is building (or rebuilding) the model: stop collecting and poll /status until
      // the job is finished, then either finish enrolment or explain what went wrong.
      function waitForModel() {
        building = true; stop(); clearTimeout(pollT); refresh();
        loadT.textContent = headline(); load.classList.add("on");
        var since = Date.now();
        (async function poll() {
          // Wizard closed or re-rendered. isConnected, not document.body.contains(): the wizard lives in the
          // shadow root, which contains() never looks into, so this wait used to stop at its first poll.
          if (ended || !load.isConnected) return;
          var d = {};
          try { var s = await reqJson(EP.mouseStatus); d = (s && s.d) || {}; } catch (e4) {}
          var waited = Date.now() - since;
          if (d.training && waited >= MOUSE_TRAIN_GIVE_UP_MS) {
            // Never a spinner forever: the job stays queued on the server and finishes on its own.
            building = false; load.classList.remove("on"); refresh();
            e.textContent = t("Your model is still being built. You can close this: nothing is lost, and mouse protection starts once it is ready.");
            e.style.display = "block";
            return;
          }
          if (d.training) {
            if (waited >= MOUSE_TRAIN_SLOW_MS) loadT.textContent = headline() + " " + t("(taking longer than usual)");
            pollT = setTimeout(poll, MOUSE_TRAIN_POLL_MS); return;
          }
          building = false; load.classList.remove("on");
          if (d.enrolled) {
            if (!st.enrolled && opts.onEnrolled) opts.onEnrolled();
            st.enrolled = true;
            finish(d);
            return;
          }
          e.textContent = (d.trainingError ? t("Building your model failed ({why})", { why: d.trainingError }) : t("Your model could not be built"))
            + " — " + t("save one more sample to try again.");
          e.style.display = "block";
          refresh();
          iv = setInterval(tick, 400);
        })();
      }
      stop();
      if (building) waitForModel(); else iv = setInterval(tick, 400);
    }
    function stop() { if (iv) clearInterval(iv); iv = null; }
    // Start from what is already on file, so a user who saved two samples resumes at 3 of 8, and a
    // user who left while the model was being built rejoins the wait.
    (async function () {
      try {
        var s = await reqJson(EP.mouseStatus); var d = (s && s.d) || {};
        if (d.samplesRequired) st.required = d.samplesRequired;
        if (d.sampleWindows) st.perSample = d.sampleWindows;
        st.half = d.secondHalf === "work" || d.phase === "work" ? "work" : Number(d.useNeeded) > 0 ? "use" : "";
        if (st.half) mouseHalf = st.half;
        if (st.half && d.padSamples != null) st.required = Number(d.padSamples);
        st.onFile = Math.min(st.required, Number(d.samplesOnFile != null ? d.samplesOnFile : Math.floor((d.totalWindows || 0) / st.perSample)));
        st.enrolled = !!d.enrolled;
        building = !!d.training;
        // The pad's share is on file already and the work session follows: it opens where it was left (a reload, the
        // extension's enrolment page, the panel's "+"), at the passkey when its samples all wait, or at the build when
        // they are in (phase "training", a build that failed too: the passkey given again queues it again).
        if (st.half === "work" && !st.enrolled && (building || d.phase === "work" || d.phase === "confirm" || d.phase === "training")) {
          if (ended) return;
          workNext({ phase: building || d.phase === "training" ? "training" : d.phase, work: { added: d.workAdded, needed: d.workNeeded } });
          return;
        }
        // The pad's share is on file already: nothing to do on the pad.
        if (st.half === "use" && !st.enrolled && (d.phase === "use" || d.phase === "confirm")) {
          if (ended) return;
          padDone({ phase: d.phase, use: { added: d.useAdded, needed: d.useNeeded, pendingWindows: d.usePendingWindows, sampleWindows: d.sampleWindows } });
          return;
        }
      } catch (e) {}
      if (ended) return;   // a newer flow took over while the status was being read
      if (st.enrolled && !building && opts.resolveOnTrained && !opts.allowReset) { finish(null); return; }
      render();
    })();
  }

  // Step 3 — mouse enrollment: samples until the profile is built.
  // `optional`: lazy-mode standalone use — dismissable × (no logout), no step bar.
  function wizMouse(optional) {
    return new Promise(function (resolve) {
      mouseSampleFlow({
        title: h("Teach your mouse motion"),
        intro: h("Do each small task at your natural speed, as you would when using the site: click, select text, drag. Each <b>sample</b> saves itself after a few tasks. After the last one Continuum learns the rest from your normal use of the site, then asks for your passkey once and builds your mouse model. Until then the mouse channel does not judge you."),
        introWork: h("Do each small task at your natural speed, as you would when using the site: click, select text, drag. Each <b>sample</b> saves itself after a few tasks. After the last one comes a short work session of four everyday tasks, then your passkey confirms the samples and your mouse model is built. Until then the mouse channel does not judge you."),
        stepBar: optional ? "" : wizStepBar(2, 3, 2),
        onClose: optional ? function () { closeWiz(); resolve(false); } : doLogout,
        dismissLabel: optional ? h("Continue later") : null,
        allowReset: false,
        // "training": the work session's model still being built when its window was left; "off": the organisation turned
        // the mouse off meanwhile. Neither is a model.
        resolveOnTrained: function (d) { resolve(d === "training" || d === "off" ? d : undefined); },
        onAlreadyEnrolled: function () { resolve(); },
        // "learning": the pad's share is on file and the rest comes from ordinary use. Asked for from the switch (lazy),
        // the user is told so here; in the onboarding the last screen says it (runOnboarding).
        onPadDone: function (d) {
          if (!optional) { resolve("learning"); return; }
          padDoneWindow(Number(d && d.use && d.use.needed) || 4, function () { resolve("learning"); }, Number(d && d.useMinutes) || 0);
        },
      });
    });
  }

  // Demo mode has no single onboarding endpoint — derive it from the app's own
  // status routes (same identity the SDK monitors on, via req.caUid).
  async function fetchOnboardingDemo() {
    var ob = { passkey: false, keystroke: false, mouse: false };
    try {
      var me = await req("/api/auth/me").then(function (r) { return r.ok ? r.json() : {}; }); ob.passkey = !!me.passkeysRegistered && !me.passkeySetupRequired; ob.locked = ob.passkey && !!me.continuousAuthLocked;
      whoId = me && me.userId != null ? String(me.userId) : null;   // whose mouse steps this page may take over (takeCarry)
    } catch (e) {}
    try { var ts = await reqJson(EP.ksStatus); ob.keystroke = !!(ts.d && ts.d.trained); ob.keystrokeTraining = !!(ts.d && ts.d.training); } catch (e) {}
    try {
      var ms = await reqJson(EP.mouseStatus); ob.mouse = !!(ms.d && ms.d.enrolled);
      if (ms.d && ms.d.phase) { ob.mousePhase = ms.d.phase; ob.mouseUse = { added: ms.d.useAdded, needed: ms.d.useNeeded }; }
      // what follows the pad (2026-11-29): the work session ("work"), whose samples are counted apart, or ordinary use
      if (ms.d && ms.d.secondHalf) mouseHalf = String(ms.d.secondHalf);
      if (ms.d && ms.d.workNeeded != null) mouseWork = { added: Number(ms.d.workAdded) || 0, needed: Number(ms.d.workNeeded) || 4 };
    } catch (e) {}
    return ob;
  }

  // While it is on screen a page's call to open the mouse enrolment's window waits (obRunning, openMousePending).
  async function runOnboarding(ob) {
    obRunning = true;
    try { await onboardingSteps(ob); } finally { obRunning = false; }
  }
  async function onboardingSteps(ob) {
    dropCarry();   // a page that enrols starts its mouse buffer from nothing (the pad's movement is the samples')
    if (!ob.passkey) { await wizPasskey(); ob.passkey = true; }
    // Lazy strategy: only the passkey (step-up anchor) is enrolled up-front; each
    // modality enrolls the moment its toggle is enabled. A keystroke-only
    // deployment therefore never asks the user for mouse samples.
    if (ONBOARD_MODE !== "lazy") {
      if (cfg.keystroke !== "off" && ob.keystrokeTraining && !ob.keystroke) watchKsBuild();
      else if (cfg.keystroke !== "off" && !ob.keystroke) { await wizKeystroke(); ob.keystroke = true; }
      // The pad only while its samples are missing; the rest of a mouse enrolment is collected from ordinary use.
      // a model only when there is one: "learning" (ordinary use next), "training" (still being built) and "off" are not
      if (mousePadNeeded(ob)) {
        var mres = await wizMouse();
        if (mres === "training") ob.mousePhase = "training";
        else if (mres !== "learning" && mres !== "off") ob.mouse = true;
      }
    }
    // brief "all set" then close
    var endText = mouseLearning()
      ? h("Continuum is now protecting this session. Your mouse model is still learning from your normal use of the site: carry on as usual, and confirm with your passkey when it asks, once.")
      // the work session's model still being built when the window was left (its build took unusually long)
      : mouseUse && mouseUse.kind === "enrol" && mouseUse.building ? h("Continuum is now protecting this session. Your mouse model is being built: mouse protection starts by itself once it is ready.")
      : ksBuilding ? h("Your typing model is being built (about a minute). Carry on: typing protection starts by itself once it is ready.")
      : h("Continuum is now protecting this session. It will quietly confirm it's you as you use the app.");
    openWiz('<div class="hero"><div class="orb ok">' + svg("check") + '</div></div><div class="t">' + h("You're verified") + '</div><div class="d">' + endText + '</div><button class="b" id="cd">' + h("Continue") + "</button>", closeWiz, "center");
    await new Promise(function (res) { wizEl.querySelector("#cd").addEventListener("click", res); });
    closeWiz();
  }

  // ---- reinforcement: let an enrolled user add more samples on demand ----
  function reinforceKeystroke() {
    if (!window.continuumKeystrokes) return;
    var added = 0, total = null;
    // A top-up (2026-11-25): topUp is the grant while one is in progress, topUpNeed how many samples it takes (the
    // server says), topUpAdded how many of it are waiting on the server.
    var topUp = null, topUpNeed = 3, topUpAdded = 0;
    // A trained model takes more samples in two ways, both behind the passkey: the adaptive popup (its retrain asks for
    // it) and a top-up from here ("Add samples": the passkey first, then the passages). Without the passkey the server
    // refuses enrolment samples once the model exists. Also here: reset and start over.
    function renderTrained(noteText) {
      openWiz('<div class="t">' + h("Your typing rhythm is trained") + '</div><div class="d">' + h("Samples on file: {n}.", { n: total }) + " "
        + h("You can add {n} samples to widen it. Your passkey is asked before the first sample and again after the last one, then your model is rebuilt.", { n: topUpNeed })
        + (ADAPT_ENABLED ? " " + h("It also learns from the popup that offers clean stretches of your typing; that retrain asks for your passkey too.") : "")
        + '</div><div class="row2"><button class="b" id="cadd">' + h("Add samples") + '</button><button class="b sec" id="cdone" style="flex:0 0 96px">' + h("Close")
        + '</button></div><div class="foot"><a href="#" id="creset" class="danger">' + svg("trash") + h("Reset my typing profile") + '</a></div><div class="e"></div>', closeWiz);
      var e = wizEl.querySelector(".e");
      if (noteText) { e.textContent = noteText; e.style.display = "block"; }
      wizEl.querySelector("#cdone").addEventListener("click", closeWiz);
      wizEl.querySelector("#cadd").addEventListener("click", async function () {
        var btn = this; btn.disabled = true;
        var grant = await startTopUp("keystroke", e);
        btn.disabled = false;
        if (grant && btn.isConnected) { topUp = grant; if (topUpAdded >= topUpNeed) renderConfirm(); else render(); }
      });
      wizEl.querySelector("#creset").addEventListener("click", function (ev) {
        ev.preventDefault();
        resetProfile("keystroke", e, function () { setKb("mut", "not enrolled — add samples"); total = 0; added = 0; render(); });
      });
    }
    function renderBuilding() {
      openWiz('<div class="t">' + h("Your typing model is being built") + '</div><div class="d">' + h("This takes about a minute. You can close this and carry on: typing protection starts by itself once the model is ready.") + '</div><button class="b" id="cdone">' + h("Close") + "</button>", closeWiz);
      wizEl.querySelector("#cdone").addEventListener("click", closeWiz);
    }
    // A top-up has its samples: they wait on the server until the passkey is given again (confirmTopUp).
    function renderConfirm() {
      openWiz('<div class="t">' + h("Your samples are ready") + '</div><div class="d">' + h(TOPUP_CONFIRM) + '</div><div class="row2"><button class="b" id="cconf">'
        + h("Confirm with passkey") + '</button><button class="b sec" id="cdone" style="flex:0 0 96px">' + h("Close") + '</button></div><div class="e"></div>', closeWiz);
      var e = wizEl.querySelector(".e"), btn = wizEl.querySelector("#cconf");
      wizEl.querySelector("#cdone").addEventListener("click", closeWiz);
      btn.addEventListener("click", async function () {
        btn.disabled = true;
        var r = await confirmTopUp("keystroke", e);
        if (!btn.isConnected) return;
        btn.disabled = false;
        if (!r) return;   // the passkey was not given
        if (r.status === 423) { topUp = null; closeWiz(); return; }   // locked meanwhile: the passkey prompt is up (reqJson)
        if (r.ok && r.d && r.d.training) { topUp = null; topUpAdded = 0; renderRebuilding(); return; }
        // they waited longer than a sitting and were removed
        if (r.status === 409 && r.d && r.d.error === "topup_incomplete") {
          topUp = null; topUpAdded = Math.min(topUpNeed, Number(r.d.topUp && r.d.topUp.added) || 0);
          renderTrained(t(TOPUP_GONE));
          return;
        }
        e.textContent = (r.d && (r.d.note || r.d.error)) || t("Verification failed");
        e.style.display = "block";
      });
    }
    // After the passkey that ends a top-up: the present model goes on judging until the new one has been built.
    function renderRebuilding() {
      openWiz('<div class="t">' + h("Your typing model is being rebuilt") + '</div><div class="d">' + h("This takes about a minute. Your present model stays in use until the new one is ready. You can close this.") + '</div><button class="b" id="cdone">' + h("Close") + "</button>", closeWiz);
      wizEl.querySelector("#cdone").addEventListener("click", closeWiz);
    }
    function render() {
      openWiz('<div class="wizload" id="cwl"><span class="wizspin"></span>' + h("Saving sample…") + '</div><div class="t">' + h("Strengthen your typing rhythm") + '</div><div class="d">'
        + h("Type the passage naturally, then save it as a training sample.") + ' <a href="#" id="cnew">' + h("new text") + '</a></div><div class="samplecount">'
        + (topUp ? h("Extra sample {n} of {total}", { n: Math.min(topUpAdded + 1, topUpNeed), total: topUpNeed }) : h("Samples on file: {n} · added now: {m}", { n: total == null ? "…" : total, m: added }))
        + '</div><div class="passage" id="cpass" lang="en"></div><textarea class="ta" id="cta" lang="en"' + (topUp ? ' data-topup="keystroke"' : "") + ' placeholder="'
        + esc(t("Type it here…")) + '"></textarea><div class="bar"><i id="cbar"></i></div><div class="diag" id="cdiag">' + h("typed {chars} · captured {keys} keystrokes", { chars: 0, keys: 0 })
        + '</div><div class="row2"><button class="b" id="cs" disabled>' + h("Save sample") + '</button><button class="b sec" id="cdone" style="flex:0 0 96px">' + h("Done")
        + '</button></div><div class="foot"' + (total > 0 && !topUp ? "" : ' style="display:none"') + '><a href="#" id="creset" class="danger">' + svg("trash") + h("Reset my typing profile") + '</a></div><div class="e"></div>', closeWiz);
      var ta = wizEl.querySelector("#cta"), bar = wizEl.querySelector("#cbar"), btn = wizEl.querySelector("#cs"), done = wizEl.querySelector("#cdone"), e = wizEl.querySelector(".e"), diag = wizEl.querySelector("#cdiag"), pass = wizEl.querySelector("#cpass"), newBtn = wizEl.querySelector("#cnew"), load = wizEl.querySelector("#cwl");
      var tracker = window.continuumKeystrokes.createTracker(ta);
      var NEED_KEYS = 100, NEED_CHARS = 120;
      function loadPassage() { pass.textContent = nextPassage(); }
      newBtn.addEventListener("click", function (ev) { ev.preventDefault(); loadPassage(); });
      done.addEventListener("click", closeWiz);
      wizEl.querySelector("#creset").addEventListener("click", function (ev2) {
        ev2.preventDefault();
        resetProfile("keystroke", e, function () {
          setKb("mut", "not enrolled — add samples");
          total = 0; added = 0; render();
        });
      });
      function refresh() { var chars = ta.value.trim().length, keys = window.continuumKeystrokes.analyze(tracker.getEvents()).keyCount || 0; bar.style.width = Math.min(100, Math.round((keys / NEED_KEYS) * 100)) + "%"; diag.textContent = t("typed {chars} · captured {keys} keystrokes", { chars: chars, keys: keys }); btn.disabled = keys < NEED_KEYS || chars < NEED_CHARS; }
      ta.addEventListener("input", refresh); ta.addEventListener("keyup", refresh);
      btn.addEventListener("click", async function () {
        e.style.display = "none"; load.classList.add("on");
        var events = tracker.getEvents(), sampleBody = { textContent: ta.value.trim(), keystrokeEvents: events, keystrokeTimings: window.continuumKeystrokes.analyze(events), sourcePath: "reinforce" };
        if (topUp && topUp.token) sampleBody.topUpToken = topUp.token;   // the gateway's grant (the demo app's backend adds its own)
        var r = await reqJson(EP.ksEnroll, "POST", sampleBody);
        load.classList.remove("on");
        if (topUp) {
          // The server took it for a plain enrolment sample: the grant has run out. What was added waits for a while.
          if (r.status === 409 && r.d && r.d.error === "already_enrolled") { topUp = null; renderTrained(t(TOPUP_NOTE)); return; }
          // Locked meanwhile: the passkey prompt is up (reqJson) under this window, which gives way to it.
          if (r.status === 423) { topUp = null; closeWiz(); return; }
          // The top-up had its samples already (its last one sent from another window): nothing more is stored.
          if (r.status === 409 && r.d && r.d.error === "topup_full") { topUpAdded = topUpNeed; renderConfirm(); return; }
          if (!r.ok) { e.textContent = "(" + r.status + ") " + ((r.d && r.d.error) || t("rejected")); e.style.display = "block"; return; }
          topUpAdded = Number(r.d && r.d.topUp && r.d.topUp.added) || (topUpAdded + 1);
          if (topUpAdded >= topUpNeed) { renderConfirm(); return; }   // the last one: the passkey next
          render();
          return;
        }
        if (r.status === 409 && r.d && r.d.error === "already_enrolled") { renderTrained(); return; }
        if (!r.ok) { e.textContent = "(" + r.status + ") " + ((r.d && r.d.error) || t("rejected")); e.style.display = "block"; return; }
        added += 1; if (total != null) total += 1;
        if (r.d && r.d.typingStatus && r.d.typingStatus.trained) { renderTrained(); return; }
        if (r.d && r.d.training) { watchKsBuild(); renderBuilding(); return; }
        render();
      });
      loadPassage();
    }
    // Load the current sample count first so the popup shows how many are on file.
    (async function () {
      var trained = false, building = false;
      try {
        var st = await reqJson(EP.ksStatus); total = Number((st.d && st.d.sampleCount) || 0); trained = !!(st.d && st.d.trained); building = !!(st.d && st.d.training);
        topUpNeed = Number(st.d && st.d.topUpSamples) || topUpNeed; topUpAdded = Math.min(topUpNeed, Number(st.d && st.d.topUpAdded) || 0);
      } catch (e) { total = 0; }
      if (trained) renderTrained(); else if (building) { watchKsBuild(); renderBuilding(); } else render();
    })();
  }
  // A trained mouse profile takes no plain enrolment sample (the server answers 409 already_enrolled since 2026-10-24;
  // until then every extra sample rebuilt the profile, with no passkey). Since 2026-11-25 the panel offers a top-up
  // beside the reset, both behind the passkey, as it does for typing.
  function reinforceMouse() { mouseFromStatus(); }
  // The mouse's window as the server has the profile. A trained one with a top-up open: the top-up's tasks, from the
  // first one not on file (note: said on their cover), or its passkey's step when the four wait; with none open, the
  // trained window (gone: said there, why the top-up is over).
  function mouseFromStatus(note, gone) {
    if (!window.mouseFeatures || cfg.mouse === "off") return;   // off for the site: nothing to open (its "+" is not shown)
    (async function () {
      var d = {};
      try { var s = await reqJson(EP.mouseStatus); d = (s && s.d) || {}; } catch (e) {}
      if (d.secondHalf) mouseHalf = String(d.secondHalf);
      // the work session still to do (2026-11-29): mouseSamples opens it where it was left (mouseSampleFlow)
      if (d.enrolled && !d.training) {
        var tu = d.topUp && typeof d.topUp === "object" ? d.topUp : null;
        if (d.topUpOpen || (tu && tu.open)) {
          mouseTopUpWork({ until: tu && tu.until != null ? tu.until : d.topUpUntil, added: tu && tu.added != null ? tu.added : d.topUpAdded,
            needed: (tu && tu.needed) || d.topUpSamples, ready: tu ? tu.ready : null, sampleWindows: d.sampleWindows }, note);
        } else renderMouseTrained(d, gone);
      } else if (!d.enrolled && !d.training && (d.phase === "use" || d.phase === "confirm")) {
        if (!mouseUse) beginMouseUse({ phase: d.phase, use: { added: d.useAdded, needed: d.useNeeded, pendingWindows: d.usePendingWindows, sampleWindows: d.sampleWindows } });
        renderMouseLearning();
      } else mouseSamples();
    })();
  }
  function renderMouseTrained(d, noteText) {
    if (endSampleFlow) endSampleFlow();
    openWiz('<div class="t">' + h("Your mouse movement is trained") + '</div><div class="d">' + h("Samples on file: {n}.", { n: Number((d && d.samplesOnFile) || MOUSE_SAMPLES_REQUIRED) })
      + " " + h("You can add {n} samples to widen it, one from each of {n} short everyday tasks. Your passkey is asked before the first task and again after the last one, then your model is rebuilt.", { n: Number((d && d.topUpSamples) || 4) }) + "</div>"
      + '<div class="row2"><button class="b" id="madd">' + h("Add samples") + '</button><button class="b sec" id="mdone" style="flex:0 0 96px">' + h("Close") + "</button></div>"
      + '<div class="foot"><a href="#" id="mreset" class="danger">' + svg("trash") + h("Reset my mouse profile") + '</a></div><div class="e"></div>', closeWiz);
    var e = wizEl.querySelector(".e");
    if (noteText) { e.textContent = noteText; e.style.display = "block"; }
    wizEl.querySelector("#mdone").addEventListener("click", closeWiz);
    wizEl.querySelector("#madd").addEventListener("click", async function () {
      var btn = this; btn.disabled = true;
      var grant = await startTopUp("mouse", e);
      btn.disabled = false;
      // the top-up is open on the server for an hour, and its samples are the work session's tasks (a pad sample is no
      // top-up sample since 2026-11-30: the pad's top-up of 25-26 Nov is gone)
      if (grant && btn.isConnected) mouseTopUpWork(grant.topUp || {});
    });
    wizEl.querySelector("#mreset").addEventListener("click", function (ev) {
      ev.preventDefault();
      resetProfile("mouse", e, function () {
        mouseWasReset();
        mouseSamples();
      });
    });
  }
  // "Add samples" on a trained mouse profile (2026-11-30, the owner's rules: samples never come from real use, and come
  // from guided tasks behind the passkey). The work session's four tasks, one sample each, as in a first enrolment's
  // second half: a profile made in one sitting turned its own user down, and what had accepted him was samples from more
  // than one sitting, so a later sitting adds samples the way the first one made them. The passkey that opened the
  // top-up comes before the first task (startTopUp); the samples wait in the open top-up, and the passkey given again
  // adds them and rebuilds the model. Closed midway, what was sent waits for the rest of the top-up's hour, and "+"
  // within it goes on from there (mouseFromStatus); after it they are removed and the top-up is over.
  // tu: the server's topUp { open, until, added, needed, ready, mode: "work" } (the grant's, or the status's)
  // note: said on the cover (why the tasks are there again)
  function mouseTopUpWork(tu, note) {
    tu = tu || {};
    var until = topUpTime(tu.until);
    // the page's own checks pause while the session is open (topUpPause), for as long as the top-up is open
    if (until) topUpUntil.mouse = until; else if (!(topUpUntil.mouse > Date.now())) topUpUntil.mouse = Date.now() + 60 * 60000;
    var needed = Number(tu.needed) || 4, added = Math.min(needed, Number(tu.added) || 0);
    mouseWorkFlow({ topUp: true, onClose: closeWiz, dismissLabel: true, allowReset: false, resolveOnTrained: function (d) { renderMouseTrained(d || {}); } },
      { added: added, needed: needed, per: tu.sampleWindows, confirm: tu.ready != null ? !!tu.ready : added >= needed, note: typeof note === "string" ? note : "" });
  }
  // note: said on the work session's cover, when the session is there again (its samples waited too long)
  function mouseSamples(note) {
    mouseSampleFlow({
      title: h("Mouse samples"),
      intro: h("Do each small task at your natural speed: click, select text, drag. Each <b>sample</b> saves itself after a few tasks. After the last one Continuum learns the rest from your normal use of the site, then asks for your passkey once and builds your mouse model."),
      introWork: h("Do each small task at your natural speed: click, select text, drag. Each <b>sample</b> saves itself after a few tasks. After the last one comes a short work session of four everyday tasks, then your passkey confirms the samples and your mouse model is built."),
      note: typeof note === "string" ? note : "",
      onClose: closeWiz,
      dismissLabel: h("Done"),
      allowReset: true,
      // First model just built from these samples: start protecting the session straight away.
      onEnrolled: function () { if (obState) obState.mouse = true; if (!mouseOn) setMouse(true); },
      resolveOnTrained: function (d) { renderMouseTrained(d || {}); },
      onAlreadyEnrolled: function () { renderMouseTrained({}); },
      onPadDone: function (d) { padDoneWindow(Number(d && d.use && d.use.needed) || 4, closeWiz, Number(d && d.useMinutes) || 0); },
    });
  }

  // ================= GUARD LOOPS =================
  var ksTracker = null, ksOn = false, lastCheckedWindowCount = 0, checkInFlight = false, ksMissedWindow = false, ksPastePending = false;
  var cleanRun = 0, lastContributeKeys = -1e9, activeField = null, contributing = false, learnVisible = false;
  // ---- the typing carried from page to page (2026-11-29, see SS_KS_CARRY at the top) ----
  // ksCarry: the sealed token the next check sends (the last page's at first, then each answer's own); ksCarryLast: when
  // the typing in it ended (when its check was sent); ksCarryPrev: true while it is still the last page's, whose first
  // check here must come within KS_CARRY_IDLE_MS; ksPrevWins, ksPrevTyped: the windows and characters of the earlier
  // pages this page goes on from (0: from nothing); ksMark: the typing mark (markKsBoundary) when this page's typing
  // began; ksCarryIn: what the last page left, until the typing starts. The page cannot read the token, and never needs
  // to: what it shows and counts comes from the token's readable header (ksCarryHead) and from the answers.
  var ksCarry = null, ksCarryLast = 0, ksCarryPrev = false, ksPrevWins = 0, ksPrevTyped = 0, ksMark = ksBoundaryNow(), ksCarryIn = null, ksCarryGoneT = null;
  function ksBoundaryNow() { var m = ""; try { m = localStorage.getItem(LS_KS_BOUNDARY) || ""; } catch (e) {} return m; }
  // A boundary for the typing (a lock, an unlock or any passkey, a sign-out, another user, typing turned off, a typing
  // reset, top-up or retrain): nothing typed before it goes on to the next page, from this page or any page of the site
  // in any tab. This page keeps its own typing, as before; it gives no carry until its typing starts again (ksBufferAnew).
  function markKsBoundary() {
    dropKsCarry();
    try { localStorage.setItem(LS_KS_BOUNDARY, Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10)); } catch (e) {}
  }
  // May this page's typing go on to the next page (and ask for a carry)? Not after a typing boundary since it began.
  function ksCarryAllowed() { return ksMark === ksBoundaryNow(); }
  // This page's typing starts again from nothing, under the mark in force now.
  function ksBufferAnew() { if (ksTracker) ksTracker.reset(); ksMark = ksBoundaryNow(); }
  // The carried typing is let go: the page goes on from its own typing alone, its windows counted alone again.
  function letKsCarryGo() {
    var was = ksCarry || ksPrevWins;
    ksCarry = null; ksCarryPrev = false; ksPrevWins = 0; ksPrevTyped = 0;
    if (was) lastCheckedWindowCount = ksWindowCount(currentKeys());
  }
  // Nothing of this page's typing goes to the next page, and nothing the last page left is taken.
  function dropKsCarry() { ksCarryIn = null; letKsCarryGo(); try { sessionStorage.removeItem(SS_KS_CARRY); } catch (e) {} }
  // The readable part of a token (ca-service authenticates it with the rest): the windows a next page goes on from (w)
  // and the characters typed so far (n). Null for anything else.
  function ksCarryHead(tok) {
    try {
      var p = String(tok).split(".");
      if (p.length !== 3 || p[0] !== "kc1" || tok.length > KS_CARRY_MAX_CHARS) return null;
      var h = JSON.parse(atob(p[1].replace(/-/g, "+").replace(/_/g, "/")));
      return h && h.v === 1 && h.w >= 0 && isFinite(h.w) && h.n >= 0 && isFinite(h.n) ? h : null;
    } catch (e) { return null; }
  }
  // What the last page left, as read when the script starts: well formed and recent.
  function ksCarryFrom(o) {
    if (!o || o.v !== 1 || !recent(o.at, CARRY_NAV_MS) || typeof o.uid !== "string" || typeof o.epoch !== "string" || !isFinite(o.last)) return null;
    return typeof o.token === "string" && ksCarryHead(o.token) ? o : null;
  }
  // Taken when this page's typing starts: for the same user, with no typing boundary since it began, while its last key
  // is at most KS_CARRY_IDLE_MS old. The panel then shows the typing where the last page left it. Returns whether it took it.
  function takeKsCarry() {
    var c = ksCarryIn; ksCarryIn = null;
    if (!c || !ksTracker || c.uid !== signedInId() || c.epoch !== ksBoundaryNow() || !recent(c.last, KS_CARRY_IDLE_MS)) return false;
    var hd = ksCarryHead(c.token);
    if (!hd || !(hd.w > 0)) return false;
    ksCarry = c.token; ksCarryLast = Number(c.last); ksCarryPrev = true; ksPrevWins = Number(hd.w); ksPrevTyped = Number(hd.n);
    lastCheckedWindowCount = ksPrevWins;   // the first check here waits for a window of this page's own typing
    if (ksPrevWins < RECENT_WINDOW_COUNT) {   // the warm-up goes on
      setKb("col", "warming {n}/{m} windows", { vars: { n: ksPrevWins, m: RECENT_WINDOW_COUNT + 1 }, pct: lastKsPct, prog: ksPrevWins / (RECENT_WINDOW_COUNT + 1) });
    } else {   // a full packet: the last page's verdict stands until this page's first check
      var r = SNAP && SNAP.ks, pct = r && r.pct != null && isFinite(r.pct) ? Number(r.pct) : null;
      if (pct != null) lastKsPct = pct;
      if (r && r.cls === "ok") setKb("ok", "verified", { pct: pct, prog: pct != null ? pct / 100 : 1 });
      else if (r && r.cls === "bad") setKb("bad", "suspicious", { pct: pct, prog: pct != null ? pct / 100 : 1 });
      else setKb("mut", "analyzing…", { pct: lastKsPct });
    }
    return true;
  }
  // What this page's typing leaves for the next page of the tab, or null: the token of its last answer (or the last
  // page's, not replaced yet), for whom, under which mark, and when its typing ended. Nothing while locked or signed out,
  // with typing off, after a typing boundary, or when the typing in it is too old for the next page to take.
  function ksCarryOut() {
    if (!started) return ksCarryIn;   // left before its guard started: what it was given, as it was
    var who = signedInId();
    if (!ksCarry || !ksOn || !ksTracker || locked || signedOut || cfg.keystroke === "off" || who == null || !ksCarryAllowed() || !recent(ksCarryLast, KS_CARRY_IDLE_MS)) return null;
    return { v: 1, uid: who, epoch: ksMark, at: Date.now(), last: ksCarryLast, token: ksCarry };
  }
  // The ciphertext stays in the tab's storage only for the moment of a navigation: a page that was only hidden takes it
  // out again a little after CARRY_NAV_MS, or when it is shown again; the next page takes it out as it reads it.
  function ksCarryGoesSoon() {
    clearTimeout(ksCarryGoneT);
    ksCarryGoneT = setTimeout(function () { try { sessionStorage.removeItem(SS_KS_CARRY); } catch (e) {} }, CARRY_NAV_MS + 1000);
  }
  // This page's windows as its checks count them: after the earlier pages' windows when it goes on from them (its own
  // windows begin at their stride: one every ten digraph steps), else its own alone.
  function ksWindowsNow(keys) {
    var k = keys == null ? currentKeys() : keys;
    return ksPrevWins ? ksPrevWins + Math.floor(Math.max(k - 1, 0) / WINDOW_STRIDE) : ksWindowCount(k);
  }
  // Password fields ARE watched unless excluded: their timing is captured with keyCode 0 (the
  // tracker), and only their length counts toward the typed length.
  // A field's type for "fields never watched": an input's type, "textarea", or "contenteditable".
  function fieldTypeOf(n) { return n && n.tagName && (n.tagName === "INPUT" || n.tagName === "TEXTAREA") ? (n.type || "text").toLowerCase() : "contenteditable"; }
  function fieldExcluded(n) { return EXCLUDE_TYPES.indexOf(fieldTypeOf(n)) >= 0; }
  // The typed text, read ONLY to measure its length on this page: it is never sent (the server gets the
  // length). Rich-text editors count by their visible text (the outermost editable element).
  function currentTypedText() {
    var t = "", ns = document.querySelectorAll("input, textarea");
    for (var i = 0; i < ns.length; i++) {
      var n = ns[i]; if (fieldExcluded(n) || typeof n.value !== "string") continue;
      t += (n.type === "password" ? new Array(n.value.length + 1).join("x") : n.value) + " ";
    }
    if (EXCLUDE_TYPES.indexOf("contenteditable") < 0) {
      var eds = document.querySelectorAll("[contenteditable]");
      for (var j = 0; j < eds.length; j++) {
        var e = eds[j]; if (!e.isContentEditable || (e.parentElement && e.parentElement.isContentEditable)) continue;
        t += (e.innerText || "") + " ";
      }
    }
    return t.trim();
  }
  function ksKeyCount(ev) { return window.continuumKeystrokes.analyze(ev).keyCount || 0; }
  function currentKeys() { return ksTracker ? ksKeyCount(ksTracker.getEvents()) : 0; }
  function ksWindowCount(k) { var s = Math.max(k - 1, 0); return s >= WINDOW_SIZE ? Math.floor((s - WINDOW_SIZE) / WINDOW_STRIDE) + 1 : 0; }
  // What counts toward the minimum before a check: the text still in the fields or the printable keys typed, whichever
  // is more (2026-11-08). A chat box emptied at every send never held 70 characters, so its typing was never checked.
  // The same printable keys as the server's printableKeyCount (space, digits, letters, keypad, punctuation).
  function printableKeys(ev) {
    var n = 0;
    for (var i = 0; i < ev.length; i++) {
      var k = ev[i].keyCode;
      if (ev[i].eventType === "keydown" && (k === 32 || (k >= 48 && k <= 90) || (k >= 96 && k <= 111) || (k >= 186 && k <= 222))) n++;
    }
    return n;
  }
  function typedLength(text) { return Math.max(text.length, ksTracker ? printableKeys(ksTracker.getEvents()) : 0); }

  // Trigger policy mirrors the opinion.html reference: on any text input, fire a
  // check the moment a NEW sliding window forms (no debounce), gated on a minimum
  // amount of text. If a check is already in flight, remember the window and catch
  // up the instant it returns — so a window is never skipped, never double-fired.
  function onKsInput(e) {
    // Remember which field is being typed in — the adaptive prompt floats above it.
    if (e && e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") && e.target.type !== "password" && e.target.type !== "hidden") activeField = e.target;
    else if (e && e.target && e.target.isContentEditable) { var ed = e.target; while (ed.parentElement && ed.parentElement.isContentEditable) ed = ed.parentElement; activeField = ed; }
    if (locked || signedOut || !ksOn || !ksTracker) return;
    if (topUpPause("keystroke")) return;
    // The minimum counts the characters typed on the earlier pages of a carry too (ksPrevTyped).
    var typed = typedLength(currentTypedText()) + ksPrevTyped;
    if (typed < KS_MIN_CHARS) { setKb("col", "type {n}/{m} characters to start", { vars: { n: typed, m: KS_MIN_CHARS }, prog: typed / KS_MIN_CHARS }); return; }
    // Live feedback while the user keeps writing between verdicts (feels engaged
    // instead of frozen on the last "verified ✓").
    if (!checkInFlight) setKb("mut", "analyzing…", { pct: lastKsPct, keep: true });
    if (ksWindowsNow() <= lastCheckedWindowCount) return; // no new window yet
    if (checkInFlight) { ksMissedWindow = true; return; }
    runKsCheck();
  }
  // A paste is judged at once: the server counts the pastes in each field against the organisation's allowance.
  // Before 2026-10-25 a check waited for a new typing window, so a paste that no typing followed was never judged.
  function onKsPaste() {
    setTimeout(function () {   // after the tracker has recorded the paste
      if (locked || !ksOn || !ksTracker) return;
      if (topUpPause("keystroke")) return;
      if (checkInFlight) { ksPastePending = true; return; }
      runKsCheck(true);
    }, 0);
  }
  // The words for a check answered without a verdict (runKsCheck, mouseTick): the model could not score it (ca-service
  // 503 model_unavailable, worded as the extension's popup words it), or any other error, with its status.
  function noVerdictText(r) { return r.status === 503 && r.d && r.d.error === "model_unavailable" ? "not checked (model unavailable)" : "not checked (error {code})"; }
  // force: a paste's check, sent without a new window and before the text reaches the minimum length.
  async function runKsCheck(force) {
    if (locked || signedOut || !ksOn || !ksTracker) return;
    // The last page's typing goes on only if this page's first check comes while it is recent (as the mouse's steps), and
    // none goes on from typing that began before a typing boundary (here or in another tab).
    if ((ksCarry || ksPrevWins) && (!ksCarryAllowed() || (ksCarryPrev && !recent(ksCarryLast, KS_CARRY_IDLE_MS)))) letKsCarryGo();
    var events = ksTracker.getEvents(), typed = typedLength(currentTypedText());
    if (!force && typed + ksPrevTyped < KS_MIN_CHARS) return;
    checkInFlight = true; ksMissedWindow = false; pulse(); setKb("mut", "checking…", { pct: lastKsPct, keep: true, busy: true });
    try {
      var timings = window.continuumKeystrokes.analyze(events);
      // The text's LENGTH only: what the user typed never leaves the page.
      var body = { textLength: typed, keystrokeEvents: events.slice(-1400), keystrokeTimings: timings, sourcePath: location.pathname };
      // The page takes part in the typing carried from page to page: the token of its last answer goes with the check
      // (sealed by ca-service; this page cannot read it). None once this page's own typing no longer fits in one check:
      // by then the earlier pages' windows are long out of the packet, and the answer's carry is this page's own.
      var sentAt = Date.now(), carryOk = ksCarryAllowed();
      if (carryOk) body.typingCarry = { token: events.length <= 1400 ? ksCarry : null };
      var r = await reqJson(EP.ksCheck, "POST", body);
      if (r.status === 401 && MODE === "demo") { sessionEnded(); return; }
      var d = r.d; if (d && d.riskToken) latestRiskToken = d.riskToken;
      // The organisation turned typing off in its console while this page was open: the server refuses the check.
      if (r.status === 409 && d && d.error === "keystroke_disabled") { keystrokeTurnedOff(); return; }
      // What the answer says of the carry: refused (old, altered, for another user, or from before a boundary), and the
      // page goes on from its own typing; and the new token, which the next check, or the next page, goes on from.
      var tc = d && d.typingCarry;
      if (tc && tc.status === "refused") letKsCarryGo();
      if (tc && typeof tc.token === "string" && ksCarryHead(tc.token) && carryOk && ksCarryAllowed() && !locked) { ksCarry = tc.token; ksCarryLast = sentAt; ksCarryPrev = false; }
      lastCheckedWindowCount = ksWindowsNow(ksKeyCount(events));
      var ev = d.typingEvaluation || {};
      var wc = ev.windowCount || 0, pct = d.modelConfidence != null ? Math.round(d.modelConfidence * 100) : null;
      if (pct != null) lastKsPct = pct;   // survives into the next transient state
      // demo mode: its own gate answers 423 until the model exists; that is not a lock
      if (d.rhythmEnrollmentRequired) { setKb("mut", ksBuilding ? "building your model…" : "not enrolled — add samples"); cleanRun = 0; return; }
      if (r.status === 423) { setKb("bad", "locked — verify"); maybeChallenge(d, "keystroke", onProbation); return; }
      // No verdict in this answer (2026-12-07): the model did not score in time (ca-service 503 model_unavailable) or the
      // check failed on its way (any other error status). Such an answer showed "gathering…" in the last verdict's colour
      // or, without checked: false (the gateway's 502 when ca-service is down, a 401 once the session has expired), fell
      // through to "verified", which ended probation and counted a clean run. Nothing is granted and nothing is revoked:
      // the row says it was not checked, probation goes on, no clean run is counted, and the next window tries again
      // (as in the extension, background.js onVerdict).
      if (!r.ok) { setKb("mut", noVerdictText(r), { vars: { code: r.status } }); cleanRun = 0; return; }
      // During post-step-up probation, ANY suspicious verdict re-challenges — even a
      // warmup one — so passing step-up grants no grace window to a persisting impostor.
      if (maybeChallenge(d, "keystroke", onProbation)) { setKb("bad", "rhythm mismatch"); cleanRun = 0; hideLearn(); return; }
      if (d.checked === false) { setKb("mut", "gathering…", { pct: lastKsPct, keep: true }); return; }
      // No trained model for THIS identity yet → not "warming", it needs enrollment.
      // (Otherwise the row sat forever at "warming 0/7 · 0%".)
      if (ev.modelAvailable === false) { setKb("mut", ksBuilding ? "building your model…" : "not enrolled — add samples"); cleanRun = 0; return; }
      if (d.warmup) { setKb("col", "warming {n}/{m} windows", { vars: { n: wc, m: RECENT_WINDOW_COUNT + 1 }, pct: pct, prog: wc / (RECENT_WINDOW_COUNT + 1) }); cleanRun = 0; }
      else if (d.isSuspicious) { setKb("bad", "suspicious", { pct: pct, prog: pct != null ? pct / 100 : 1 }); cleanRun = 0; }
      else { setKb("ok", "verified", { pct: pct, prog: pct != null ? pct / 100 : 1 }); onProbation = false; cleanRun = (d.modelConfidence == null || d.modelConfidence >= ADAPT_CONFIDENCE_MIN) ? cleanRun + 1 : 0; }
      evalAdaptive(); // a clean run may now qualify to contribute a training sample
    } catch (e) { setKb("mut", "offline"); }
    finally {   // catch up on a paste or a window that came mid-check
      checkInFlight = false;
      if (ksPastePending) { ksPastePending = false; runKsCheck(true); } else if (ksMissedWindow) onKsInput();
    }
  }

  // ---- adaptive learning (SDK port of the demo's "Contribute" panel) ----
  // Eligible after a clean run of high-confidence checks + a keystroke cooldown;
  // the prompt floats directly above the field the user is typing in.
  function evalAdaptive() {
    if (!ADAPT_ENABLED || !ksOn || locked || contributing) { hideLearn(); return; }
    // Ask the server once where this user is in the cycle, then follow it quietly.
    if (contribUntil === null) { fetchContribWindow(); hideLearn(); return; }
    if (Date.now() < contribUntil) { hideLearn(); return; }
    if (adaptReady) { if (!retrainDismissed && activeField) { setLearnMode("retrain"); showLearn(); } else hideLearn(); return; }
    // The popup shows only when a click would be accepted: after a clean run of checks, once the sample has
    // its windows, the server's dry run says so.
    if (cleanRun >= ADAPT_CLEAN_RUN && activeField && sampleWindowsNow() >= SAMPLE_WINDOWS) {
      probeSample();
      if (sampleProbe.eligible) { setLearnMode("contribute"); showLearn(); } else hideLearn();
    } else hideLearn();
  }
  // The windows of the typing since the previous sample, counted from its key presses (the server counts exactly).
  function sampleWindowsNow() { return ksWindowCount(ksKeyCount(sampleSegment().events)); }
  // Ask the server whether the sample, as it is now, would be accepted. Nothing is stored. Asked once per new
  // window, and the answer decides whether the popup shows.
  async function probeSample() {
    var seg = sampleSegment(), w = ksWindowCount(ksKeyCount(seg.events));
    if (sampleProbe.busy || sampleProbe.forWindows === w) return;
    sampleProbe.busy = true; sampleProbe.forWindows = w;
    try {
      var r = await reqJson(EP.ksContribute, "POST", { keystrokeEvents: seg.events, textLength: seg.keys, dryRun: true });
      var d = r.ok && r.d ? r.d : {};
      sampleProbe.eligible = d.eligible === true;
      if (d.error === "adaptive_disabled") ADAPT_ENABLED = false;
      else if (d.error === "adaptive_paused") { var until = Date.parse(d.nextContributionAt); contribUntil = isFinite(until) ? until : Date.now() + ADAPT_GAP_H * 3600000; }
      else if (d.error === "ready_to_retrain") { adaptReady = true; adaptPending = Number(d.pending || ADAPT_RETRAIN_EVERY); }
    } catch (e) { sampleProbe.eligible = false; }
    finally { sampleProbe.busy = false; }
    evalAdaptive();
  }
  // The typing since the previous sample, after a gap of SAMPLE_GAP_KEYS key presses.
  function sampleSegment() {
    var all = ksTracker ? ksTracker.getEvents() : [], start = contribEndIdx;
    if (contribEndIdx > 0) { var seen = 0; while (start < all.length && seen < SAMPLE_GAP_KEYS) { if (all[start].eventType === "keydown") seen++; start++; } }
    var seg = all.slice(start); if (seg.length > SAMPLE_MAX_EVENTS) seg = seg.slice(-SAMPLE_MAX_EVENTS);
    var keys = 0;
    for (var i = 0; i < seg.length; i++) { var k = seg[i].keyCode; if (seg[i].eventType === "keydown" && (k === 32 || (k >= 48 && k <= 90) || (k >= 96 && k <= 111) || (k >= 186 && k <= 222))) keys++; }
    return { events: seg, end: all.length, keys: keys };
  }
  function setLearnMode(mode) {
    if (!learnEl || learnMode === mode) return;
    learnMode = mode;
    var tl = learnEl.querySelector(".lt span:last-child"), m = learnEl.querySelector(".lm"), go = learnEl.querySelector(".go"), bar = learnEl.querySelector(".lp > i");
    if (mode === "retrain") {
      if (tl) tl.textContent = t("Ready to update your model");
      if (m) m.textContent = t("You added {n} samples. Retrain your model now; your passkey confirms it's you.", { n: ADAPT_RETRAIN_EVERY });
      if (go) go.textContent = t("Retrain with passkey");
      if (bar) bar.style.width = "100%";
    } else {
      if (tl) tl.textContent = t("Your typing looks like you");
      if (m) m.textContent = t("Add this clean sample so your model keeps learning your rhythm ({k} of {n} so far).", { k: adaptPending, n: ADAPT_RETRAIN_EVERY });
      if (go) go.textContent = t("Contribute sample");
      if (bar) bar.style.width = Math.min(100, (adaptPending / ADAPT_RETRAIN_EVERY) * 100) + "%";
    }
  }
  async function fetchContribWindow() {
    if (contribFetching) return;
    contribFetching = true;
    try {
      var r = await reqJson(EP.ksStatus);
      if (r.ok && r.d && r.d.adaptiveEnabled === false) ADAPT_ENABLED = false;
      if (r.ok && r.d) { adaptPending = Number(r.d.adaptivePending || 0); adaptReady = !!r.d.adaptiveReady; }
      var t = r.ok && r.d && r.d.nextContributionAt ? Date.parse(r.d.nextContributionAt) : 0;
      contribUntil = isFinite(t) ? t : 0;
    } catch (e) { contribUntil = 0; }
    finally { contribFetching = false; }
  }
  function positionLearn() {
    if (!learnEl || !learnVisible || !activeField) return;
    var r = activeField.getBoundingClientRect();
    var lw = learnEl.offsetWidth || 290, lh = learnEl.offsetHeight || 96;
    var top = r.top - lh - 8; if (top < 8) top = r.bottom + 8; // flip below if no room above
    var left = r.left; if (left + lw > window.innerWidth - 8) left = window.innerWidth - lw - 8; if (left < 8) left = 8;
    learnEl.style.top = top + "px"; learnEl.style.left = left + "px";
  }
  function showLearn() {
    if (!learnEl) return;
    if (!learnVisible) {
      var go = learnEl.querySelector(".go"); if (go) { go.disabled = false; go.textContent = t(learnMode === "retrain" ? "Retrain with passkey" : "Contribute sample"); }
      learnEl.style.display = "block"; learnVisible = true;
    }
    positionLearn();
  }
  function hideLearn() { if (learnEl && learnVisible) { learnEl.style.display = "none"; learnVisible = false; } }
  function dismissLearn() { hideLearn(); lastContributeKeys = currentKeys(); cleanRun = 0; sampleProbe.eligible = false; if (learnMode === "retrain") retrainDismissed = true; }
  async function contributeSample() {
    if (contributing || !ksTracker) return;
    contributing = true;
    var go = learnEl.querySelector(".go"), msg = learnEl.querySelector(".lm"), bar = learnEl.querySelector(".lp > i");
    if (go) { go.disabled = true; go.textContent = t("Adding…"); }
    var seg = sampleSegment();
    try {
      // the segment and how many characters it typed; never the field's text
      var r = await reqJson(EP.ksContribute, "POST", { keystrokeEvents: seg.events, textLength: seg.keys });
      if (r.ok && r.d && r.d.ok !== false) {
        contribEndIdx = seg.end;                      // the next sample starts after this one (plus the gap)
        sampleProbe.forWindows = -1; sampleProbe.eligible = false;
        adaptPending = Number(r.d.pending || adaptPending + 1); adaptReady = !!r.d.ready;
        if (bar) bar.style.width = Math.min(100, (adaptPending / ADAPT_RETRAIN_EVERY) * 100) + "%";
        if (msg) msg.textContent = t(adaptReady ? "Added — {n} of {n}. Your model is ready to retrain." : "Added! {k} of {n}.", { k: adaptPending, n: ADAPT_RETRAIN_EVERY });
        setKb("ok", "learning ✓");
        lastContributeKeys = currentKeys(); cleanRun = 0;
        setTimeout(function () { hideLearn(); if (adaptReady) { learnMode = ""; } }, 2600);
      } else if (r.status === 429 && r.d) {
        var until = Date.parse(r.d.nextContributionAt);
        contribUntil = isFinite(until) ? until : Date.now() + ADAPT_GAP_H * 3600000;
        if (msg) msg.textContent = r.d.message || t("Please add samples again later.");
        lastContributeKeys = currentKeys(); cleanRun = 0;
        setTimeout(hideLearn, 4000);
      } else if (r.status === 409 && r.d && r.d.error === "ready_to_retrain") {
        adaptReady = true; adaptPending = Number(r.d.pending || ADAPT_RETRAIN_EVERY); learnMode = ""; setLearnMode("retrain");
      } else if (r.status === 409 && r.d && r.d.error === "adaptive_disabled") {
        ADAPT_ENABLED = false; hideLearn();
      } else if (msg) { msg.textContent = (r.d && (r.d.message || r.d.error)) || t("Couldn't add this sample."); }
    } catch (e) { if (msg) msg.textContent = t("Offline — try again."); }
    finally { contributing = false; if (go) { go.disabled = false; go.textContent = t(learnMode === "retrain" ? "Retrain with passkey" : "Contribute sample"); } }
  }
  // Retrain with the samples collected: the passkey first, in the same request as the retrain.
  async function retrainWithPasskey() {
    if (contributing) return;
    contributing = true;
    var go = learnEl.querySelector(".go"), msg = learnEl.querySelector(".lm");
    if (go) { go.disabled = true; go.textContent = t("Waiting for passkey…"); }
    try {
      var W = webauthn(), r;
      if (MODE === "gateway") {
        var opt = await reqJson(EP.pkAuthOpts, "POST", {}); if (!opt.ok) throw new Error(opt.d.error || t("Could not start verification"));
        var a = await W.startAuthentication(opt.d);
        r = await reqJson(EP.adaptiveRetrain, "POST", { challengeId: opt.d.challengeId, assertion: a });
      } else {
        var me = await req("/api/auth/me").then(function (x) { return x.json(); });
        var o2 = await reqJson("/api/webauthn/auth/options", "POST", { userId: me.userId }); if (!o2.ok) throw new Error(o2.d.error || t("Could not start verification"));
        var a2 = await W.startAuthentication(o2.d);
        var v = await reqJson("/api/webauthn/auth/complete", "POST", { userId: me.userId, challengeId: o2.d.challengeId, assertion: a2 });
        if (!v.ok) throw new Error(v.d.error || t("Verification failed"));
        r = await reqJson(EP.adaptiveRetrain, "POST", {});
      }
      if (!r.ok || (r.d && r.d.ok === false)) throw new Error((r.d && (r.d.message || r.d.error)) || t("Retrain failed"));
      markKsBoundary();   // a retrain is a boundary for the typing carried between pages (ca-service refuses older carries)
      adaptPending = 0; adaptReady = false; retrainDismissed = false;
      var until = Date.parse(r.d.nextContributionAt);
      contribUntil = isFinite(until) ? until : Date.now() + ADAPT_GAP_H * 3600000;
      if (msg) msg.textContent = t("Retraining your model now. New samples can be added again in {h} h.", { h: ADAPT_GAP_H });
      setKb("ok", "retraining ✓");
      setTimeout(function () { hideLearn(); learnMode = ""; }, 3500);
    } catch (e) {
      var name = e && e.name;
      if (msg) msg.textContent = name === "NotAllowedError" ? t("The passkey prompt was closed. Try again when you're ready.") : ((e && e.message) || t("Retrain failed."));
    } finally { contributing = false; if (go) { go.disabled = false; go.textContent = t("Retrain with passkey"); } }
  }


  // Enable/disable keystroke monitoring at runtime (panel toggle + persisted),
  // mirroring the mouse toggle. When on, a single delegated input listener covers
  // EVERY text field on the page; when off, the listener is removed entirely.
  function updateKsToggle() { if (ksToggleEl) { ksToggleEl.className = "tgl" + (ksOn ? " on" : ""); ksToggleEl.textContent = ksOn ? "on" : "off"; ksToggleEl.setAttribute("aria-checked", String(ksOn)); } }
  function setKeystroke(on) {
    ksOn = !!on;
    try { localStorage.setItem(LS_KEYSTROKE, ksOn ? "1" : "0"); } catch (e) {}
    if (ksOn) startKeystroke(); else stopKeystroke();
    updateKsToggle();
  }
  function startKeystroke() {
    if (!window.continuumKeystrokes) return;
    if (!ksTracker) { ksTracker = window.continuumKeystrokes.createTracker(document.documentElement, { skip: fieldExcluded }); ksMark = ksBoundaryNow(); }
    if (!ksInputHandler) { ksInputHandler = onKsInput; document.addEventListener("input", ksInputHandler, true); }
    if (!ksPasteHandler) { ksPasteHandler = onKsPaste; document.addEventListener("paste", ksPasteHandler, true); document.addEventListener("drop", ksPasteHandler, true); }
    // the typing goes on from the last page of the tab, when it may (takeKsCarry sets the row then)
    if (ksBuilding) setKb("mut", "building your model…"); else if (!takeKsCarry()) setKb("col", "type {n} characters to start", { vars: { n: KS_MIN_CHARS }, prog: 0 });
  }
  // Typing enrolment trains on the server's queue (about a minute; since 2026-10-06). Meanwhile the user
  // carries on and the typing row says so; a reload picks the state up again from the server
  // (onboarding.keystrokeTraining / status.training). Checks start by themselves once the model exists.
  function watchKsBuild() {
    ksBuilding = true;
    setKb("mut", "building your model…");
    if (ksBuildTimer) return;
    ksBuildTimer = setInterval(async function () {
      var st = null;
      try { st = (await reqJson(EP.ksStatus)).d; } catch (e) {}
      if (!st || st.training) return;
      clearInterval(ksBuildTimer); ksBuildTimer = null; ksBuilding = false;
      if (st.trained) { if (obState) obState.keystroke = true; setKb("mut", ksOn ? "ready — type {n} characters to start" : "off", { vars: { n: KS_MIN_CHARS } }); }
      else setKb("bad", st.trainingError ? "model not built — add one more sample" : "not enrolled — add samples");
    }, 8000);
  }
  function stopKeystroke() {
    if (ksInputHandler) { document.removeEventListener("input", ksInputHandler, true); ksInputHandler = null; }
    if (ksPasteHandler) { document.removeEventListener("paste", ksPasteHandler, true); document.removeEventListener("drop", ksPasteHandler, true); ksPasteHandler = null; }
    dropKsCarry();   // typing switched off: nothing of it goes on to the next page (as the mouse's steps, setMouse)
    checkInFlight = false; ksMissedWindow = false; ksPastePending = false; lastCheckedWindowCount = 0;
    cleanRun = 0; hideLearn();
    setKb("mut", "off");
  }

  // Toggle handlers with the LAZY onboarding strategy: turning an unenrolled
  // modality ON first runs that single enrollment step (dismissable ×), then
  // starts monitoring. A keystroke-only user simply never enables mouse.
  var lazyEnrolling = false;
  async function toggleKeystrokeCtl() {
    if (!ksOn && ONBOARD_MODE === "lazy" && obState && !obState.keystroke) {
      if (lazyEnrolling) return;
      lazyEnrolling = true;
      try {
        var done = await wizKeystroke(true);
        if (done === false) return; // dismissed — leave the toggle off
        closeWiz(); obState.keystroke = true; setKeystroke(true);
      } finally { lazyEnrolling = false; }
      return;
    }
    setKeystroke(!ksOn);
  }
  async function toggleMouseCtl() {
    if (!mouseOn && ONBOARD_MODE === "lazy" && obState && !obState.mouse) {
      if (lazyEnrolling) return;
      if (mouseLearning()) { setMouse(true); return; }   // the pad is done: switching on resumes the collection from use
      lazyEnrolling = true;
      try {
        var done = await wizMouse(true);
        if (done === false) return; // dismissed — leave the toggle off
        closeWiz();
        if (done === "off") return;   // the organisation turned the mouse off meanwhile (mouseTurnedOff)
        if (done !== "learning" && done !== "training") obState.mouse = true;
        setMouse(true);
      } finally { lazyEnrolling = false; }
      return;
    }
    setMouse(!mouseOn);
  }

  var mouseTracker = null, mouseOn = false, mouseTimer = null, lastMouseEvents = 0;
  // The mouse buffer across the pages of a tab (2026-11-29, see SS_CARRY at the top). mouseCarry: the steps the last page
  // handed over, which this page's own steps follow; carryWins: the windows they make by themselves; carryFresh: false
  // until a window holds movement made on this page; carryLast: when the movement in them ended. streamEpoch: the boundary
  // mark (markBoundary) in force when the steps of this buffer began (at its last restart, on this page or on the one that
  // began it); ownEpoch: the one in force when this page's own steps began (the tracker's last reset). carryIn: what the
  // last page left, until this page's buffer starts. whoId: the signed-in user in demo mode (gateway mode has userId).
  var mouseCarry = null, carryWins = 0, carryFresh = true, carryLast = 0, carryIn = null, whoId = null, handOverBlocked = false;
  var streamEpoch = boundaryNow(), ownEpoch = streamEpoch;
  // The buffer starts again from nothing: the tracker's events and the steps taken over from the last page.
  function restartStream() {
    if (mouseTracker) mouseTracker.reset();
    lastMouseEvents = 0; mouseCarry = null; carryWins = 0; carryFresh = true; carryLast = 0; streamEpoch = ownEpoch = boundaryNow();
  }
  // The steps taken over are let go: the buffer is this page's own steps from here.
  function letCarryGo() { mouseCarry = null; carryWins = 0; carryFresh = true; streamEpoch = ownEpoch; }
  // Nothing of this buffer goes to the next page, and nothing the last page left is taken.
  function dropCarry() { carryIn = null; letCarryGo(); try { sessionStorage.removeItem(SS_CARRY); } catch (e) {} }
  // A lock (seen or lifted), a top-up opened, a reset, a model built, a channel turned off, a sign-out or another user: no
  // step from before it may be checked after it, on this page or on any other page of the site, in any tab. A new mark is
  // left where they all read it (localStorage), and steps that began under an earlier one are never taken over
  // (takeCarry). A mark, not a time, so a clock set back cannot make old steps look newer than the boundary.
  function markBoundary() {
    dropCarry();
    try { localStorage.setItem(LS_BOUNDARY, Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10)); } catch (e) {}
  }
  function boundaryNow() { var m = ""; try { m = localStorage.getItem(LS_BOUNDARY) || ""; } catch (e) {} return m; }
  function signedInId() { var w = MODE === "gateway" ? userId : whoId; return w == null || w === "" ? null : String(w); }
  // A time at most `max` ms ago (and not ahead of the clock: one set back would make anything look recent).
  function recent(t, max) { var d = Date.now() - Number(t); return d >= -5000 && d <= max; }
  // This page's buffer as steps: the ones taken over from the last page, then this page's own.
  function mouseSteps() {
    var own = mouseTracker ? window.mouseFeatures.eventsToSteps(mouseTracker.getEvents()) : [];
    return mouseCarry ? mouseCarry.concat(own) : own;
  }
  // What the last page left, as read when the script starts: well formed, recent, of the representation this SDK uses.
  function carryFrom(o) {
    if (!o || o.v !== 1 || !recent(o.at, CARRY_NAV_MS) || !Array.isArray(o.steps) || !o.steps.length || o.steps.length > CARRY_MAX_STEPS) return null;
    if (typeof o.uid !== "string" || typeof o.epoch !== "string" || !isFinite(o.last)) return null;
    for (var i = 0; i < o.steps.length; i++) {
      var s = o.steps[i];
      if (!Array.isArray(s) || s.length !== 2 || !(s[0] >= 0) || !(s[1] >= 0) || !isFinite(s[0]) || !isFinite(s[1])) return null;
    }
    return o;
  }
  // Windows begin every WINDOW_STRIDE steps from the first step of the buffer. The steps handed over start at the first
  // step of one of them, so the next page cuts exactly the windows this one did (the server collects each window of
  // ordinary use once, by its content, and judges the same windows the same): the last MOUSE_MIN_WINDOWS windows that
  // were kept, and the steps after them. With no window yet, the steps the next window will start with.
  function carryStart(steps) {
    var F = window.mouseFeatures, size = F.WINDOW_SIZE || 50, stride = F.WINDOW_STRIDE || 10, n = steps.length, kept = [];
    var from = Math.ceil(Math.max(0, n - CARRY_MAX_STEPS) / stride) * stride;
    for (var s = from; s + size <= n; s += stride) if (F.stepsToWindows(steps.slice(s, s + size)).length) kept.push(s);
    if (kept.length) return kept[Math.max(0, kept.length - MOUSE_MIN_WINDOWS)];
    return Math.ceil(Math.max(from, n - size + 1) / stride) * stride;
  }
  // What this page leaves for the next page of the tab (SS_CARRY), or null. Nothing while locked or signed out, with the
  // mouse off or not checked, or while a pad is open (its movement is the samples', never judged).
  function carryOut() {
    if (!started) return carryIn;   // left before its guard started: what it was given, as it was
    var who = signedInId();
    if (!mouseOn || !mouseTimer || !mouseTracker || !window.mouseFeatures || locked || signedOut || cfg.mouse === "off" || who == null) return null;
    if (endSampleFlow || topUpWas.mouse || (wizEl && wizEl.querySelector("#cpad, #cwork"))) return null;
    var steps = mouseSteps();
    if (!steps.length) return null;
    var evs = mouseTracker.getEvents(), origin = performance.timeOrigin || Date.now() - performance.now();
    var last = evs.length ? Math.round(origin + evs[evs.length - 1].t) : carryLast;
    return { v: 1, uid: who, fv: window.mouseFeatures.FEATURE_VERSION || "", at: Date.now(), epoch: streamEpoch, last: last, pct: lastMousePct,
      steps: steps.slice(carryStart(steps)) };
  }
  // The steps the last page left, taken when this page's buffer starts (startMouseChannel): only for the same user, with
  // no boundary since they began, while the movement in them is recent. The panel then shows the buffer as it is, and the
  // first check waits for a window of this page's own movement (mouseTick).
  function carryOk(c) {
    return !!c && !!window.mouseFeatures && c.uid === signedInId() && c.fv === (window.mouseFeatures.FEATURE_VERSION || "")
      && recent(c.last, CARRY_IDLE_MS) && c.epoch === boundaryNow();
  }
  // Returns whether it took them.
  function takeCarry() {
    var c = carryIn; carryIn = null;
    if (!mouseOn || !mouseTracker || !carryOk(c)) return false;
    mouseCarry = c.steps; carryWins = window.mouseFeatures.stepsToWindows(c.steps).length; carryFresh = false; carryLast = c.last; streamEpoch = c.epoch;
    if (lastMousePct == null && c.pct != null && isFinite(c.pct)) lastMousePct = Number(c.pct);
    if (mouseUse && mouseUse.kind === "enrol") { drawMouseUse(); return true; }   // no model yet: the row says how far the collection is
    if (carryWins < MOUSE_MIN_WINDOWS) { setMouseRow("col", "warming {n}/{m}", { vars: { n: carryWins, m: MOUSE_MIN_WINDOWS }, pct: lastMousePct, prog: carryWins / MOUSE_MIN_WINDOWS }); return true; }
    // a full buffer: the last page's verdict stands until this page's first check
    var r = SNAP && SNAP.ms;
    if (r && (r.cls === "ok" || r.cls === "warn")) setMouseRow(r.cls, r.text, { vars: r.vars || null, pct: r.pct != null ? Number(r.pct) : null, prog: Number(r.prog) || 0 });
    else setMouseRow("ok", "watching", { pct: lastMousePct });
    return true;
  }
  // The page is left, or hidden (which may be the last it sees): what the next page of this tab starts from.
  function handOver() {
    try {
      if (handOverBlocked) { sessionStorage.removeItem(SS_PANEL); sessionStorage.removeItem(SS_CARRY); sessionStorage.removeItem(SS_KS_CARRY); return; }
      var k = ksCarryOut();
      if (panelEl) sessionStorage.setItem(SS_PANEL, JSON.stringify(panelSnapshot(!!k)));
      var c = carryOut();
      if (c) sessionStorage.setItem(SS_CARRY, JSON.stringify(c)); else sessionStorage.removeItem(SS_CARRY);
      if (k) { sessionStorage.setItem(SS_KS_CARRY, JSON.stringify(k)); ksCarryGoesSoon(); } else sessionStorage.removeItem(SS_KS_CARRY);
    } catch (e) {}
  }
  // A page shown again from the back/forward cache was kept whole while the user was on other pages of the tab: it goes on
  // from the steps the page it comes back from left, which go on from its own; with none, it keeps its own buffer only if
  // nothing emptied the buffers meanwhile.
  // Its typing goes on from its own typing and its own last token, as when the user switches back to a tab (the typing
  // the other page left would hold this page's own again); after a typing boundary meanwhile it starts from nothing.
  function onPageShow(e) {
    if (!e || !e.persisted) return;
    try { sessionStorage.removeItem(SS_KS_CARRY); } catch (x) {}
    if (started && ksTracker && !ksCarryAllowed()) {
      dropKsCarry(); ksBufferAnew(); contribEndIdx = 0; lastCheckedWindowCount = 0; ksMissedWindow = false; ksPastePending = false; cleanRun = 0;
      if (ksOn && !locked && !signedOut) setKb("col", "type {n} characters to start", { vars: { n: KS_MIN_CHARS }, prog: 0 });
    }
    var c = null; try { c = carryFrom(JSON.parse(sessionStorage.getItem(SS_CARRY) || "null")); sessionStorage.removeItem(SS_CARRY); } catch (x) {}
    if (!started || !mouseOn || !mouseTracker) return;
    var anew = function () { if (mouseUse && mouseUse.kind === "enrol") drawMouseUse(); else setMouseRow("col", "warming up…", { prog: 0 }); };
    if (c && c.uid === signedInId() && c.epoch === boundaryNow()) { restartStream(); carryIn = c; if (!takeCarry()) anew(); }
    else if (streamEpoch !== boundaryNow()) { restartStream(); anew(); }
  }
  function updateToggle() { if (toggleEl) { toggleEl.className = "tgl" + (mouseOn ? " on" : ""); toggleEl.textContent = mouseOn ? "on" : "off"; toggleEl.setAttribute("aria-checked", String(mouseOn)); } }
  // quiet: the buffer goes on from the last page (takeCarry sets the row next), so the row does not say "warming up".
  function setMouse(on, quiet) { mouseOn = !!on; try { localStorage.setItem(LS_MOUSE, mouseOn ? "1" : "0"); } catch (e) {} if (mouseOn) { startMouse(); if (!quiet) setMouseRow("col", "warming up…", { prog: 0 }); } else { stopMouse(); abortUseSample(); dropCarry(); setMouseRow("mut", "off"); } updateToggle(); drawMouseUse(); }
  function startMouse() { stopMouse(); restartStream(); mouseTimer = setInterval(mouseTick, MOUSE_CHECK_MS); }
  // The organisation turned the mouse off in its console while this page was open, so the server refuses its checks and
  // samples (mouse_disabled). From here the panel shows the mouse as on a page loaded with it off ("off for this site",
  // no switch, no "+", no card) and sends nothing more; before, the row went on looking as if the mouse were watched
  // (owner, 2026-11-29). The user's own choice on the switch is kept for later; a reload reads the settings again.
  function mouseTurnedOff() {
    cfg.mouse = "off";
    markBoundary();
    stopMouse(); mouseOn = false; abortUseSample();
    mouseUse = null; clearTimeout(useBuildT); if (museEl) museEl.style.display = "none";
    updateToggle(); applyPanel();
  }
  function stopMouse() { if (mouseTimer) clearInterval(mouseTimer); mouseTimer = null; }
  async function mouseTick() {
    if (locked || signedOut || !mouseTracker) return;
    if (topUpPause("mouse")) return;
    var count = mouseTracker.eventCount(); if (count <= lastMouseEvents) return; lastMouseEvents = count;
    var windows; try { windows = window.mouseFeatures.stepsToWindows(mouseSteps()); } catch (e) { return; }
    // Steps taken over from the last page (takeCarry) are checked only together with movement made on this page, and
    // only while they are recent: the first check here waits for a window of this page's own movement (about ten steps),
    // and if by then the movement handed over is older than CARRY_IDLE_MS, the page goes on from its own steps alone.
    if (!carryFresh && windows && windows.length > carryWins) {
      if (recent(carryLast, CARRY_IDLE_MS)) carryFresh = true;
      else { letCarryGo(); try { windows = window.mouseFeatures.stepsToWindows(mouseSteps()); } catch (e) { return; } }
    }
    if (!windows || windows.length < MOUSE_MIN_WINDOWS) {
      var wn = windows ? windows.length : 0;
      if (mouseUse && mouseUse.kind === "enrol") { drawMouseUse(); return; }   // no model yet: the row says how far the collection is
      setMouseRow("col", "warming {n}/{m}", { vars: { n: wn, m: MOUSE_MIN_WINDOWS }, pct: lastMousePct, prog: wn / MOUSE_MIN_WINDOWS }); return;
    }
    if (!carryFresh) return;   // the last page's windows alone: never sent again as a check of this page
    pulse();
    try {
      // Send at least MOUSE_MIN_WINDOWS: the server's sustained vote needs a full buffer, and
      // sending fewer (this was 18, sized for the old packet rule) leaves it in warmup forever
      // — mouse would silently never challenge.
      var r = await reqJson(EP.mouseCheck, "POST", { windows: windows.slice(-MOUSE_MIN_WINDOWS) });
      if (r.status === 401 && MODE === "demo") { sessionEnded(); return; }
      var d = r.d; if (d && d.riskToken) latestRiskToken = d.riskToken;
      // The organisation turned the mouse off in its console while this page was open: the server refuses the check.
      if (r.status === 409 && d && d.error === "mouse_disabled") { mouseTurnedOff(); return; }
      if (d && d.bufferMax) MOUSE_MIN_WINDOWS = d.bufferMax;   // the server's vote length is authoritative
      // Locked while this check was on its way (its own 423 says the account is locked): no verdict to show (2026-11-25).
      if (locked) { setMouseRow("bad", "locked — verify"); return; }
      // No model yet and the pad's samples on file: the server collected these windows as ordinary use.
      if (d && d.learning) { onMouseLearning(d); return; }
      // The samples are confirmed and the model is being built.
      if (d && d.enrolled === false && d.phase === "training") {
        if (!mouseUse || mouseUse.kind !== "enrol") mouseUse = useFrom({ added: 4, needed: 4 }, "enrol", true);
        if (!mouseUse.building) { mouseUse.building = true; watchMouseBuild(); }
        drawMouseUse(); return;
      }
      // The pad's samples are on file and the work session is still to do (2026-11-29): nothing is collected from the
      // checks, so they stop, and the row opens the session.
      if (d && d.enrolled === false && d.phase === "work") {
        if (mouseUse && mouseUse.kind === "enrol") mouseUse = null;
        mouseHalf = "work";
        if (obState) obState.mousePhase = "work";
        stopMouse(); mouseOn = false; updateToggle(); drawMouseUse(); showWorkRow(); return;
      }
      if (d && d.enrolled === false) {
        if (mouseUse && mouseUse.kind === "enrol") { mouseUse = null; if (obState) obState.mousePhase = "pad"; }   // reset elsewhere
        setMouseRow("mut", "not enrolled"); stopMouse(); mouseOn = false; updateToggle(); drawMouseUse(); return;
      }
      // No verdict in this answer (2026-12-07), as for typing (runKsCheck): it showed "move to check" in the last verdict's
      // colour or, without checked: false, fell through to "watching" and ended probation. The row says it was not
      // checked, probation goes on, and the next tick with new movement tries again.
      if (!r.ok) { setMouseRow("mut", noVerdictText(r), { vars: { code: r.status } }); return; }
      if (maybeChallenge(d, "mouse", onProbation)) { setMouseRow("bad", "mouse mismatch"); return; }
      if (d.checked === false) { setMouseRow("mut", "move to check", { pct: lastMousePct, keep: true }); return; }
      var pct = d.meanScore != null ? Math.round(d.meanScore * 100) : null;
      if (pct != null) lastMousePct = pct;   // shown during transient states, same as keystroke
      if (d.isSuspicious) setMouseRow("warn", "suspicious {n}/{m}", { vars: { n: d.suspiciousStreak || 1, m: d.strikesToLock || 1 }, prog: (d.suspiciousStreak || 1) / (d.strikesToLock || 1) });
      else if (d.warmup) { setMouseRow("col", "warming {n}/{m}", { vars: { n: d.windowCount || 0, m: d.bufferMax || MOUSE_MIN_WINDOWS }, pct: lastMousePct, prog: (d.windowCount || 0) / (d.bufferMax || MOUSE_MIN_WINDOWS) }); }
      else {
        onProbation = false;
        // Same reading the extension panel shows: how much of the sustained buffer is low,
        // against the count that triggers the step-up. That is the number which actually
        // predicts a challenge; a per-window mean does not.
        // The ring: what is left before the lock (full with no low window, empty at the lock).
        if (d.lowWindows != null && d.bufferMax) setMouseRow("ok", "{low}/{max} low · locks at {lock}", { vars: { low: d.lowWindows, max: d.bufferMax, lock: d.lockAt }, prog: d.lockAt ? 1 - d.lowWindows / d.lockAt : 1 });
        else setMouseRow("ok", "watching", { pct: pct, prog: pct != null ? pct / 100 : 1 });
      }
    } catch (e) { setMouseRow("mut", "offline"); }
  }

  async function loadConfig() {
    try { var r = await reqJson(EP.config); if (!r.ok) return; await applyConfig(r.d); } catch (e) {}
  }
  async function applyConfig(c) {
    {
      if (c.windowSize) WINDOW_SIZE = c.windowSize; if (c.windowStride) WINDOW_STRIDE = c.windowStride;
      if (c.recentWindowCount) RECENT_WINDOW_COUNT = c.recentWindowCount; if (c.sampleWindowCount) SAMPLE_WINDOWS = c.sampleWindowCount; if (c.checkMinTextChars) KS_MIN_CHARS = c.checkMinTextChars;
      if (c.adaptiveConfidenceMin != null) ADAPT_CONFIDENCE_MIN = c.adaptiveConfidenceMin;
      if (c.adaptiveRetrainEvery != null) ADAPT_RETRAIN_EVERY = c.adaptiveRetrainEvery;
      if (Array.isArray(c.excludeFieldTypes)) EXCLUDE_TYPES = c.excludeFieldTypes.map(function (x) { return String(x).toLowerCase(); });
      // A setting chosen in the organisation's console or on the operator page ("managed") overrides
      // the page's own attribute; a deployment default only fills in what the page left unset.
      var managed = Array.isArray(c.managed) ? c.managed : [];
      var wins = function (k) { return managed.indexOf(k) >= 0 || !PAGE_SET[k]; };
      // Each from the page's own choice, then the organisation's where it wins; read again, a setting the console no
      // longer manages goes back to the page's.
      PANEL = (c.panel === "show" || c.panel === "hide") && wins("panel") ? c.panel : PAGE.panel;
      cfg.keystroke = (c.keystroke === "on" || c.keystroke === "off") && wins("keystroke") ? c.keystroke : PAGE.keystroke;
      cfg.mouse = (c.mouse === "on" || c.mouse === "off") && wins("mouse") ? (c.mouse === "off" ? "off" : "optional") : PAGE.mouse;
      if (PANEL === "hide" && cfg.mouse === "optional") cfg.mouse = "on";   // no panel, no switch: on means on
      ONBOARD_MODE = c.onboardingMode && wins("onboarding") ? c.onboardingMode : PAGE.onboarding;
      if (PANEL === "hide" && ONBOARD_MODE === "lazy") ONBOARD_MODE = "eager"; // "enrol when you switch it on" needs the switch
      if (c.adaptiveEnabled != null) ADAPT_ENABLED = !!c.adaptiveEnabled;
      if (c.adaptiveMinGapHours != null && isFinite(Number(c.adaptiveMinGapHours))) ADAPT_GAP_H = Number(c.adaptiveMinGapHours);
      LANG_PREF = ["auto", "en", "ar"].indexOf(c.panelLanguage) >= 0 && wins("panelLanguage") ? c.panelLanguage : PAGE.lang;
      THEME_PREF = ["auto", "light", "dark"].indexOf(c.panelTheme) >= 0 && wins("panelTheme") ? c.panelTheme : PAGE.theme;
      if (c.settingsVersion) cfgVersion = String(c.settingsVersion);
      lookHold = null;   // the last page's look (paintSnapshot) gives way to the settings just read
      applyPanel();
      await relook();
    }
  }

  // Show the panel and its controls as the settings allow.
  function applyPanel() {
    if (!panelEl) return;
    panelEl.style.display = PANEL === "hide" ? "none" : "";
    var ksOff = cfg.keystroke === "off", msOff = cfg.mouse === "off";
    if (ksAddEl) ksAddEl.style.display = ksOff ? "none" : "";
    if (ksToggleEl) ksToggleEl.style.display = ksOff ? "none" : "";
    if (msAddEl) msAddEl.style.display = msOff ? "none" : "";
    if (toggleEl) toggleEl.style.display = cfg.mouse === "optional" ? "" : "none";
    if (ksOff) setKb("mut", "off for this site");
    if (msOff) setMouseRow("mut", "off for this site");
  }

  // The settings read again (refreshSettings), at most one read at a time. Before the guard has started there is nothing
  // to apply: it starts with what loadConfig read.
  function refreshSettings() {
    if (cfgRefreshing || !started) return cfgRefreshing;
    cfgRefreshing = (async function () {
      var r = await reqJson(EP.config);
      if (!r.ok || !r.d) return;
      // Nothing changed; or a server that gives no version, whose settings are read at page load only, as before: read
      // again blindly they would undo what its refusals taught this page (adaptive_disabled, say).
      if (!r.d.settingsVersion || String(r.d.settingsVersion) === cfgVersion) return;
      var was = { keystroke: cfg.keystroke, mouse: cfg.mouse };
      await applyConfig(r.d);
      applySettingsChange(was);
    })().catch(function () {}).then(function () { cfgRefreshing = null; });
    return cfgRefreshing;
  }
  // What changed in the console, applied to the page as it stands: a channel turned off stops and shows as off; turned
  // on, it starts as at a page load (the user's own switch and the enrolment decide). The panel, its language and
  // colours, the packet, the excluded fields and the adaptive settings took effect in loadConfig already.
  function applySettingsChange(was) {
    if (!started || signedOut) return;
    if (was.mouse !== "off" && cfg.mouse === "off") mouseTurnedOff();
    else if (was.mouse === "off" && cfg.mouse !== "off") startMouseChannel();
    else if (was.mouse !== cfg.mouse) { updateToggle(); if (cfg.mouse === "on" && !mouseOn) startMouseChannel(); }   // the panel shown or hidden
    if (was.keystroke !== "off" && cfg.keystroke === "off") keystrokeTurnedOff();
    else if (was.keystroke === "off" && cfg.keystroke !== "off") startKeystrokeChannel();
  }
  function watchSettings() {
    if (settingsWatched) return;
    settingsWatched = true;
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") refreshSettings(); });
    window.addEventListener("focus", function () { refreshSettings(); });
    setInterval(function () { if (document.visibilityState === "visible") refreshSettings(); }, SETTINGS_POLL_MS);
  }
  // The organisation turned typing off in its console while this page was open (its checks are refused, or the settings
  // read again say so): as the mouse, the panel shows it as on a page loaded with it off, and nothing more is sent.
  function keystrokeTurnedOff() {
    cfg.keystroke = "off";
    markKsBoundary();   // and no typing from before goes on to another page, should it be turned on again (2026-11-29)
    stopKeystroke(); ksOn = false; updateKsToggle(); applyPanel();
  }
  function startKeystrokeChannel() {
    if (cfg.keystroke === "off" || !window.continuumKeystrokes) return;
    if (ONBOARD_MODE === "lazy" && obState && !obState.keystroke) {
      // Lazy: unenrolled modality starts OFF; the toggle runs enrollment on demand.
      setKeystroke(false); setKb("mut", "off — enable to enroll");
    } else {
      // Default ON; respect the user's persisted toggle choice across reloads.
      var ksPref = null; try { ksPref = localStorage.getItem(LS_KEYSTROKE); } catch (e) {}
      // Without the panel the user has no switch, so an earlier "off" no longer applies.
      setKeystroke(PANEL === "hide" || ksPref === null ? true : ksPref === "1");
    }
  }
  function startGuard() {
    startKeystrokeChannel();
    startMouseChannel();
    started = true; ready = true; readyCbs.forEach(function (cb) { try { cb(); } catch (e) {} }); readyCbs = [];
    watchSettings();
    openMousePending();   // a page asked for the mouse enrolment's window while the passkey or the onboarding came first
  }
  function startMouseChannel() {
    if (cfg.mouse !== "off" && window.mouseFeatures) {
      if (!mouseTracker) mouseTracker = window.mouseFeatures.createMouseTracker(document.documentElement);
      // The pad's samples are on file and the work session is still to do (2026-11-29): no check is of use before the
      // model, and nothing is collected from them, so none is sent; the row says the enrolment goes on and opens it.
      if (obState && !obState.mouse && obState.mousePhase === "work") {
        mouseHalf = "work";
        stopMouse(); mouseOn = false; updateToggle(); showWorkRow();
        return;
      }
      // The pad's samples are on file and the rest is being collected from ordinary use (or waits for the passkey):
      // the checks go on, and the card says where it stands, on every page. Waiting samples may be a work session's: the
      // status says which (learnMouse), for the words that ask for the passkey.
      if (mouseLearning() && !mouseUse) { mouseUse = useFrom(obState.mouseUse, "enrol", obState.mousePhase === "confirm"); if (obState.mousePhase === "confirm" && !mouseHalf) learnMouse(); }
      // The samples are confirmed and the model is being built (the page was opened meanwhile): wait for it.
      if (obState && !obState.mouse && obState.mousePhase === "training" && !mouseUse) {
        mouseUse = useFrom({ added: 4, needed: 4 }, "enrol", true); mouseUse.building = true;
        watchMouseBuild();
      }
      if (ONBOARD_MODE === "lazy" && obState && !obState.mouse && !mouseLearning()) {
        setMouse(false); setMouseRow("mut", "off — enable to enroll");
      } else {
        var want; if (cfg.mouse === "on") want = true; else { var s = null; try { s = localStorage.getItem(LS_MOUSE); } catch (e) {} want = s === null ? true : s === "1"; }
        var quiet = want && carryOk(carryIn);
        setMouse(want, quiet);
      }
      // the buffer goes on from the last page of the tab, when it may (2026-11-29)
      if (!takeCarry() && quiet && mouseOn) setMouseRow("col", "warming up…", { prog: 0 });
    }
  }

  // Tear the guard down (used when re-identifying as a different user).
  function stopGuard() {
    stopKeystroke();
    stopMouse();
    abortUseSample();
    mouseUse = null; clearTimeout(useBuildT); mouseEnrolledCbs = []; if (museEl) museEl.style.display = "none";
    mouseHalf = ""; mouseWork = { added: 0, needed: 4 };   // the next user's enrolment says its own
    markKsBoundary(); ksBufferAnew(); contribEndIdx = 0; sampleProbe.forWindows = -1; sampleProbe.eligible = false;
    markBoundary(); restartStream();   // another user: nothing of this one's movement or typing goes on
    checkInFlight = false; locked = false; ready = false; lastKsPct = null; lastMousePct = null;
  }

  // ---------- bootstrap (gateway mode) ----------
  async function bootstrapGateway() {
    if (cfg.session) {
      sessionToken = cfg.session;
      try { userId = JSON.parse(atob(sessionToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub; } catch (e) {}
      var o = await reqJson(EP.onboarding);
      if (!o.ok) throw new Error(o.d.error || "session failed");
      return o.d;
    }
    var body = { siteKey: cfg.siteKey };
    if (identityToken) body.identityToken = identityToken; // backend-vouched, account-bound
    else { var ext = cfg.externalId; if (!ext) { try { ext = localStorage.getItem(LS_EXT); } catch (e) {} } body.externalId = ext || ""; }
    var r = await reqJson("/v1/sdk/session", "POST", body);
    if (!r.ok) throw new Error(r.d.error || "session failed");
    sessionToken = r.d.token; userId = r.d.userId;
    if (!cfg.onboarding && r.d.onboardingMode) ONBOARD_MODE = r.d.onboardingMode; // set before the onboarding decision (loadConfig refines it)
    if (!identityToken) { try { localStorage.setItem(LS_EXT, r.d.externalId); } catch (e) {} } // persist only the anon id
    return r.d.onboarding;
  }

  function needOnboarding(ob) {
    if (!ob.passkey) return true;
    if (ONBOARD_MODE === "lazy") return false; // modalities enroll on toggle
    // the mouse: only while the pad's samples are missing (the rest is collected from ordinary use, with no window)
    return (cfg.keystroke !== "off" && !ob.keystroke && !ob.keystrokeTraining) || mousePadNeeded(ob);
  }

  // A misused site key — unknown to this gateway, or loaded from a domain it isn't
  // registered for (i.e. another app reusing the same key) — must NOT run the guard.
  // Remove the panel and show a visible warning popup so the integrator sees the
  // problem instead of the guard silently doing nothing.
  function guardBlocked(message) {
    handOverBlocked = true;   // a guard that does not run hands nothing to the next page
    try { var host = document.getElementById("continuum-guard-host"); if (host) host.remove(); } catch (e) {}
    console.error("[continuum] guard not started — " + message);
    try {
      if (document.getElementById("continuum-guard-warning")) return;
      var w = document.createElement("div");
      w.id = "continuum-guard-warning";
      w.dir = LANG === "ar" ? "rtl" : "ltr";
      w.style.cssText = "position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:340px;background:linear-gradient(135deg,#991b1b,#7f1d1d);color:#fff;border:1px solid #fca5a5;border-radius:16px;padding:14px 16px;font:600 13px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,Tahoma,sans-serif;box-shadow:0 18px 40px -12px rgba(127,29,29,.7)";
      w.innerHTML = "<div style=\"display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:5px;font-size:14px\"><span></span><span id=\"cgwx\" style=\"cursor:pointer;opacity:.8\">✕</span></div><div style=\"font-weight:400;opacity:.95\"></div>";
      w.firstChild.firstChild.textContent = "⚠ " + t("Continuum guard not active");
      w.lastChild.textContent = message;
      if (w.animate && !reduceMotion) w.animate([{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "none" }], { duration: 400, easing: "ease-out" });
      (document.documentElement || document.body).appendChild(w);
      var x = w.querySelector("#cgwx"); if (x) x.addEventListener("click", function () { w.remove(); });
    } catch (e) {}
  }

  async function gatewayFlow() {
    var lockedAtLoad = false;
    try {
      var ob = await bootstrapGateway();
      // A pending step-up survives page loads only on the server (this lock is
      // in-memory and just reset above) — a host app has no gate of its own to
      // enforce this like apps/demo does, so the SDK is the only place any page,
      // in any app, can catch a reload/navigation during a locked session. It puts the passkey prompt back. Signing
      // the user out would not help: the lock outlives the sign-in, so they would return here locked, again and again,
      // with no way to reach the passkey. If this cannot be read, the server still answers 423 to every check.
      var ls = await reqJson(EP.lockStatus);
      lockedAtLoad = !!(ls.ok && ls.d && ls.d.locked);
      await loadConfig(); // now authed
      obState = ob;
      // the work session still to do: how many of its samples are on file (the onboarding answer does not say)
      if (ob && !ob.mouse && ob.mousePhase === "work" && cfg.mouse !== "off") await learnMouse();
      if (ob && ob.keystrokeTraining && !ob.keystroke) watchKsBuild();
      // Locked: the passkey before anything else, then any missing enrolment (the server refuses enrolment on a
      // locked account too). Otherwise the person the lock is about could enrol their own typing or mouse for the owner.
      if (lockedAtLoad) { promptLockedAtLoad(ob); return; }
      if (needOnboarding(ob)) await runOnboarding(ob);
    } catch (e) {
      var reason = e && e.message;
      if (reason === "invalid_site_key")
        return guardBlocked(t("Invalid site key “{key}” — it isn't registered on this gateway.", { key: cfg.siteKey }));
      if (reason === "origin_not_allowed")
        return guardBlocked(t("This site key is already in use for another domain — it is not authorized for {origin}.", { origin: location.origin }));
      console.warn("[continuum] bootstrap failed:", reason); setKb("bad", "offline"); updateKsToggle(); updateToggle(); return;
    }
    startGuard();
  }

  // A page opened on a locked account: the passkey prompt first; once it is verified, the missing enrolment and the
  // guard, as on any other load.
  function promptLockedAtLoad(ob) {
    locked = true; setKb("bad", "locked — verify");
    stepUpOnSuccess = async function () {
      try { if (needOnboarding(ob)) await runOnboarding(ob); } catch (e) { console.warn("[continuum] onboarding:", e && e.message); }
      startGuard();
    };
    showModal();
    // The page may wait for onReady to ask for this step-up with callbacks of its own (connect.html and study.html,
    // the extension's verify pages): it gets onReady now, so one verification serves both. Held back until after the
    // passkey, those pages asked for a second one and the extension never heard of the first (2026-11-10).
    ready = true; var cbs = readyCbs; readyCbs = []; cbs.forEach(function (cb) { try { cb(); } catch (e) {} });
  }

  // Public: the host app vouches for its logged-in user with a backend-signed token.
  // Safe to call before or after load; re-establishes the session as that user.
  async function identify(token) {
    identityToken = token || null;
    if (MODE !== "gateway") return;
    if (started) { stopGuard(); closeWiz(); hideModal(); }
    await gatewayFlow();
  }

  async function init() {
    // Always expose the API FIRST, so a Save button's consumer code (attach the
    // risk header, then run its normal action) works regardless. The SDK never
    // intercepts the button — the app's own handler still fires.
    window.Continuum = {
      getRiskToken: function () { return latestRiskToken; },
      riskHeader: function () { return latestRiskToken ? { "X-Continuum-Risk": latestRiskToken } : {}; },
      isLocked: function () { return locked; },
      userId: function () { return userId; },
      identify: identify,
      onReady: function (cb) { if (ready) cb(); else readyCbs.push(cb); },
      // Trigger the ONE passkey step-up modal from anywhere (e.g. a page that runs
      // its own keystroke check). modality ("keystroke"|"mouse") sets the reason;
      // onSuccess fires after a verified passkey. Keeps all passkey UI inside the SDK.
      // onFail (optional) fires on each failed verification attempt, with the error message; the
      // modal stays open for another try (the user-study page reports these as `failed`).
      // Already locked (the SDK's own check got there first): the page's callbacks are kept all the same, so its own
      // state is released by the verification too (the demo's lab page stayed blocked for good without this).
      requireStepUp: function (modality, onSuccess, onFail) {
        if (locked) { stepUpOnSuccess = chain(stepUpOnSuccess, onSuccess); stepUpOnFail = chain(stepUpOnFail, onFail); return; }
        locked = true; stepUpOnSuccess = onSuccess || null; stepUpOnFail = onFail || null; showModal(modality || "keystroke");
      },
      // No contribute(): adaptive samples come only from the popup the user answers (removed 2026-10-05;
      // it let a page's own Save add samples silently).
      // Where the mouse enrolment stands, for a page that explains it (the extension's enrolment page): "pad", "work"
      // (the work session is still to do, 2026-11-29; added and needed count its samples), "use" (the rest is being
      // collected from ordinary use), "confirm" (it waits for the passkey), "training", "enrolled", or "off" (the
      // organisation turned the mouse off for this site: nothing to enrol).
      mouseEnrolment: function () {
        if (cfg.mouse === "off") return { phase: "off", added: null, needed: null };   // the organisation turned it off for this site
        var m = mouseUse && mouseUse.kind === "enrol" ? mouseUse : null;
        var phase = !obState ? null : obState.mouse ? "enrolled" : m && m.building ? "training" : obState.mousePhase || "pad";
        if (phase === "work") return { phase: phase, added: mouseWork.added, needed: mouseWork.needed };
        return { phase: phase, added: m ? m.added : null, needed: m ? m.needed : null };
      },
      // Do mouse samples wait for the passkey (a first enrolment's, or a top-up's tasks)? Asked of the server: a page the
      // user did not move on has heard nothing of a top-up. Resolves to true or false.
      mouseSamplesWaiting: async function () {
        try {
          var s = await reqJson(EP.mouseStatus), d = (s && s.d) || {};
          return d.enrolled ? !!d.topUpOpen && Number(d.topUpAdded) >= Number(d.topUpSamples || 4) : d.phase === "confirm";
        } catch (e) { return false; }
      },
      // Opens the window of the samples that wait for the passkey (or of the model being built, or since 2026-11-29 the
      // work session still to do); onEnrolled fires once the model is built or rebuilt.
      // The mouse off for the site: nothing opens (mouseEnrolment says "off"). The passkey first (a lock), the onboarding
      // on screen, or a window of the enrolment open: it opens once they are over, never over them (2026-11-29: on a page
      // locked at load the work session came up over the passkey prompt, and after it a second flow ended the onboarding's).
      confirmMouseSamples: function (onEnrolled) {
        if (cfg.mouse === "off") return;   // nothing to enrol, so nothing to call back for
        if (typeof onEnrolled === "function") mouseEnrolledCbs.push(onEnrolled);
        if (locked || signedOut || obRunning || endSampleFlow || !started) { mouseOpenPending = true; return; }
        openMouseEnrolment();   // the server is asked where things stand
      },
    };
    // Show the fixed "Continuum GUARD" panel on every page the SDK is on (bottom-right). It is usually there already
    // (drawn when the script ran, below): its words again, now that the Arabic has loaded where it is needed.
    if (!panelEl) buildPanel(); else redraw();
    buildWindows();
    await loadConfig();
    if (MODE === "gateway") {
      // Zero-frontend-code identity: fetch the signed identity from the app's own
      // same-origin endpoint (its session cookie is sent automatically). If the
      // user isn't logged in it 401s and we fall back to defer/anonymous.
      if (cfg.identityUrl && !identityToken) {
        try {
          var t = await fetch(cfg.identityUrl, { credentials: "include" }).then(function (r) { return r.ok ? r.json() : null; });
          if (t && t.token) identityToken = t.token;
        } catch (e) {}
      }
      if (cfg.defer && !identityToken) { setKb("mut", "waiting for sign-in"); setMouseRow("mut", "waiting for sign-in"); updateKsToggle(); updateToggle(); return; }
      await gatewayFlow(); return;
    }
    // Demo mode (same-origin): run the SAME onboarding popup as gateway mode when the
    // logged-in user isn't fully enrolled — so the app needs no enrollment pages.
    try {
      var ob = await fetchOnboardingDemo();
      obState = ob;
      if (ob.keystrokeTraining && !ob.keystroke) watchKsBuild();
      // Locked (the app's session says so): the passkey first, as in gateway mode (2026-11-25). Without it the page opened
      // with no prompt, and its links led to the app's gate, which signed the locked session out.
      if (ob.locked) { promptLockedAtLoad(ob); return; }
      if (needOnboarding(ob)) await runOnboarding(ob);
    } catch (e) { console.warn("[continuum] onboarding:", e.message); }
    startGuard();
  }

  // ---- what the last page of this tab left (2026-11-29, see SS_PANEL and SS_CARRY at the top) ----
  // Read once, when the script runs, and taken out of the tab's storage at once: the next page gets only what this one
  // hands over when it is left (handOver; a page left before its guard started passes on what it was given). Nothing is
  // taken on a page reached from the sign-in page: a sign-out and a sign-in in between end the session they belong to.
  function cameFromSignIn() {
    if (!cfg.loginUrl || !document.referrer) return false;
    try { var a = new URL(document.referrer), b = new URL(cfg.loginUrl, location.href); return a.origin === b.origin && a.pathname === b.pathname; } catch (e) { return false; }
  }
  function readHandOver() {
    var take = function (k) { var o = null; try { o = JSON.parse(sessionStorage.getItem(k) || "null"); sessionStorage.removeItem(k); } catch (e) {} return o; };
    var p = take(SS_PANEL), c = take(SS_CARRY), k = take(SS_KS_CARRY);
    if (cameFromSignIn()) return;
    SNAP = snapshotFrom(p);
    if (SNAP) { lookHold = { lang: SNAP.lang, theme: SNAP.theme }; SNAP_DICT = SNAP.dict; }
    carryIn = carryFrom(c);
    if (carryIn && carryIn.epoch !== boundaryNow()) carryIn = null;
    ksCarryIn = ksCarryFrom(k);
    if (ksCarryIn && ksCarryIn.epoch !== ksBoundaryNow()) ksCarryIn = null;
  }
  readHandOver();
  window.addEventListener("pagehide", handOver);
  window.addEventListener("pageshow", onPageShow);
  // Hidden (which may be the last this page sees): what the next page starts from. Shown again: the typing's ciphertext
  // leaves the tab's storage, which keeps it only for the moment of a navigation.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") handOver();
    else if (document.visibilityState === "visible") { try { sessionStorage.removeItem(SS_KS_CARRY); } catch (e) {} }
  });
  // The panel at once, from the last page of the tab when there is one. It used to be built only once the SDK's scripts
  // had loaded (one more round trip, through the organisation's own server where it serves the SDK, as the demo app does
  // through its sign-in gate) and then faded in over half a second, so it was gone for a moment on every page. A page in
  // Arabic with neither the Arabic words nor the last page's panel to draw from waits for them, as before, rather than
  // show English first.
  if (document.body && ((lookHold ? lookHold.lang : resolveLang(LANG_PREF)) !== "ar" || window.continuumGuardAR || SNAP_DICT)) {
    try { buildPanel(); } catch (e) {
      try { var half = document.getElementById("continuum-guard-host"); if (half) half.remove(); } catch (x) {}
      panelEl = null; shadow = null; rootEl = null;   // init builds it again
    }
  }

  function boot() { ensureDeps().then(function () { if (document.body) init(); else document.addEventListener("DOMContentLoaded", init); }).catch(function (e) { console.warn("[continuum-guard]", e.message); }); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
