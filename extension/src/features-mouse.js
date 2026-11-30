// features-mouse.js — mouse feature builder for the extension. Byte-compatible port of
// sdk/js/mouse-features.js (itself a port of preprocess_mouse.py): the windows built here
// MUST match the windows the mouse base model was trained on.
//
// Raw event: { t (ms), x, y, state }  with state ∈ "Move" | "Pressed" | "Released" | "Drag"
// Feature vector F=2: [|dx|, |dy|] in PIXELS per step -- SapiMouse's best raw representation
// (Antal, Fejer & Buza, IEEE SACI 2021, Table I), adopted by the pre-registered study in
// artifacts/repr_arch_study (Experiment A). The step filter below is unchanged; window selection
// still uses the screen-normalised path, which depends only on |dx| and |dy|, so the windows kept
// are bit-identical to the ones the model was trained and evaluated on.
(function () {
  var SCREEN_SCALE = 1920.0;
  // Gaps above this emit NO motion vector — the pointer was parked, not moving. 2.0s was too
  // permissive: every 1-2s reading pause still produced a row, with dt clipped to 1.0 and
  // velocity near zero. Enrollment (continuous clicking) contains almost no such rows, and
  // neither does the SapiMouse base (unbroken 1-3 min tasks), so live browsing — move, read,
  // move — fed the head a pattern it had never seen. Measured live during real browsing:
  // windows scored 0.25-0.51 (mean ~0.30) against 0.61 for continuous movement in the
  // diagnostic, which is what drives the sustained vote to a false lock.
  // 0.5s removes every such row while costing ~1% of windows (simulated browsing: 184 -> 182),
  // because the stream is NOT broken here — prev is reset and the run continues, so windows
  // simply splice across the pause instead of recording it.
  var IDLE_SPLIT_SECONDS = 0.5;
  var WINDOW_SIZE = 50;
  var WINDOW_STRIDE = 10;
  // Minimum cursor path a window must cover to be scored/trained. The mouse base model is a
  // cursor-TRAJECTORY biometric (SapiMouse) — it only makes sense on windows of real movement.
  // Natural browsing is scroll-dominated with the cursor near-static, producing near-zero-path
  // windows that are out-of-distribution and make the verdict noisy. Grounded in real SapiMouse
  // active windows (path p5=0.10, median 0.41): 0.08 keeps ~98% of genuine movement while
  // dropping idle/scroll-reading windows (still cursor ≈ 0.02, ±3px drift ≈ 0.06).
  var MIN_WINDOW_PATH = 0.08;

  // steps[i] = [|dx|, |dy|] in pixels; path = summed step length in screen widths (1920 px).
  function windowPathLength(win) {
    var s = 0;
    // Same value as before the representation change: hypot(clip(dx/1920), clip(dy/1920))
    // depends only on |dx| and |dy|.
    for (var i = 0; i < win.length; i++) {
      s += Math.hypot(Math.min(win[i][0] / SCREEN_SCALE, 1), Math.min(win[i][1] / SCREEN_SCALE, 1));
    }
    return s;
  }

  function eventsToSteps(events) {
    var steps = [];
    var prev = null;
    for (var i = 0; i < events.length; i++) {
      var e = events[i];
      if (prev === null) { prev = { t: e.t, x: e.x, y: e.y }; continue; }
      var dtMs = e.t - prev.t;
      var dt = dtMs / 1000.0;
      if (dt <= 0) { prev = { t: e.t, x: e.x, y: e.y }; continue; }
      if (dt > IDLE_SPLIT_SECONDS) { prev = { t: e.t, x: e.x, y: e.y }; continue; }
      var dxPx = e.x - prev.x;
      var dyPx = e.y - prev.y;
      var dist = Math.hypot(dxPx, dyPx);
      // A mousemove that did not actually move the pointer carries no motion. Chrome emits
      // these in bulk while the page SCROLLS — the cursor is stationary but the element under
      // it changes — and each one used to become an all-zero feature row [0,0,0,0,0,dt,0].
      // Real browsing is full of scrolling, while the enrollment page and the diagnostic page
      // never scroll, so live windows filled with a pattern the model had never been trained
      // on: measured at 52% of all rows inside a window during simulated browsing, versus 0%
      // on either training surface. That is what pinned live scores near 0.28 with almost no
      // variance while the same model scored 0.61 in the diagnostic. Clicks are kept even at
      // zero displacement, since their timing is real. prev is deliberately NOT advanced, so
      // the next genuine movement measures dx/dy/dt from the last real position — a long
      // stationary spell then falls to the IDLE_SPLIT rule above, as it should.
      if (dist === 0 && e.state !== "Pressed" && e.state !== "Released") continue;
      // Pixels, unclipped: the model reads the magnitude of each step. Clicks at zero
      // displacement stay in the stream as [0, 0], exactly as in training.
      steps.push([Math.abs(dxPx), Math.abs(dyPx)]);
      prev = { t: e.t, x: e.x, y: e.y };
    }
    return steps;
  }

  // Steady sweeps (2026-11-30): a window of near-constant step size (sd / mean of the step lengths at most SWEEP_MAX_CV)
  // with few speed bursts (at most SWEEP_MAX_BURSTS steps above 1.5 times the window's median step) is the pointer
  // gliding with no aim, as when it is shaken to be found after a passkey. No enrolment task holds it, so a profile
  // scores it as someone else's (the owner's turned down 91% of his own and locked him after every passkey, 30 Nov),
  // and it says little of who moves (under 1% of the SapiMouse and Balabit impostors' windows;
  // services/model-api/analysis/phase7/sweep_share.py). Neither scored nor trained on. Kept identical to
  // sdk/js/mouse-features.js.
  var SWEEP_MAX_CV = 0.6;
  var SWEEP_MAX_BURSTS = 6;
  function isSteadySweep(win) {
    var n = win.length, mags = new Array(n), sum = 0, i;
    for (i = 0; i < n; i++) { mags[i] = Math.hypot(win[i][0], win[i][1]); sum += mags[i]; }
    var mean = sum / n;
    if (!(mean > 0)) return false;
    var ss = 0;
    for (i = 0; i < n; i++) ss += (mags[i] - mean) * (mags[i] - mean);
    if (Math.sqrt(ss / n) / mean > SWEEP_MAX_CV) return false;
    var med = mags.slice().sort(function (a, b) { return a - b; })[Math.floor((n - 1) / 2)], bursts = 0;
    for (i = 1; i < n - 1; i++) if (mags[i] > mags[i - 1] && mags[i] >= mags[i + 1] && mags[i] > med * 1.5) bursts++;
    return bursts <= SWEEP_MAX_BURSTS;
  }

  function stepsToWindows(steps) {
    if (steps.length < WINDOW_SIZE) return [];
    var windows = [];
    for (var s = 0; s + WINDOW_SIZE <= steps.length; s += WINDOW_STRIDE) {
      var win = steps.slice(s, s + WINDOW_SIZE);
      // skip near-static (idle/scroll) windows, and steady sweeps (isSteadySweep, above)
      if (windowPathLength(win) >= MIN_WINDOW_PATH && !isSteadySweep(win)) windows.push(win);
    }
    return windows;
  }

  // Windows saved by the retired 7-feature extractor stored dx and dy as pixels / 1920 (clipped
  // to +-1), so |dx| and |dy| in pixels come back exactly as |col| * 1920 -- the same conversion
  // ca-service's migration uses, verified against the training pipeline. Current windows pass
  // through unchanged.
  function fromRetired7(windows) {
    if (!Array.isArray(windows) || !windows.length || !windows[0][0] || windows[0][0].length !== 7) return windows;
    return windows.map(function (w) {
      return w.map(function (r) { return [Math.abs(r[0]) * SCREEN_SCALE, Math.abs(r[1]) * SCREEN_SCALE]; });
    });
  }

  globalThis.ContinuumMouseFeatures = {
    eventsToSteps: eventsToSteps,
    stepsToWindows: stepsToWindows,
    isSteadySweep: isSteadySweep,
    fromRetired7: fromRetired7,
    WINDOW_SIZE: WINDOW_SIZE,
    WINDOW_STRIDE: WINDOW_STRIDE,
    FEATURES: 2,
    FEATURE_VERSION: "a5-absdxdy-v1",
  };
})();
if (typeof module !== "undefined" && module.exports) module.exports = globalThis.ContinuumMouseFeatures;
