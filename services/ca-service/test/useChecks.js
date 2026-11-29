// Synthetic mouse movement for the tests: samples as the enrolment pad sends them, and ordinary use as a page sends it
// with every check (the page's last 60 windows; lib/mouse.js collectUse). No real movement anywhere.
const crypto = require("node:crypto");

function stream(n, seed) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const h = crypto.createHash("sha256").update(`${seed}:${i}`).digest();
    const mag = 2 + (h[0] % 40), a = (h[1] / 255) * (Math.PI / 2);
    out.push([Math.round(mag * Math.cos(a)), Math.round(mag * Math.sin(a))]);
  }
  return out;
}
const windowsOf = (steps) => { const w = []; for (let s = 0; s + 50 <= steps.length; s += 10) w.push(steps.slice(s, s + 50)); return w; };
// one pad sample: 55 windows of 50 steps at stride 10
const sample = (seed) => windowsOf(stream(590, seed));
// `count` checks of one page as its user moves on: check k carries windows [k * step, k * step + 60) of one recording,
// so each check repeats most of the one before it.
function useChecks(seed, count, step = 20) {
  const w = windowsOf(stream(50 + 10 * (59 + step * count), seed));
  return Array.from({ length: count }, (_, k) => w.slice(k * step, k * step + 60));
}
// The distinct windows a list of checks carries, in the order they arrive, cut into samples of 55. `seen`: windows
// that are not taken.
function samplesOf(checks, seen = new Set()) {
  const all = [];
  for (const c of checks) for (const w of c) { const k = JSON.stringify(w); if (!seen.has(k)) { seen.add(k); all.push(w); } }
  const out = [];
  for (let i = 0; i + 55 <= all.length; i += 55) out.push(all.slice(i, i + 55));
  return { samples: out, distinct: all.length };
}
// What the service collects from one client's checks (lib/mouse.js collectUse): the first check is only remembered (it
// carries movement from before the collection started), then the distinct windows of the others that it did not carry.
const collected = (checks) => samplesOf(checks.slice(1), new Set((checks[0] || []).map((w) => JSON.stringify(w))));
// Checks for a whole collection: the first, remembered, then 11 with 20 new windows each, 220 in all (four samples).
const FULL = 12;

module.exports = { stream, windowsOf, sample, useChecks, samplesOf, collected, FULL };
