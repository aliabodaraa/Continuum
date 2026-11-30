/**
 * Browser port of preprocess_mouse.py — MUST stay byte-compatible so the
 * windows scored live match the windows the model was trained on.
 *
 * Raw event: { t (ms, from evt.timeStamp), x, y, state }
 *   state ∈ "Move" | "Pressed" | "Released" | "Drag"
 * Feature vector F=2: [|dx|, |dy|] in PIXELS per step -- SapiMouse's best raw representation
 * (Antal, Fejer & Buza, IEEE SACI 2021, Table I), adopted by the pre-registered study in
 * artifacts/repr_arch_study (Experiment A). The step filter below is unchanged; window selection
 * still uses the screen-normalised path, which depends only on |dx| and |dy|, so the windows kept
 * are bit-identical to the ones the model was trained and evaluated on.
 */
(function () {
  const SCREEN_SCALE = 1920.0;
  // Gaps above this emit NO motion vector. 2.0s was too permissive: a 1-2s reading pause
  // still produced a row with dt clipped to 1.0 and velocity near zero, a pattern absent from
  // both the enrollment pad and the SapiMouse base (unbroken 1-3 min tasks). Kept in sync
  // with extension/src/features-mouse.js — the two must agree or the SDK and the extension
  // extract different features from identical motion.
  const IDLE_SPLIT_SECONDS = 0.5;
  const WINDOW_SIZE = 50;
  const WINDOW_STRIDE = 10;
  // Minimum movement for a window to be worth scoring (same value as the extension).
  const MIN_WINDOW_PATH = 0.08;

  function eventsToSteps(events) {
    const steps = [];
    let prev = null; // {t, x, y}
    for (const e of events) {
      if (prev === null) {
        prev = { t: e.t, x: e.x, y: e.y };
        continue;
      }
      const dtMs = e.t - prev.t;
      const dt = dtMs / 1000.0;
      if (dt <= 0) {
        prev = { t: e.t, x: e.x, y: e.y };
        continue;
      }
      if (dt > IDLE_SPLIT_SECONDS) {
        prev = { t: e.t, x: e.x, y: e.y };
        continue;
      }
      const dxPx = e.x - prev.x;
      const dyPx = e.y - prev.y;
      const dist = Math.hypot(dxPx, dyPx);
      // A mousemove that did not move the pointer carries no motion. Browsers emit these in
      // bulk while the page SCROLLS — the cursor is stationary but the element beneath it
      // changes — and each one otherwise becomes an all-zero feature row [0,0,0,0,0,dt,0].
      // Enrollment happens in a small pad that never scrolls, so a profile contains none of
      // them, while the live guard runs on real scrolling pages and fills windows with them.
      // Measured in the extension (same defect, same feature code): 52% of every live window
      // was this filler, which pinned scores near 0.28 with almost no variance and caused
      // constant false locks. Clicks are kept even at zero displacement — their timing is
      // real. prev is deliberately NOT advanced, so the next genuine movement measures
      // dx/dy/dt from the last real position and a long stationary spell still falls to the
      // IDLE_SPLIT rule above.
      if (dist === 0 && e.state !== "Pressed" && e.state !== "Released") continue;
      // Pixels, unclipped: the model reads the magnitude of each step. Clicks at zero
      // displacement stay in the stream as [0, 0], exactly as in training.
      steps.push([Math.abs(dxPx), Math.abs(dyPx)]);
      prev = { t: e.t, x: e.x, y: e.y };
    }
    return steps;
  }

  // Total normalised distance travelled across a window — how much the pointer actually moved.
  function windowPathLength(win) {
    let s = 0;
    // Same value as before the representation change: hypot(clip(dx/1920), clip(dy/1920))
    // depends only on |dx| and |dy|.
    for (let i = 0; i < win.length; i++) {
      s += Math.hypot(Math.min(win[i][0] / SCREEN_SCALE, 1), Math.min(win[i][1] / SCREEN_SCALE, 1));
    }
    return s;
  }

  // Steady sweeps (2026-11-30). A window whose steps keep a near-constant size (variability, sd / mean of the step
  // lengths, at most SWEEP_MAX_CV) with few speed bursts (at most SWEEP_MAX_BURSTS steps that peak above 1.5 times the
  // window's median step) is a sweep: the pointer glides with no aim, as when it is shaken to be found after a passkey.
  // No enrolment task holds such movement, so a profile scores it as someone else's: the owner's work-session profile
  // turned down 91% of his own sweep windows and locked him at the start of use and after every passkey (30 Nov; with
  // this rule a replay of that morning keeps none of its nine locks). Sweeps tell little of who moves: under 1% of the
  // impostors' windows are sweeps (the 20 held-out SapiMouse users 0.8%, the 10 Balabit users 0.7%;
  // services/model-api/analysis/phase7/sweep_share.py), against 12% of the owner's ordinary use of 22-24 Nov, which
  // then waits a few seconds longer for a verdict. So, as near-still windows, they are neither scored nor trained on.
  // Kept identical to extension/src/features-mouse.js.
  const SWEEP_MAX_CV = 0.6;
  const SWEEP_MAX_BURSTS = 6;
  function isSteadySweep(win) {
    const n = win.length, mags = new Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) { mags[i] = Math.hypot(win[i][0], win[i][1]); sum += mags[i]; }
    const mean = sum / n;
    if (!(mean > 0)) return false;
    let ss = 0;
    for (let i = 0; i < n; i++) ss += (mags[i] - mean) * (mags[i] - mean);
    if (Math.sqrt(ss / n) / mean > SWEEP_MAX_CV) return false;
    const med = mags.slice().sort((a, b) => a - b)[Math.floor((n - 1) / 2)];
    let bursts = 0;
    for (let i = 1; i < n - 1; i++) if (mags[i] > mags[i - 1] && mags[i] >= mags[i + 1] && mags[i] > med * 1.5) bursts++;
    return bursts <= SWEEP_MAX_BURSTS;
  }

  function stepsToWindows(steps) {
    if (steps.length < WINDOW_SIZE) return [];
    const windows = [];
    for (let s = 0; s + WINDOW_SIZE <= steps.length; s += WINDOW_STRIDE) {
      const win = steps.slice(s, s + WINDOW_SIZE);
      // Skip near-static windows. A window in which the pointer barely moved carries no
      // identity — everyone's "almost still" looks alike — so scoring it only feeds noise
      // into the verdict and drags it toward a false lock. The extension has filtered these
      // since the mouse channel began enforcing; the SDK never did, which is one reason the
      // same model behaves worse here. Steady sweeps are skipped too (isSteadySweep, above).
      // Kept identical to extension/src/features-mouse.js.
      if (windowPathLength(win) >= MIN_WINDOW_PATH && !isSteadySweep(win)) windows.push(win);
    }
    return windows;
  }

  // A lightweight capture helper: attach to an element, collect raw events.
  // Positions are viewport coordinates (clientX/clientY) and times the event's own timestamp, as in the extension.
  // Until 2026-11-08 they were relative to the tracked element's box: for document.documentElement, which the live
  // guard tracks, that box moves with scrolling, so a scroll became one large fake step (300 px of wheel, then a
  // 3 px move, recorded as a 300 px step) that SapiMouse-trained windows never contain. The enrolment pad does not
  // scroll, so its steps are unchanged.
  function createMouseTracker(el) {
    let events = [];
    let down = false;
    function push(x, y, state, e) {
      events.push({ t: e && typeof e.timeStamp === "number" && e.timeStamp > 0 ? e.timeStamp : performance.now(), x, y, state });
    }
    function onMove(e) {
      push(e.clientX, e.clientY, down ? "Drag" : "Move", e);
    }
    function onDown(e) {
      down = true;
      push(e.clientX, e.clientY, "Pressed", e);
    }
    function onUp(e) {
      down = false;
      push(e.clientX, e.clientY, "Released", e);
    }
    el.addEventListener("mousemove", onMove);
    el.addEventListener("mousedown", onDown);
    window.addEventListener("mouseup", onUp);
    return {
      getEvents: () => events.slice(),
      reset: () => {
        events = [];
        down = false;
      },
      eventCount: () => events.length,
      windowCount: () => stepsToWindows(eventsToSteps(events)).length,
      // Stop listening. A recorder that is done must detach, or it keeps collecting the page's movement
      // (guard.js mouseSampleFlow).
      stop: () => {
        el.removeEventListener("mousemove", onMove);
        el.removeEventListener("mousedown", onDown);
        window.removeEventListener("mouseup", onUp);
      },
    };
  }

  window.mouseFeatures = {
    eventsToSteps,
    stepsToWindows,
    isSteadySweep,
    createMouseTracker,
    WINDOW_SIZE,
    WINDOW_STRIDE,
    FEATURES: 2,
    FEATURE_VERSION: "a5-absdxdy-v1",
  };
})();
