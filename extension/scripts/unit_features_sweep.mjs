// Steady sweeps (2026-11-30): the SDK's recorder (sdk/js/mouse-features.js) and the extension's
// (extension/src/features-mouse.js) leave the same windows unscored. A window of near-constant step size (sd / mean of
// its step lengths at most 0.6) with at most 6 speed bursts is a sweep; near-still windows stay skipped as before.
//   1. a window of constant steps is a sweep: both skip it
//   2. a window of aimed hops (speed rising and falling, stops between) is kept by both
//   3. the burst limit: six spikes on a steady glide are a sweep, seven are not
//   4. the variability limit: a linear ramp of step sizes (cv about 0.57) is a sweep, a quadratic one (cv about 0.9) is not
//   5. near-still windows are still skipped (path under 0.08 screen widths)
//   6. on 300 random streams of aimed hops, sweeps, pauses and clicks, both files give the same steps and the same windows,
//      and sweeps are among the windows left out
//   node extension/scripts/unit_features_sweep.mjs
import fs from "node:fs"; import path from "node:path"; import vm from "node:vm"; import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let bad = 0;
const ok = (n, c, d) => { console.log((c ? "  PASS  " : "  FAIL  ") + n + (d ? " — " + d : "")); if (!c) bad++; };
function load(file, get) {
  const ctx = { window: {}, Math, Array, Number, JSON, Object, console, performance: { now: () => 0 } };
  ctx.globalThis = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), ctx, { filename: file });
  return get(ctx);
}
const sdk = load("sdk/js/mouse-features.js", (c) => c.window.mouseFeatures);
const ext = load("extension/src/features-mouse.js", (c) => c.ContinuumMouseFeatures);
ok("both files load and export isSteadySweep", !!sdk && !!ext && typeof sdk.isSteadySweep === "function" && typeof ext.isSteadySweep === "function");

const cvOf = (w) => { const m = w.map(([a, b]) => Math.hypot(a, b)), mean = m.reduce((s, x) => s + x, 0) / m.length; return Math.sqrt(m.reduce((s, x) => s + (x - mean) ** 2, 0) / m.length) / mean; };
const both = (w) => [sdk.isSteadySweep(w), ext.isSteadySweep(w)];
const windowsOf = (lib, steps) => JSON.stringify(lib.stepsToWindows(steps));

// 1. constant steps
const constant = Array.from({ length: 50 }, () => [6, 1]);
ok("1. constant steps are a sweep for both, and neither keeps the window", both(constant).every(Boolean) && sdk.stepsToWindows(constant).length === 0 && ext.stepsToWindows(constant).length === 0,
  `cv ${cvOf(constant).toFixed(2)}`);
// 2. aimed hops
const hop = [1, 3, 8, 14, 19, 20, 15, 9, 4, 1];
const aimed = [].concat(...Array.from({ length: 5 }, () => hop)).map((m) => [m * 0.8, m * 0.6]);
ok("2. aimed hops are not a sweep, and both keep the window", both(aimed).every((x) => !x) && sdk.stepsToWindows(aimed).length === 1 && ext.stepsToWindows(aimed).length === 1,
  `cv ${cvOf(aimed).toFixed(2)}`);
// 3. the burst limit
const spiky = (k) => { const m = Array(50).fill(5); for (let j = 0; j < k; j++) m[3 + j * 7] = 12; return m.map((x) => [x, 0]); };
ok("3. six spikes on a steady glide are a sweep, seven are not (both)", both(spiky(6)).every(Boolean) && both(spiky(7)).every((x) => !x),
  `cv ${cvOf(spiky(6)).toFixed(2)} / ${cvOf(spiky(7)).toFixed(2)}`);
// 4. the variability limit
const lin = Array.from({ length: 50 }, (_, i) => [i + 1, 0]), quad = Array.from({ length: 50 }, (_, i) => [(i + 1) * (i + 1) / 10, 0]);
ok("4. a linear ramp (cv under 0.6) is a sweep, a quadratic one (cv over 0.6) is not (both)", cvOf(lin) <= 0.6 && cvOf(quad) > 0.6 && both(lin).every(Boolean) && both(quad).every((x) => !x),
  `cv ${cvOf(lin).toFixed(2)} / ${cvOf(quad).toFixed(2)}`);
// 5. near-still
const still = Array.from({ length: 50 }, (_, i) => [i % 3 === 0 ? 1 : 0, i % 4 === 0 ? 1 : 0]);
ok("5. a near-still window is still skipped by both", sdk.stepsToWindows(still).length === 0 && ext.stepsToWindows(still).length === 0);

// 6. random streams through eventsToSteps and stepsToWindows
let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
function stream() {
  const ev = []; let t = 1000, x = 400, y = 300;
  const push = (state) => ev.push({ t, x: Math.round(x), y: Math.round(y), state });
  for (let k = 0; k < 40; k++) {
    const kind = rnd();
    if (kind < 0.45) {                       // an aimed hop: bell-shaped speed, then a click
      const n = 8 + Math.floor(rnd() * 20), dist = 60 + rnd() * 600, a = rnd() * 2 * Math.PI;
      for (let i = 1; i <= n; i++) { const u = i / n, f = u * u * u * (10 - 15 * u + 6 * u * u), g = (i - 1) / n, f0 = g * g * g * (10 - 15 * g + 6 * g * g);
        x += Math.cos(a) * dist * (f - f0); y += Math.sin(a) * dist * (f - f0); t += 7; push("Move"); }
      t += 60; push("Pressed"); t += 80; push("Released");
    } else if (kind < 0.75) {                // a sweep: steady speed back and forth
      const n = 40 + Math.floor(rnd() * 120), v = 3 + rnd() * 8, dir = rnd() < 0.5 ? 1 : -1;
      for (let i = 0; i < n; i++) { x += dir * v * (i % 60 < 30 ? 1 : -1); y += (rnd() - 0.5); t += 7; push("Move"); }
    } else if (kind < 0.9) { t += 300 + rnd() * 900; push("Move"); }   // a pause (over 0.5 s splits the stream)
    else { for (let i = 0; i < 15; i++) { x += (rnd() - 0.5) * 2; y += (rnd() - 0.5) * 2; t += 9; push("Move"); } }   // jitter
  }
  return ev;
}
let sameSteps = 0, sameWins = 0, swept = 0, total = 0;
for (let r = 0; r < 300; r++) {
  const ev = stream(), s1 = sdk.eventsToSteps(ev), s2 = ext.eventsToSteps(ev);
  if (JSON.stringify(s1) === JSON.stringify(s2)) sameSteps++;
  if (windowsOf(sdk, s1) === windowsOf(ext, s1)) sameWins++;
  for (let s = 0; s + 50 <= s1.length; s += 10) { total++; if (sdk.isSteadySweep(s1.slice(s, s + 50))) swept++; }
}
ok("6. on 300 random streams both files give the same steps and the same windows", sameSteps === 300 && sameWins === 300, `steps ${sameSteps}/300, windows ${sameWins}/300`);
ok("…and sweeps are among the windows left out", swept > 0 && swept < total, `${swept} of ${total} windows are sweeps`);

console.log(bad ? `\n${bad} check(s) FAILED` : "\nall checks passed");
process.exit(bad ? 1 : 0);
