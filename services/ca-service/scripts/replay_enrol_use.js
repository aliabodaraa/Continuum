// Does the product code build the profile the comparison measured? (2026-11-27)
//
// The comparison fixed in COORDINATION.md before it ran (services/model-api/analysis/phase7/run_onesit.py) measured a
// mouse profile of four pad samples and four samples of ordinary use (arm PU_d: the owner's last four pad samples of
// 27 Nov, then the first 220 distinct windows of his checks of day d). This script feeds the same data through
// lib/mouse.js as the live service would receive it: the four pad samples to enrollMouse, then his checks of day d, in
// order, to checkMouse (which collects their windows while no model exists), then confirmTopUp and retrainMouse with the
// real model service. It prints whether the samples are the windows the collection's rule gives, in the same order, and
// both thresholds.
// On 2026-11-27 both days matched the comparison to the last digit (0.3392874452402928 and 0.36009241800281944). Since
// 2026-11-29 a collection only remembers each client's first check (it carries movement from before), and takes the
// windows at a pace (one sample's worth in MOUSE_USE_MINUTES_PER_SAMPLE minutes, 3 by default; 0 = none), so the
// samples are the windows this script works out from that rule and the checks' own times: it checks those exactly, and
// prints the threshold beside the comparison's, which no longer has to be equal. It fails only when the windows differ.
//
// It reads the owner's private exports (never in the repository) and prints numbers only, no movement. Run it in a
// throwaway container of the ca-service image, beside a throwaway container of the model service:
//   docker network create replay
//   docker run -d --rm --name replay-model --network replay -m 4g continuum/model-api:local
//   (wait for http://replay-model:5000/health)
//   cd services/ca-service && tar -cf - --exclude=node_modules . | MSYS_NO_PATHCONV=1 docker run --rm -i -m 2g --network replay \
//     -v "<private exports>:/data:ro" -v "<repo>/artifacts:/repo/artifacts:ro" -e MODEL_API_URL=http://replay-model:5000 -e LOG_FORMAT= \
//     continuum/ca-service:local sh -c 'mkdir -p /tmp/w && cd /tmp/w && tar -xf - && ln -s /app/node_modules node_modules && node scripts/replay_enrol_use.js 2026-11-23'
// Arguments: the day (2026-11-23 or 2026-11-24). Paths can be changed with REPLAY_DATA and REPLAY_ARTIFACTS.
const fs = require("fs");
const path = require("path");
process.env.STORAGE = "sqlite";
// It replays the collection from ordinary use, which since 2026-11-29 runs only with MOUSE_ENROL_FROM=use (the second
// half of an enrolment comes from a work session otherwise, lib/mouse.js).
process.env.MOUSE_ENROL_FROM = "use";
const DAY = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(DAY || "")) { console.error("usage: node scripts/replay_enrol_use.js <day, e.g. 2026-11-23>"); process.exit(2); }
process.env.DB_PATH = path.join(require("os").tmpdir(), `replay-enrol-use-${DAY}-${process.pid}.db`);
const mouse = require("../lib/mouse");
const db = require("../db");
const DATA = process.env.REPLAY_DATA || "/data", ARTIFACTS = process.env.REPLAY_ARTIFACTS || "/repo/artifacts";
const USER = 990000 + Number(DAY.slice(-2));   // a made-up user of the throwaway database

(async () => {
  const old = JSON.parse(fs.readFileSync(path.join(DATA, "owner_mouse_2026-11-24.json"), "utf8"));
  const today = JSON.parse(fs.readFileSync(path.join(DATA, "owner_mouse_2026-11-27.json"), "utf8"));
  const ref = JSON.parse(fs.readFileSync(path.join(ARTIFACTS, "phase7", "onesit_result.json"), "utf8")).thresholds["PU_" + DAY];
  if (!Number.isFinite(ref)) throw new Error(`no PU_${DAY} arm in onesit_result.json`);
  const pad = today.samples.filter((s) => [306, 307, 308, 309].includes(Number(s.id))).sort((a, b) => a.id - b.id);
  for (const s of pad) {
    const r = await mouse.enrollMouse(USER, s.windows);
    if (r.status !== 202) throw new Error("a pad sample was refused: " + JSON.stringify(r.body).slice(0, 200));
  }
  const checks = old.checks.filter((c) => String(c.checked_at).startsWith(DAY)).sort((a, b) => a.decision_id - b.decision_id);
  const timeOf = (c) => Date.parse(String(c.checked_at).replace(" ", "T") + "Z");
  // The collection's rule, worked out here on its own: the first check of the day only remembered; of each later check
  // the windows not seen before, in order, of which the newest the pace allows are taken (since 2026-11-29: a bucket of
  // 20 at most that fills with 55 windows in PACE minutes, by the checks' own times); the first 220 taken are the four
  // samples. (The comparison took the first 220 distinct windows of all the day's checks.)
  const PACE = (() => { const v = process.env.MOUSE_USE_MINUTES_PER_SAMPLE; return v === undefined || v === "" ? 3 : Math.max(0, Number(v) || 0); })();
  const seen = new Set(checks.length ? checks[0].windows.map((w) => JSON.stringify(w)) : []), first = [];
  let tokens = null, lastAt = null;
  for (const c of checks.slice(1)) {
    const novel = [];
    for (const w of c.windows) { const k = JSON.stringify(w); if (!seen.has(k)) { seen.add(k); novel.push(k); } }
    if (!novel.length) continue;
    let allow = novel.length;
    if (PACE > 0) {
      const t = timeOf(c);
      if (tokens === null) { tokens = 20; lastAt = t; }
      tokens = Math.min(20, tokens + Math.max(0, t - lastAt) * (55 / (PACE * 60000)));
      allow = Math.min(novel.length, Math.floor(tokens));
      tokens -= allow; lastAt = t;
    }
    for (const k of novel.slice(novel.length - allow)) if (first.length < 220) first.push(k);
  }
  // The checks reach the product code at their own times (Date.now as each was made), so its pace runs on them too.
  const realNow = Date.now;
  let n = 0, last = null;
  try {
    for (const c of checks) {
      n += 1;
      const t = timeOf(c);
      Date.now = () => t;
      last = await mouse.checkMouse(USER, c.windows);
      if (last.status !== 200) throw new Error("a check was answered " + last.status + " " + JSON.stringify(last.body).slice(0, 200));
      if (last.body.phase === "confirm") break;
    }
  } finally { Date.now = realNow; }
  const waiting = await db.all("SELECT windows FROM mouse_topup_samples WHERE user_id = ? ORDER BY id", USER);
  const got = waiting.flatMap((r) => JSON.parse(r.windows).map((w) => JSON.stringify(w)));
  const putAside = (await db.get("SELECT COUNT(*) AS n FROM mouse_use_windows WHERE user_id = ? AND used = 1", USER)).n - got.length;
  const remembered = (await db.get("SELECT COUNT(*) AS n FROM mouse_use_windows WHERE user_id = ? AND used = 2", USER)).n;
  const same = got.length === first.length && got.every((k, i) => k === first[i]);
  const skipped = (await db.get("SELECT COUNT(*) AS n FROM mouse_use_windows WHERE user_id = ? AND used = 3", USER)).n;
  const span = n > 1 ? (timeOf(checks[n - 1]) - timeOf(checks[1])) / 60000 : 0;
  console.log(`${DAY}: ${n} of ${checks.length} checks (${span.toFixed(1)} min from the second to the last) gave ${waiting.length} samples (phase ${last.body.phase}); `
    + `pace ${PACE} min per sample; windows of the first check only remembered: ${remembered}; left out by the pace: ${skipped}; `
    + `put aside by the checks of a sample: ${putAside}; the 220 windows the rule gives, in the same order: ${same}`);
  const c = await mouse.confirmTopUp(USER);
  if (c.status !== 202) throw new Error("the confirmation was answered " + c.status + " " + JSON.stringify(c.body));
  const t = await mouse.retrainMouse(USER);
  if (t.status !== 200) throw new Error("the training was answered " + t.status + " " + JSON.stringify(t.body).slice(0, 300));
  console.log(`${DAY}: threshold from the product code ${t.body.threshold}, from the comparison ${ref} (its samples began with the first check), difference ${(t.body.threshold - ref).toFixed(4)}; windows used ${t.body.windowsUsed}`);
  await db.close();
  try { fs.rmSync(process.env.DB_PATH, { force: true }); } catch (e) { /* the system cleans its temp folder */ }
  if (!same) process.exit(1);
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
