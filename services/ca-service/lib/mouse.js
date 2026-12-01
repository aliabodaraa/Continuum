// Mouse-dynamics decision logic for the CA service. Mirrors the keystroke path:
// accumulate enrollment windows across sessions, fine-tune a per-user model from
// the SapiMouse base (transfer learning) via the model-api, and score live
// windows with a Lu-style packet vote. The per-SESSION strike debounce and the
// passkey step-up stay in the demo (they are session/policy concerns).
const crypto = require("crypto");
const db = require("../db");
const studyLog = require("./studyLog");

// Model storage (base model, scaler, negatives, per-user save paths) is OWNED
// by the model-api: we send `modality: "mouse"` and it derives everything.
// The hop itself is authenticated + deadline-bounded — see lib/modelClient.js.
const { postModelApi } = require("./modelClient");
const decisionState = require("./decisionState");
const trainingQueue = require("./trainingQueue");
const lock = require("./lock");
const { userTx } = require("./userTx");

const RECENT_WINDOW_COUNT = 6;

// ---- Representation -- pre-registered study, continuum/artifacts/repr_arch_study ----
// Base paper: SapiMouse (Antal, Fejer & Buza, IEEE SACI 2021). Each step is [|dx|, |dy|] in
// pixels (its best raw representation, Table I); 50-step windows, stride 10. MUST match
// sdk/js/mouse-features.js and extension/src/features-mouse.js (verified bit-identical to the
// training pipeline on 1,145,000 values).
const MOUSE_WINDOW_SIZE = 50;
const WINDOW_STRIDE = 10;
const MOUSE_FEATURES = 2;
const MOUSE_FEATURE_VERSION = "a5-absdxdy-v1";

// ---- Enrolment and decision: F2 since 2026-09-26 (T3.4); S1 from 2026-09-23 ----
// Enrolment = 440 windows, 8 samples of 55 (~2 min of movement). It ACCUMULATES over sessions: a
// session is stored once it passes the per-session gate, and a model is owed once the total reaches
// 440. The profile is always built from the user's LATEST 440 windows, the amount the lockbox
// evaluated (previously 330, trained on up to 1200).
// Model, F2 (protocol L): the deployed network stays frozen; model-api embeds the windows and fits a
// per-user logistic head against cohort windows (train_user_f2_payload). No per-user network is
// trained. On the untouched Bogazici users F2 was non-inferior to S1 (per-user AUC of 33-window
// decisions +0.0203 [+0.0039, +0.0376]) and better on pooled EER (-7.76 points [-10.93, -3.19]); on
// the development users no difference was detected (-0.0019 [-0.0162, +0.0127]). At this rule on
// Bogazici it prompted more than S1 (median +0.43 per minute of movement) while catching more
// impostor runs (+19 points): RUN_LOG, docs/recovery/RESULTS_L_stageC.md.
// Threshold = the 20th percentile of the user's LEAVE-ONE-SAMPLE-OUT scores: for each sample, a
// head fitted without it scores it. A window is "low" below the threshold; the session is suspicious
// when VOTE_K of the last VOTE_N windows are low (~17 s of movement). The rule is S1's, as tested.
// S1 (AMENDMENT_J1.md §2, a disclosed deviation from the P6 verdict) used the same threshold and vote
// on nine fine-tuned networks per user; on the untouched first lockbox it caught 95.0% of 40-s
// impostor runs against 77.1% for the in-sample 1st-percentile rule before it, whose threshold
// collapsed to 0.009-0.054 for some users (TODO §7). MOUSE_HEAD_SCHEME = "s1" restores it.
// The browser extension trains a different model and uses its own measured point (Experiment I:
// mean of the last 60 windows below the 2nd percentile); it is unchanged.
const MIN_ENROLL_WINDOWS = 440;
const MIN_SESSION_WINDOWS = 55;      // ~16 s; shorter submissions are not stored
// The unit users see: one SAMPLE = MIN_SESSION_WINDOWS windows (~16 s of movement), and a profile
// needs SAMPLES_REQUIRED of them (8 x 55 = 440), shown as "sample 2 of 8" like the typing channel.
// It is also the unit the leave-one-sample-out folds hold out.
const SAMPLE_WINDOWS = MIN_SESSION_WINDOWS;
const SAMPLES_REQUIRED = Math.ceil(MIN_ENROLL_WINDOWS / SAMPLE_WINDOWS);
// Spread (interquartile range) of step sizes in the submission, px. Real SapiMouse batches of
// 55 windows: 1st percentile 7.1 px, 5th 9.8 px. Constant-speed or jittering motion scores ~0.
// Replaces the old click gate: the model no longer reads clicks.
const MIN_STEP_IQR_PX = 5;
// A sample must be movement that is not on file already. On 2026-09-19 the SDK recorded the same movement twice
// (two sample flows ran at once) and both copies were stored. Inside a profile a copy finds its twin in training,
// so its leave-one-sample-out scores come out too high and so does the threshold: the owner's went from 0.262
// to 0.303. Two samples are compared by the runs of REPEAT_RUN consecutive steps they share. Independent
// SapiMouse samples share none (80 base users, 1,214 samples: 0 of 12,111 pairs), the pieces either side of a cut
// in one recording share at most 3.7% (their boundary windows overlap), and the owner's copies shared 81% and 98%.
// The limit is the typing popup's (lib/adaptive.js OVERLAP_LIMIT).
const REPEAT_RUN = 20;
const REPEAT_LIMIT = 0.05;
// Learning from real use, stage 1 (lib/mouseUse.js): the windows of every scored check of the users listed here (by the
// operator, never by a client) are kept for the offline evaluation of stage 2. Never trained on; deleted after it.
const LIVE_CAPTURE_USERS = new Set(String(process.env.MOUSE_LIVE_CAPTURE_USERS || "").split(",").map((s) => s.trim()).filter(Boolean));

const THRESHOLD_PERCENTILE = 20;
const THRESHOLD_SOURCE = "leave-one-sample-out";
const VOTE_N = 60;
const VOTE_K = 33;
// The model the threshold and vote run on: "f2" (frozen network + per-user head) or "s1" (per-user
// fine-tuned networks). "f2s" (the same head fitted on the user's windows at five movement sizes, model-api
// train_user_f2_payload) is built and validated but NOT adopted: under the rule pre-registered on 30 Nov 2026
// (COORDINATION.md) it removed the size effect (FRR at twice the movement 11.7% against F2's 65.0%) but let in more
// impostors (FAR 17.6% against 9.3%, limit 14.3%; services/model-api/analysis/phase7/run_f2s.py,
// artifacts/phase7/f2s_result.txt). A second pre-registered test with the sizes 0.71 to 1.41 only (F2S-N,
// f2s_n_result.txt) was not adopted either: with impostors rescaled to the user's step it let in 14.5% against F2's
// 12.5%. Changing this constant changes MOUSE_DECISION_VERSION, and every profile is then
// rebuilt from its stored samples (checkMouse / mouseStatus queue it; scripts/retrain_mouse_profiles.js does all).
const MOUSE_HEAD_SCHEME = "f2";
// The frozen network the heads are trained on: "sm" = the FCN trained with SapiMouse's own settings
// (adopted 2026-10-22, docs/recovery/RESULTS_FS.md). A head trained on another network's embedding
// does not fit this one, so the network is part of the version below.
const MOUSE_NETWORK = "sm";
// The threshold rule. "p20": the 20th percentile of the leave-one-sample-out scores, alone (F2 from 2026-09-26).
// "min80": the LOWER of that and the head's 80th percentile on the cohort rows of other people it never trained on
// (model-api's cohortLevel80, F2 only), so a threshold can come down to where about 20% of other people's windows score
// above it, never go up. The leave-one-sample-out threshold measures the user against his own held-out samples, and the
// samples of one sitting are near copies of each other: the owner's profile of 1 Dec 2026 (eight samples of one
// morning) had 0.77 and turned down a check whose median score was 0.63. MIN80 was pre-registered on 1 Dec 2026
// (COORDINATION.md) and measured on the paper's protocol (services/model-api/analysis/phase7/run_f2s.py --arm min80,
// artifacts/phase7/min80_result.txt): it did NOT meet its rule's criterion. FAR rose from 9.3% to 15.7% (the limit was
// 11.3%), while FRR fell from 10.0% to 8.3% and, at twice the movement, from 65.0% to 36.7%; 14 of 19 thresholds came
// down. The owner adopted it on 1 Dec 2026 as a product decision, knowing that cost (about one impostor decision in six
// accepted, against one in eleven). An answer without cohortLevel80 (a model service from before it, or S1) keeps the
// p20 (profileThreshold).
const THRESHOLD_RULE = "min80";
// Stored with every profile ("f2-sm-loso-p20-min80-33of60"). A profile built under another model, network or
// rule (S1's networks, the earlier network, the old in-sample threshold with 30 of 60, the p20 alone) is rebuilt
// from its stored samples, never scored against this one.
const MOUSE_DECISION_VERSION = `${MOUSE_HEAD_SCHEME}-${MOUSE_NETWORK}-loso-p${THRESHOLD_PERCENTILE}` +
  `${THRESHOLD_RULE === "min80" ? "-min80" : ""}-${VOTE_K}of${VOTE_N}`;
// Kept under the old names for callers that report them (SDK panel, gateway).
const MOUSE_SUSTAIN_WINDOW = VOTE_N;
const MOUSE_SUSTAIN_LOW = VOTE_K;

function validWindows(windows) {
  return (
    Array.isArray(windows) &&
    windows.length > 0 &&
    Array.isArray(windows[0]) &&
    windows[0].length === 50 &&
    Array.isArray(windows[0][0]) &&
    windows[0][0].length === MOUSE_FEATURES
  );
}

// A 7-column window is the retired representation: an out-of-date client, not bad data.
function staleClientWindows(windows) {
  return (
    Array.isArray(windows) && windows.length > 0 && Array.isArray(windows[0]) &&
    Array.isArray(windows[0][0]) && windows[0][0].length === 7
  );
}

// Reconstruct the submission's step stream from its overlapping windows (the first window in
// full, then only the new tail of each later one) and return the interquartile range of the
// step sizes. Genuine pointing varies a lot in step size; scripted or jittering motion does not.
function stepSpreadPx(windows) {
  if (!windows.length) return 0;
  const steps = windows[0].concat(...windows.slice(1).map((w) => w.slice(-WINDOW_STRIDE)));
  const mags = steps.map((r) => Math.hypot(r[0], r[1])).sort((a, b) => a - b);
  const q = (p) => mags[Math.min(mags.length - 1, Math.floor(p * (mags.length - 1)))];
  return q(0.75) - q(0.25);
}

// Every run of REPEAT_RUN consecutive steps in a sample, taken inside each window, so a window skipped by the
// client's path filter cannot join steps that were never consecutive.
function stepRuns(windows) {
  const runs = new Set();
  for (const w of windows) for (let i = 0; i + REPEAT_RUN <= w.length; i++) runs.add(JSON.stringify(w.slice(i, i + REPEAT_RUN)));
  return runs;
}
// The share of a sample's runs that also occur in another sample.
function repeatShare(runs, otherRuns) {
  if (!runs.size) return 0;
  let n = 0;
  for (const r of runs) if (otherRuns.has(r)) n += 1;
  return n / runs.size;
}
// Which stored samples repeat a newer one (scripts/dedup_mouse_samples.js, the cleanup of 2026-10-24). Newest first:
// a sample is kept unless more than REPEAT_LIMIT of its runs occur in a sample already kept, so of two copies the
// newer stays and a third sample that overlapped only the dropped one is kept. `samples`: [{ id, windows }].
function repeatedSamples(samples) {
  const kept = [], repeated = [];
  for (const s of [...samples].sort((a, b) => b.id - a.id)) {
    const runs = stepRuns(s.windows);
    let worst = null;
    for (const k of kept) {
      const share = repeatShare(runs, k.runs);
      if (share > REPEAT_LIMIT && (!worst || share > worst.share)) worst = { of: k.id, share };
    }
    if (worst) repeated.push({ id: s.id, repeats: worst.of, share: worst.share });
    else kept.push({ id: s.id, runs });
  }
  return repeated;
}

// Enroll: store this session's windows, then (re)train on ALL accumulated
// sessions so enrollment builds up over visits — the mouse analogue of the
// keystroke multi-sample profile. Transfer-learns from the SapiMouse base.
// More samples for a trained profile (2026-11-25, the owner's decision). The first enrolment stays in one session,
// and a profile from one short sitting holds one pace and one kind of movement: the owner's of 25 Nov had a threshold
// of 0.79 and turned his ordinary movement down minutes later, while the mix of four of those samples with four from
// earlier days asked for no passkey in his next 166 checks. So the user may add samples later, after proving the
// passkey. A top-up is half a profile, made in one sitting: its samples wait in mouse_topup_samples, outside the
// profile's samples. With TOPUP_SAMPLES of them waiting, confirmTopUp moves them in and the model is rebuilt from the
// newest SAMPLES_REQUIRED (retrainMouse), half new and half earlier. The caller reaches confirmTopUp only with a
// passkey verified after the samples were made (2026-11-26). For one day the last sample moved them in by itself: the
// passkey that opened the top-up was then the only one, and whoever sat down within its quarter of an hour could
// finish the samples and the profile learned them. Samples that have waited longer than the sitting are deleted: an
// unfinished or unconfirmed top-up never reaches a model.
const TOPUP_SAMPLES = Math.floor(SAMPLES_REQUIRED / 2);
// Where a top-up's samples come from: the work session's guided tasks (2026-11-30, the owner's decision). Samples never
// come from real use, a first enrolment stays in one sitting, and what had accepted the owner before (measured 27 Nov)
// were samples from more than one sitting, never a profile of one. So "+" on another day gives the four tasks of the
// enrolment's work session again, behind the passkey: the passkey opens the top-up (openTopUp) for TOPUP_OPEN_MS, the
// browser sends each task as one sample with `source: "work"` (enrollMouse), they wait, and a second passkey moves them
// in (confirmTopUp). From 2026-11-27 until this change a top-up collected its samples from the checks its profile
// accepted (collectUse), so from the user's ordinary use. There is no setting that brings that back for a top-up.
const TOPUP_SOURCE = "work";
// Half of an enrolment comes from ordinary use (2026-11-27). A profile from one sitting on the enrolment pad turned its
// own user down at every check: the owner's of 25 and 27 Nov, and, replayed, his six dot-pad samples of one sitting in
// September. On the pad a person moves slowly and exactly; in ordinary use he does not, and the head scores that
// movement near 0. What had accepted him before was samples spread over days, not the pad. The comparison was fixed in
// COORDINATION.md before it ran (services/model-api/analysis/phase7/run_onesit*.py, artifacts/phase7/onesit_*): a
// profile of four pad samples and four samples of his ordinary use asked for no passkey on his other days (the mixed
// profile then live asked 6 and 4 times), and caught 87% of the held-out SapiMouse users and 94-97% of the Balabit
// users' free use (the mixed profile: 79.9/76.5% and 63.5/26.0%).
// So an enrolment is ENROL_PAD_SAMPLES on the pad, then ENROL_USE_SAMPLES of ordinary use in the same session (since
// 2026-11-29 they come from a work session instead unless MOUSE_ENROL_FROM=use, below). This service takes them from
// the windows the user's checks carry while there is no model to score them: the distinct windows in the order they
// arrive, cut into samples of SAMPLE_WINDOWS, as the comparison cut them (collectUse). They wait outside the profile's
// samples (mouse_topup_samples) and reach it, and a model is built, only through confirmTopUp, which the gateway calls
// after a passkey. (A top-up of a trained profile collected the same way while it was open, from 2026-11-27 until
// 2026-11-30; it now takes the work session's tasks, TOPUP_SOURCE above.)
// MOUSE_ENROL_USE_SAMPLES=0 restores the enrolment of eight pad samples.
const useSamplesSetting = Number(process.env.MOUSE_ENROL_USE_SAMPLES);
const ENROL_USE_SAMPLES = String(process.env.MOUSE_ENROL_USE_SAMPLES || "").trim() !== "" && Number.isFinite(useSamplesSetting)
  ? Math.max(0, Math.min(SAMPLES_REQUIRED, Math.floor(useSamplesSetting))) : TOPUP_SAMPLES;
const ENROL_PAD_SAMPLES = SAMPLES_REQUIRED - ENROL_USE_SAMPLES;
// The second half of a first enrolment from a work session (2026-11-29, the owner's decision). Measured on 29 Nov, the
// movement the checks carried right after the pad was the owner filling time, not the way he moves when he works. So
// the browser now gives the user four short everyday tasks right after the pad, in the same sitting (a shop, an inbox,
// an article, settings), one sample each, sent here with `source: "work"` (enrollMouse). A sample of the work session
// is one task of exactly SAMPLE_WINDOWS windows and passes the checks of a pad sample; it waits where the samples of
// ordinary use waited (mouse_topup_samples, marked as the work session's, for the same sitting at most), and reaches the
// profile, and a model is built, only through confirmTopUp after the passkey (since 2026-11-30 nothing else builds a
// first model in two halves). While they are being made the user's checks collect nothing. MOUSE_ENROL_FROM=use
// restores the collection from ordinary use (collectUse) for a first enrolment. The top-up of a trained profile takes
// the work session's tasks either way (TOPUP_SOURCE). ENROL_USE_SAMPLES is the size of the second half whichever it is.
const ENROL_FROM = (() => {
  const v = String(process.env.MOUSE_ENROL_FROM || "").trim().toLowerCase();
  if (v && v !== "work" && v !== "use") console.warn(`[mouse] MOUSE_ENROL_FROM=${v} is neither "work" nor "use": the work session is used`);
  return v === "use" ? "use" : "work";
})();
// What clients are told: where the second half comes from, or null for an enrolment of pad samples only.
const SECOND_HALF = ENROL_USE_SAMPLES ? ENROL_FROM : null;
const COUNT_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"];
const tasksComeNext = (n) => (n === 1 ? "One short task comes next." : `${COUNT_WORDS[n] || n} short tasks come next.`);
// A top-up stays open for an hour after its passkey, and a waiting sample is kept a little longer than that. The hour
// was set for the collection from ordinary use (four samples in about ten minutes of the owner's work) and stays for the
// work session's four tasks, which a user may leave and take up again later in the hour.
const TOPUP_OPEN_MS = 60 * 60000;
const TOPUP_SITTING_MS = TOPUP_OPEN_MS + 60000;
const TOPUP_OPEN_KEY = "mouse_topup_open";
// Two clients of one user may watch the same movement at once: a site's own SDK and the browser extension on that
// site. Each cuts its windows at its own offset, so the same movement would be collected twice, shifted by a few
// steps, and a sample would hold half the movement it seems to. The extension sees the user's movement on every
// site, so while it is feeding the collection (a check of its own in the last five minutes) only its windows are
// taken; the SDK's checks are still answered with the count. `client` is the gateway's word (the request's origin),
// never the caller's body.
const USE_EXTENSION_KEY = "mouse_use_extension";
const USE_EXTENSION_FIRST_MS = 5 * 60000;
// The first check a client sends once a collection has started carries that page's last 60 windows, so movement made
// before this moment: on a site whose pad the browser extension watched too, the pad's own last movement (the owner's
// first enrolment with this flow, 2026-11-28, on the demo site with the extension: the first of its samples of
// "ordinary use" moved as the pad does); for a top-up (while it collected, until 2026-11-30), movement from before its
// passkey. So each client's first check
// of a collection is only remembered (`used` 2: its windows are never offered for a sample, now or later) and the
// movement after it is collected. The site's SDK empties its own recorder at that moment, so for it this costs one
// check of movement.
const USE_PRIMED_KEY = "mouse_use_primed";
// The pace of a collection (2026-11-29, owner: "build it"). The owner's first enrolment with this flow took its four
// samples of ordinary use from about a minute and a half of continuous movement; the profile accepted him that evening
// (one passkey request in 60 checks) and turned him down the next morning (three in eight), when his movement had longer
// and faster steps, and more small ones, than that minute held (median 6.1 px, 12.5% of steps under 2 px, 90th
// percentile 22 px; the samples 6.0 px, 5%, 12 px). The comparison's samples of ordinary use came from minutes of work,
// not from one burst. So windows are taken at a pace: enough for one sample every USE_MINUTES_PER_SAMPLE minutes (3),
// up to USE_BURST_WINDOWS at once after a pause, the newest of a check first; a window not taken when it arrived is
// never taken later (`used` 3). Four samples then cover at least about twelve minutes of the user's ordinary use, in
// the same session. MOUSE_USE_MINUTES_PER_SAMPLE=0 turns the pace off.
const USE_MINUTES_PER_SAMPLE = (() => { const v = process.env.MOUSE_USE_MINUTES_PER_SAMPLE; return v === undefined || v === "" ? 3 : Math.max(0, Number(v) || 0); })();
const USE_BURST_WINDOWS = 20;
const USE_BUDGET_KEY = "mouse_use_budget";
// How many of `n` new windows the pace lets the collection take now (a token bucket kept per user in decision_state).
async function useAllowance(userId, n) {
  if (!(USE_MINUTES_PER_SAMPLE > 0) || n <= 0) return n;
  const now = Date.now(), perMs = SAMPLE_WINDOWS / (USE_MINUTES_PER_SAMPLE * 60000);
  const b = (await decisionState.get(userId, USE_BUDGET_KEY, null)) || { tokens: USE_BURST_WINDOWS, at: now };
  const tokens = Math.min(USE_BURST_WINDOWS, Number(b.tokens) + Math.max(0, now - Number(b.at)) * perMs);
  const allow = Math.min(n, Math.floor(tokens));
  await decisionState.set(userId, USE_BUDGET_KEY, { tokens: tokens - allow, at: now });
  return allow;
}
async function useSourceAllows(userId, client) {
  const now = Date.now();
  if (client === "extension") { await decisionState.set(userId, USE_EXTENSION_KEY, { at: now }); return true; }
  const ext = await decisionState.get(userId, USE_EXTENSION_KEY, null);
  return !(ext && now - Number(ext.at) < USE_EXTENSION_FIRST_MS);
}
const timeText = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");   // as the database writes created_at
// The samples that wait for a passkey, of one kind (`source`): "work", the work session's (a first enrolment's second
// half, and since 2026-11-30 a trained profile's top-up), or "use", the samples cut from ordinary use (a first enrolment
// with MOUSE_ENROL_FROM=use; a trained profile's top-up from 27 to 30 Nov). Until 2026-11-30 the rows did not say which,
// so a first enrolment begun with MOUSE_ENROL_FROM=use and finished after the change to the work session (that deploy; a
// rollback is the reverse) counted its samples of ordinary use as tasks, and the model mixed the halves. Now a first
// enrolment counts, shows and confirms only the rows of its current half, and a top-up only the work session's
// (waitingSource); the others are dropped with the rest at the confirmation, a top-up's opening, a lock or a reset. So a
// top-up's samples of ordinary use left waiting by the version before are never counted as tasks. A sample older than
// the sitting is dropped first, whatever its kind.
async function topUpWaiting(userId, source) {
  const before = timeText(Date.now() - TOPUP_SITTING_MS);
  await db.run("DELETE FROM mouse_topup_samples WHERE user_id = ? AND created_at < ?", userId, before);
  await db.run("DELETE FROM mouse_use_windows WHERE user_id = ? AND created_at < ?", userId, before);
  return db.all("SELECT id, windows, window_count FROM mouse_topup_samples WHERE user_id = ? AND source = ? ORDER BY id", userId, source);
}
// The kind of waiting sample a user's samples are for: a trained profile's top-up is the work session's (TOPUP_SOURCE),
// and a first enrolment's second half is MOUSE_ENROL_FROM's.
const waitingSource = (enrolled) => (enrolled ? TOPUP_SOURCE : ENROL_FROM);
// One user's enrolment, one request at a time (2026-11-30): the phase, the checks against the samples on file and
// waiting, and the write that follows them run in the user's own transaction (lib/userTx.js), the lock's deletes too
// (lib/lock.js). Before, two samples sent at once could both pass as new movement, or both take the work session's last
// place, two confirmations at once could move the samples twice, and a sample that met a lock could wait through it.
// So each of them first looks again, inside that transaction, whether the account is locked (lockedNow).
const lockedNow = (userId) => lock.isLocked(userId);
// Until when this trained user's top-up takes the work session's samples (openTopUp), or null.
async function topUpOpenUntil(userId) {
  const o = await decisionState.get(userId, TOPUP_OPEN_KEY, null);
  return o && Number(o.until) > Date.now() ? Number(o.until) : null;
}
// What a client is told of a trained user's open top-up, in the answers of its opening, of its samples, of the scored
// checks and of the status: until when it is open (ms since 1970), how many of its samples wait, whether they are all
// there, and that they are the work session's tasks of exactly sampleWindows windows each.
function topUpInfo(until, waiting) {
  const added = Math.min(waiting, TOPUP_SAMPLES);
  return { open: true, until, added, needed: TOPUP_SAMPLES, ready: added >= TOPUP_SAMPLES, mode: TOPUP_SOURCE, sampleWindows: SAMPLE_WINDOWS };
}
// How many of the top-up's samples wait, without the clean-up of topUpWaiting: for the checks, which only report it.
async function topUpCount(userId) {
  return (await db.get("SELECT COUNT(*) AS n FROM mouse_topup_samples WHERE user_id = ? AND source = ? AND created_at >= ?",
    userId, TOPUP_SOURCE, timeText(Date.now() - TOPUP_SITTING_MS))).n;
}
// Everything collected and not yet confirmed, dropped: at a reset, and at a lock (lib/lock.js does the same deletes).
async function dropCollected(userId) {
  await db.run("DELETE FROM mouse_topup_samples WHERE user_id = ?", userId);
  await db.run("DELETE FROM mouse_use_windows WHERE user_id = ?", userId);
  await decisionState.clear(userId, USE_EXTENSION_KEY);
  await decisionState.clear(userId, USE_PRIMED_KEY);   // the next collection remembers each client's first check again
  await decisionState.clear(userId, USE_BUDGET_KEY);   // and starts its pace afresh
}

const useHash = (w) => crypto.createHash("sha1").update(JSON.stringify(w)).digest("base64");
// A sample cut from ordinary use (a first enrolment with MOUSE_ENROL_FROM=use; a trained profile's top-up no longer
// collects, TOPUP_SOURCE) passes the checks of a pad sample: step sizes that vary, and movement not on file already.
// The second one matters right after the pad, whose movement the page's own recorder also holds.
async function useSampleOk(userId, sample) {
  if (stepSpreadPx(sample) < MIN_STEP_IQR_PX) return false;
  const runs = stepRuns(sample);
  const others = (await db.all("SELECT windows FROM mouse_samples WHERE user_id = ?", userId))
    .concat(await db.all("SELECT windows FROM mouse_topup_samples WHERE user_id = ? AND source = 'use'", userId));
  for (const s of others) if (repeatShare(runs, stepRuns(JSON.parse(s.windows))) > REPEAT_LIMIT) return false;
  return true;
}
// The collection from ordinary use, for the second half of a first enrolment with MOUSE_ENROL_FROM=use only (checkMouse,
// while there is no model; a trained profile's top-up used it from 2026-11-27 to 11-30 and no longer does).
// The windows of one check join the user's collection, each distinct window once, in the order they arrive; whenever
// SAMPLE_WINDOWS of them are there a sample is cut and waits with the others. A check carries the page's last windows,
// so most of them were seen with the check before: `hash` keeps them out. A client's first check of the collection is
// only remembered (USE_PRIMED_KEY), and the new windows of the others are taken at the collection's pace
// (useAllowance). Two checks of one user handled at once cut no window twice (the transaction: SQLite's single writer,
// an advisory lock per user on PostgreSQL). Since 2026-11-30 the whole collection of a check runs in that transaction,
// its windows too: a check that meets a lock either is collected before it, and the lock deletes what it gave, or
// finds it and gives nothing.
// Returns { added, needed, pendingWindows, sampleWindows }: the samples waiting, and how far the next one is.
function collectUse(userId, windows, needed, client) {
  return userTx(userId, async () => {
    // locked while this check was on its way: nothing of it is taken, and what was taken before went with the lock
    if (await lockedNow(userId)) return { added: 0, needed, pendingWindows: 0, sampleWindows: SAMPLE_WINDOWS };
    let waiting = (await topUpWaiting(userId, "use")).length;
    if (waiting >= needed) return { added: needed, needed, pendingWindows: 0, sampleWindows: SAMPLE_WINDOWS };
    const who = client === "extension" ? "extension" : "sdk";
    const taken = await useSourceAllows(userId, who);
    const fresh = new Map();
    for (const w of taken ? windows || [] : []) {
      if (!Array.isArray(w) || w.length !== MOUSE_WINDOW_SIZE) continue;
      const k = useHash(w);
      if (!fresh.has(k)) fresh.set(k, w);
    }
    if (fresh.size) {
      let used = 0;
      const primed = (await decisionState.get(userId, USE_PRIMED_KEY, null)) || {};
      if (!primed[who]) {
        used = 2;
        await decisionState.set(userId, USE_PRIMED_KEY, { ...primed, [who]: Date.now() });
      }
      const keys = [...fresh.keys()];
      const have = new Set((await db.all(`SELECT hash FROM mouse_use_windows WHERE user_id = ? AND hash IN (${keys.map(() => "?").join(",")})`, userId, ...keys)).map((r) => r.hash));
      const novel = [...fresh].filter(([k]) => !have.has(k));
      // at the collection's pace: the newest of them, as many as it allows now; the others are never taken (`used` 3)
      const allow = used === 2 ? 0 : await useAllowance(userId, novel.length);
      for (let i = 0; i < novel.length; i++) {
        const [k, w] = novel[i], u = used === 2 ? 2 : i >= novel.length - allow ? 0 : 3;
        await db.run("INSERT INTO mouse_use_windows (user_id, hash, win, used) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, hash) DO NOTHING", userId, k, JSON.stringify(w), u);
      }
    }
    let pending = 0;
    waiting = (await db.get("SELECT COUNT(*) AS n FROM mouse_topup_samples WHERE user_id = ? AND source = 'use'", userId)).n;
    for (;;) {
      const rows = waiting >= needed ? [] : await db.all("SELECT id, win FROM mouse_use_windows WHERE user_id = ? AND used = 0 ORDER BY id LIMIT ?", userId, SAMPLE_WINDOWS);
      if (rows.length < SAMPLE_WINDOWS) { pending = rows.length; break; }
      const sample = rows.map((r) => JSON.parse(r.win));
      if (await useSampleOk(userId, sample)) {
        await db.run("INSERT INTO mouse_topup_samples (user_id, windows, window_count, source) VALUES (?, ?, ?, 'use')", userId, JSON.stringify(sample), sample.length);
        waiting += 1;
      }
      await db.run(`UPDATE mouse_use_windows SET used = 1 WHERE id IN (${rows.map(() => "?").join(",")})`, ...rows.map((r) => r.id));
    }
    return { added: Math.min(waiting, needed), needed, pendingWindows: pending, sampleWindows: SAMPLE_WINDOWS };
  });
}
// Where a user with no current profile stands: "pad" (its samples are still being made), then the second half: "work"
// (the work session's samples are being made, ENROL_FROM "work") or "use" (they are collected from ordinary use, ENROL_FROM
// "use"), "confirm" (they wait for the passkey), "training" (the samples for a model are on file).
async function enrolPhase(userId) {
  const total = (await db.get("SELECT COALESCE(SUM(window_count), 0) AS n FROM mouse_samples WHERE user_id = ?", userId)).n;
  const pad = Math.floor(total / SAMPLE_WINDOWS);
  if (total >= MIN_ENROLL_WINDOWS) return { phase: "training", pad, total, waiting: 0 };
  if (!ENROL_USE_SAMPLES || pad < ENROL_PAD_SAMPLES) return { phase: "pad", pad, total, waiting: 0 };
  const waiting = (await topUpWaiting(userId, ENROL_FROM)).length;
  return { phase: waiting >= ENROL_USE_SAMPLES ? "confirm" : ENROL_FROM, pad, total, waiting };
}
// How many of the second half's samples a client is told are there: those waiting, and all of them once they are on file
// (phase "training", where nothing waits any more). Reported as 0 there until 2026-11-30, which could make a client
// offer the tasks again while the model was being built.
const secondHalfAdded = (st) => (st.phase === "training" ? ENROL_USE_SAMPLES : Math.min(st.waiting, ENROL_USE_SAMPLES));
// A sample sent for a part of a first enrolment that is not open, or already full, is refused with what it should know
// (enrollMouse): null when the sample is for the part in progress. `work`: a sample of the work session.
async function enrolPartRefusal(userId, work) {
  if (!work && !ENROL_USE_SAMPLES) return null;   // eight pad samples, as before 2026-11-27
  const st = await enrolPhase(userId);
  const needed = ENROL_USE_SAMPLES, added = secondHalfAdded(st);
  if (work) {
    if (SECOND_HALF !== "work") {
      return { status: 409, body: { ok: false, error: "work_not_open", phase: st.phase, secondHalf: SECOND_HALF, padSamples: ENROL_PAD_SAMPLES,
        samplesOnFile: Math.min(SAMPLES_REQUIRED, st.pad),
        note: SECOND_HALF === "use" ? "The rest of this enrolment comes from ordinary use of the site, not from a work session."
          : "This enrolment is made of pad samples only." } };
    }
    if (st.phase === "pad") {
      return { status: 409, body: { ok: false, error: "work_not_open", phase: "pad", padSamples: ENROL_PAD_SAMPLES, samplesOnFile: st.pad,
        secondHalf: "work", work: { added: 0, needed }, note: `The work session opens once the pad's ${ENROL_PAD_SAMPLES} samples are on file.` } };
    }
    if (st.phase !== "work") {
      return { status: 409, body: { ok: false, error: "work_full", phase: st.phase, work: { added: needed, needed }, secondHalf: "work", padSamples: ENROL_PAD_SAMPLES,
        note: st.phase === "confirm" ? "The work session has its samples. They are added to the mouse model once the passkey confirms them."
          : "The enrolment's samples are all on file, and the mouse model is built from them." } };
    }
    return null;
  }
  if (st.phase === "pad") return null;
  return { status: 409, body: { ok: false, error: "pad_full", phase: st.phase, padSamples: ENROL_PAD_SAMPLES, secondHalf: SECOND_HALF,
    ...(SECOND_HALF === "work" ? { work: { added, needed } } : {}),
    use: { added, needed },   // the second half's count under its older name, for the clients from before the work session
    note: SECOND_HALF === "work"
      ? "The pad's samples are on file. The rest of the enrolment comes from the work session's tasks, and the passkey then confirms it."
      : "The pad's samples are on file. The rest of the enrolment comes from ordinary use of the site, and the passkey then confirms it." } };
}
// A trained user's top-up opens: for an hour his profile takes the work session's tasks as samples (enrollMouse,
// `source: "work"`, since 2026-11-30; from 27 Nov until then his checks gave samples of his ordinary use). The caller
// (the gateway, or the demo app through it) comes here only with a passkey verified moments before, as for a reset.
// Whatever waited before is dropped: a top-up holds movement made after its passkey only.
// In the user's own transaction (lib/userTx.js, 2026-11-30), as the lock's deletes: a top-up sample handled at the same
// moment is either stored before the opening, and dropped by it, or after it, and is then the new top-up's. Until then
// a sample stored while the opening ran escaped its deletes and joined the new top-up as movement from before its passkey.
function openTopUp(userId) {
  return userTx(userId, async () => {
    if (!(await mouseEnrolled(userId))) return { status: 409, body: { ok: false, error: "not_enrolled" } };
    await dropCollected(userId);
    const until = Date.now() + TOPUP_OPEN_MS;
    await decisionState.set(userId, TOPUP_OPEN_KEY, { until });
    return { status: 200, body: { ok: true, open: true, expiresInMs: TOPUP_OPEN_MS, topUp: topUpInfo(until, 0) } };
  });
}
// The end of a top-up: its samples join the profile's samples, in the order they were made, and the model is rebuilt
// once. This service trusts its caller to have checked the passkey, as for a reset: the gateway comes here only with a
// step-up token, a passkey verified in the last two minutes, so after the samples were made.
async function confirmTopUp(userId) {
  // The phase, the samples read and their move in one transaction per user (userTx): of two confirmations at once, the
  // second finds them moved already. The model is queued after it. A lock that came after the caller's own look
  // (server.js refuseIfLocked) refuses it here, before anything is moved; its deletes have taken the samples anyway.
  const done = await userTx(userId, async () => {
    if (await lockedNow(userId)) return { status: 423, body: { ...lock.LOCKED_REFUSAL } };
    if (!(await mouseEnrolled(userId))) {
      // The end of a first enrolment: the pad's samples are on file and the second half's wait (the work session's since
      // 2026-11-29, or ordinary use's). The passkey the gateway just verified is the user's word that the movement was
      // his; with it they join the pad's and the model is built from all of them. Only the rows of the current half are
      // moved; any of the other half (from before a change of MOUSE_ENROL_FROM) are dropped with the rest.
      const st = await enrolPhase(userId);
      // The samples are all on file and no model exists: the build is still queued, or it failed (three attempts). The
      // passkey given again queues it again; before 2026-11-27 one more pad sample did that, and the pad now takes none.
      if (ENROL_USE_SAMPLES && st.phase === "training") return { queue: "enrol", again: true };
      if (!ENROL_USE_SAMPLES || st.phase === "pad") return { status: 409, body: { ok: false, error: "not_enrolled", phase: st.phase } };
      const mine = await topUpWaiting(userId, ENROL_FROM);
      if (mine.length < ENROL_USE_SAMPLES) {
        const added = mine.length, needed = ENROL_USE_SAMPLES;
        return { status: 409, body: ENROL_FROM === "work"
          ? { ok: false, error: "topup_incomplete", phase: "work", work: { added, needed }, topUp: { added, needed },
            note: `An enrolment needs ${needed} samples from the work session, and ${added} are waiting. A sample that waited longer than an hour was removed.` }
          : { ok: false, error: "topup_incomplete", phase: "use", topUp: { added, needed },
            note: `An enrolment needs ${needed} samples of ordinary use, and ${added} are waiting. A sample that waited longer than an hour was removed.` } };
      }
      for (const w of mine.slice(0, ENROL_USE_SAMPLES)) {
        await db.run("INSERT INTO mouse_samples (user_id, windows, window_count) VALUES (?, ?, ?)", userId, w.windows, w.window_count);
      }
      await dropCollected(userId);
      return { queue: "enrol" };
    }
    // a trained profile's top-up: the work session's tasks (TOPUP_SOURCE)
    const waiting = await topUpWaiting(userId, TOPUP_SOURCE);
    if (waiting.length < TOPUP_SAMPLES) {
      return { status: 409, body: { ok: false, error: "topup_incomplete", topUp: { added: waiting.length, needed: TOPUP_SAMPLES },
        note: `A top-up is ${TOPUP_SAMPLES} tasks of the work session made in one sitting, and ${waiting.length} are waiting. A sample that waited longer than an hour was removed.` } };
    }
    for (const w of waiting.slice(0, TOPUP_SAMPLES)) {
      await db.run("INSERT INTO mouse_samples (user_id, windows, window_count) VALUES (?, ?, ?)", userId, w.windows, w.window_count);
    }
    await dropCollected(userId);
    await decisionState.clear(userId, TOPUP_OPEN_KEY);   // the top-up is over: it takes no more samples
    return { queue: "top-up" };
  });
  if (done.status) return done;
  if (done.queue === "top-up") {
    const rebuild = await trainingQueue.enqueue(userId, "mouse", "top-up");
    return { status: 202, body: { ok: true, trained: true, training: true, jobId: rebuild.id, samples: TOPUP_SAMPLES,
      message: "Your mouse model is being rebuilt from your newest samples: usually under a minute." } };
  }
  const { pending } = done.again ? await trainingQueue.statusFor(userId, "mouse") : {};
  const job = pending || (await trainingQueue.enqueue(userId, "mouse", "enrol"));
  return { status: 202, body: { ok: true, trained: false, training: true, jobId: job.id, ...(done.again ? {} : { samples: ENROL_USE_SAMPLES }),
    samplesOnFile: SAMPLES_REQUIRED, samplesRequired: SAMPLES_REQUIRED, message: "Building your mouse model from your samples: usually under a minute." } };
}

// An enrolment sample: of the pad, of the work session, or of a trained profile's top-up (a task of the work session
// too, since 2026-11-30). Everything from the checks of the user's state to the write runs in one transaction per user
// (userTx); the model a sample completes (the enrolment of eight pad samples only) is queued after it.
async function enrollMouse(userId, windows, opts = {}) {
  const r = await userTx(userId, () => enrolSample(userId, windows, opts));
  if (r.queue) {
    const job = await trainingQueue.enqueue(userId, "mouse", r.queue);
    r.body.jobId = job.id;
    delete r.queue;
  }
  return r;
}
async function enrolSample(userId, windows, opts) {
  // A locked account adds nothing to its profile (server.js refuseIfLocked). Looked at again here, inside the user's
  // transaction (2026-11-30): a lock that came after the caller's look is seen before anything is stored, and one that
  // comes later deletes what this request stores (lib/lock.js).
  if (await lockedNow(userId)) return { status: 423, body: { ...lock.LOCKED_REFUSAL } };
  // A sample of the work session (2026-11-29): the client's word `source: "work"`. Any other word, or none, is a pad
  // sample.
  const work = opts.source === "work";
  // Once the profile exists it takes no plain enrolment sample, as typing since 2026-10-05. Until 2026-10-24 any
  // sample sent here was stored and rebuilt the profile from the newest ones, with no passkey ("+ train"), so
  // anyone at an unlocked session could replace the profile with their own movement. It takes samples again only
  // as a top-up, and since 2026-11-30 only the work session's tasks (TOPUP_SOURCE), only while a top-up is open: the
  // passkey opens it (openTopUp, which the gateway calls only with a passkey verified moments before) and a second
  // passkey confirms its samples (confirmTopUp). The open top-up is the gate, as it was for the collection from ordinary
  // use it replaces; the gateway's word opts.topUp (its grant from the first passkey, which until then let a pad sample
  // in) is neither needed nor enough. A pad sample is never a top-up sample now. Enrolling from nothing needs a reset,
  // which asks for the passkey too.
  const enrolled = await mouseEnrolled(userId);
  let openUntil = null;
  if (enrolled) {
    openUntil = work ? await topUpOpenUntil(userId) : null;
    if (!openUntil) {
      return { status: 409, body: { ok: false, error: "already_enrolled",
        note: "The mouse profile is trained. It takes more samples only in a top-up, which the user's passkey opens for an hour: "
          + `${TOPUP_SAMPLES} tasks of the work session, sent with source "work", then the passkey again. A reset (passkey) starts again.` } };
    }
    // A top-up that has its samples takes no more: they wait for the passkey (confirmTopUp).
    const waiting = (await topUpWaiting(userId, TOPUP_SOURCE)).length;
    if (waiting >= TOPUP_SAMPLES) {
      return { status: 409, body: { ok: false, error: "topup_full", topUp: topUpInfo(openUntil, waiting),
        note: "This top-up has its samples. They are added to the mouse model once the passkey confirms them." } };
    }
  }
  // A first enrolment takes ENROL_PAD_SAMPLES from the pad and no more. The rest comes from the work session, whose
  // samples are taken only once the pad's are on file and until the second half has its own; with MOUSE_ENROL_FROM=use
  // it is ordinary use, which this service collects from the user's checks (checkMouse). A page that sends a sample
  // for a part that is not open, or full, is told so (enrolPartRefusal).
  if (!enrolled) {
    const refused = await enrolPartRefusal(userId, work);
    if (refused) return refused;
  }
  if (staleClientWindows(windows)) {
    return { status: 400, body: { ok: false, error: "This client sends the retired 7-feature mouse windows. Reload the page or update the extension." } };
  }
  if (!validWindows(windows)) {
    return { status: 400, body: { ok: false, error: `windows must be an array of ${MOUSE_WINDOW_SIZE}x${MOUSE_FEATURES} matrices` } };
  }
  if (windows.length < MIN_SESSION_WINDOWS) {
    return {
      status: 422,
      body: {
        ok: false,
        error: `Keep moving the mouse a little longer — this session has ${windows.length} of the ${MIN_SESSION_WINDOWS} windows needed to count.`,
        have: windows.length,
        needSession: MIN_SESSION_WINDOWS,
      },
    };
  }
  // One task is one sample of SAMPLE_WINDOWS windows (2026-11-30). The model is built from the newest 440 windows
  // (retrainMouse), so before this four longer samples of the work session pushed the pad's out of it: four of 110
  // windows left none of the pad's in the model. A top-up's task too, so the rebuilt model is half the top-up's four and
  // half the four samples before them.
  if (work && windows.length !== SAMPLE_WINDOWS) {
    return { status: 422, body: { ok: false, have: windows.length, needWindows: SAMPLE_WINDOWS,
      error: `A sample of the work session is one task of exactly ${SAMPLE_WINDOWS} windows; this one has ${windows.length}.` } };
  }
  // A pad sample of a first enrolment in two halves is its last SAMPLE_WINDOWS windows, as the pad cuts it (sdk/guard.js
  // mouseSampleFlow, 2026-11-30). Taken whole until then, one sample of 440 windows was a whole enrolment and built a
  // model with no second half and no passkey. (A trained profile's top-up sample was cut the same way while the pad gave
  // them; since 2026-11-30 it is a task of exactly SAMPLE_WINDOWS windows, above.) The enrolment of eight pad samples
  // only keeps its samples whole.
  if (!work && ENROL_USE_SAMPLES && windows.length > SAMPLE_WINDOWS) windows = windows.slice(-SAMPLE_WINDOWS);
  const spread = stepSpreadPx(windows);
  if (spread < MIN_STEP_IQR_PX) {
    return {
      status: 422,
      body: {
        ok: false,
        error: "Move between the targets at your natural speed — this movement is too uniform to learn from.",
        stepSpreadPx: spread,
        needStepSpreadPx: MIN_STEP_IQR_PX,
      },
    };
  }
  const runs = stepRuns(windows);
  const onFile = await db.all("SELECT id, windows FROM mouse_samples WHERE user_id = ? ORDER BY id DESC", userId);
  // a sample of the work session, a first enrolment's or a top-up's, is compared with the samples that wait beside it too
  for (const s of onFile.concat(work ? await topUpWaiting(userId, waitingSource(enrolled)) : [])) {
    const share = repeatShare(runs, stepRuns(JSON.parse(s.windows)));
    if (share > REPEAT_LIMIT) {
      return {
        status: 422,
        body: { ok: false, error: "This movement is already in one of your samples. Keep moving for a new sample.",
                repeatedShare: share, repeatLimit: REPEAT_LIMIT },
      };
    }
  }

  if (enrolled) {
    // A top-up's task waits, the last one too: they reach the profile's samples only through confirmTopUp, after the
    // second passkey.
    await db.run("INSERT INTO mouse_topup_samples (user_id, windows, window_count, source) VALUES (?, ?, ?, ?)", userId, JSON.stringify(windows), windows.length, TOPUP_SOURCE);
    const topUp = topUpInfo(openUntil, (await topUpWaiting(userId, TOPUP_SOURCE)).length);
    return { status: 200, body: { ok: true, trained: true, topUp,
      samplesOnFile: SAMPLES_REQUIRED, samplesRequired: SAMPLES_REQUIRED, sampleWindows: SAMPLE_WINDOWS, sessionWindows: windows.length,
      message: topUp.ready ? `Saved task ${TOPUP_SAMPLES} of ${TOPUP_SAMPLES}. Confirm with your passkey to add them to your mouse model.`
        : `Saved task ${topUp.added} of ${TOPUP_SAMPLES}.` } };
  }
  if (work) {
    // A sample of the work session waits, the last one too: they reach the profile's samples only through confirmTopUp,
    // after the passkey.
    await db.run("INSERT INTO mouse_topup_samples (user_id, windows, window_count, source) VALUES (?, ?, ?, 'work')", userId, JSON.stringify(windows), windows.length);
    const needed = ENROL_USE_SAMPLES, added = Math.min((await topUpWaiting(userId, "work")).length, needed), ready = added >= needed;
    return { status: 202, body: { ok: true, trained: false, phase: ready ? "confirm" : "work", work: { added, needed }, secondHalf: "work",
      padSamples: ENROL_PAD_SAMPLES, samplesRequired: SAMPLES_REQUIRED, sampleWindows: SAMPLE_WINDOWS, sessionWindows: windows.length,
      message: ready ? `Saved task ${needed} of ${needed}. Confirm with your passkey to build your mouse model.` : `Saved task ${added} of ${needed}.` } };
  }

  await db.run(
    "INSERT INTO mouse_samples (user_id, windows, window_count) VALUES (?, ?, ?)",
    userId, JSON.stringify(windows), windows.length);

  const total = (await db.get("SELECT COALESCE(SUM(window_count), 0) AS n FROM mouse_samples WHERE user_id = ?", userId)).n;
  const rows = await db.all("SELECT windows FROM mouse_samples WHERE user_id = ? ORDER BY id DESC", userId);
  const sessionCount = rows.length;
  if (ENROL_USE_SAMPLES) {
    // One of the pad's samples. After the last of them the pad has nothing more to ask of the user, so the answer says
    // which phase the enrolment is in: the work session's tasks next, or (MOUSE_ENROL_FROM=use) the samples his checks give.
    // It never queues a model: a first model in two halves comes only from confirmTopUp, after the passkey. (With four
    // pad samples cut to SAMPLE_WINDOWS windows the total stays far below MIN_ENROLL_WINDOWS here.)
    const pad = Math.floor(total / SAMPLE_WINDOWS), padDone = pad >= ENROL_PAD_SAMPLES, byWork = ENROL_FROM === "work";
    return {
      status: 202,
      body: {
        ok: true,
        trained: false,
        phase: padDone ? ENROL_FROM : "pad",
        message: !padDone ? `Saved sample ${pad} of ${ENROL_PAD_SAMPLES}.`
          : byWork ? `Saved sample ${ENROL_PAD_SAMPLES} of ${ENROL_PAD_SAMPLES}. ${tasksComeNext(ENROL_USE_SAMPLES)}`
          : `Saved sample ${ENROL_PAD_SAMPLES} of ${ENROL_PAD_SAMPLES}. The other ${ENROL_USE_SAMPLES} come from your ordinary use of the site: carry on as usual.`,
        samplesOnFile: pad,
        samplesRequired: SAMPLES_REQUIRED,
        padSamples: ENROL_PAD_SAMPLES,
        secondHalf: SECOND_HALF,
        ...(byWork ? { work: { added: 0, needed: ENROL_USE_SAMPLES } } : {}),
        // the second half's count under its older name, for the clients from before the work session
        use: { added: 0, needed: ENROL_USE_SAMPLES, pendingWindows: 0, sampleWindows: SAMPLE_WINDOWS },
        // at least this many minutes of ordinary use give the rest (the collection's pace; 0: no pace, or no collection)
        useMinutes: byWork ? 0 : ENROL_USE_SAMPLES * USE_MINUTES_PER_SAMPLE,
        sampleWindows: SAMPLE_WINDOWS,
        totalWindows: total,
        need: MIN_ENROLL_WINDOWS,
        sessionWindows: windows.length,
        sessionCount,
      },
    };
  }
  if (total < MIN_ENROLL_WINDOWS) {
    // Stored and counted, but not enough yet for a model that meets the measured plateau.
    const samplesOnFile = Math.floor(total / SAMPLE_WINDOWS);
    const samplesLeft = Math.max(1, SAMPLES_REQUIRED - samplesOnFile);
    return {
      status: 202,
      body: {
        ok: true,
        trained: false,
        message: `Saved sample ${samplesOnFile} of ${SAMPLES_REQUIRED}. ${samplesLeft} more to go — about ${samplesLeft * 16} s of movement.`,
        samplesOnFile,
        samplesRequired: SAMPLES_REQUIRED,
        sampleWindows: SAMPLE_WINDOWS,
        totalWindows: total,
        need: MIN_ENROLL_WINDOWS,
        sessionWindows: windows.length,
        sessionCount,
      },
    };
  }

  // Enough for a model (the enrolment of eight pad samples only). It is trained by the durable queue
  // (lib/trainingQueue.js), not inside this request, and queued once this request's transaction is over (enrollMouse).
  // F2 embeds the windows once and fits nine logistic heads (8 folds + the final one) in seconds; S1's nine networks
  // took 145-158 s. Clients poll /status, which reports `training` until the profile is stored.
  const wasEnrolled = await mouseEnrolled(userId);
  return {
    queue: wasEnrolled ? "extra-sample" : "enrol",
    status: 202,
    body: {
      ok: true,
      trained: false,
      training: true,
      message: wasEnrolled
        ? "Sample saved. Your mouse model is being rebuilt from your latest samples."
        : `Saved sample ${SAMPLES_REQUIRED} of ${SAMPLES_REQUIRED}. Building your mouse model — usually under a minute.`,
      samplesOnFile: Math.min(SAMPLES_REQUIRED, Math.floor(total / SAMPLE_WINDOWS)),
      samplesRequired: SAMPLES_REQUIRED,
      sampleWindows: SAMPLE_WINDOWS,
      totalWindows: total,
      need: MIN_ENROLL_WINDOWS,
      sessionWindows: windows.length,
      sessionCount,
    },
  };
}

// Train (or retrain) the user's model on their latest MIN_ENROLL_WINDOWS windows. Runs from the
// training queue (registered in server.js), and directly from scripts/retrain_mouse_profiles.js
// and the one-off migration of profiles built on the retired representation
// (scripts/migrate_mouse_a5.js), so every path goes through the same code.
async function retrainMouse(userId, extra = {}) {
  const rows = await db.all("SELECT id, windows, window_count FROM mouse_samples WHERE user_id = ? ORDER BY id DESC", userId);
  const total = rows.reduce((a, r) => a + r.window_count, 0);
  if (total < MIN_ENROLL_WINDOWS) {
    return { status: 409, body: { ok: false, error: `only ${total} of ${MIN_ENROLL_WINDOWS} windows stored`, totalWindows: total } };
  }
  const sessionCount = rows.length;
  // The newest sessions back to MIN_ENROLL_WINDOWS windows (the oldest of them contributing only
  // its most recent windows), put back in time order: 8 consecutive 55-window samples, as in the
  // evaluation. The SDK stores one sample per session, so each fold normally holds out one real
  // session; the boundary purge in model-api covers samples cut from a longer session.
  const kept = [];
  const usedIds = [];
  let n = 0;
  for (const row of rows) {
    let w = JSON.parse(row.windows);
    if (n + w.length > MIN_ENROLL_WINDOWS) w = w.slice(-(MIN_ENROLL_WINDOWS - n));
    kept.push(w);
    usedIds.push(row.id);
    n += w.length;
    if (n >= MIN_ENROLL_WINDOWS) break;
  }
  const positiveWindows = kept.reverse().flat();

  // S1's fine-tuning settings (epochs 15, batch 32, overlap gap 5) are the ones the lockbox
  // evaluation used; F2 has none.
  const result = await postModelApi("/api/user/train", {
    userId,
    positiveWindows,
    modality: "mouse",
    thresholdScheme: THRESHOLD_SOURCE,
    sampleWindows: SAMPLE_WINDOWS,
    ...(MOUSE_HEAD_SCHEME === "s1"
      ? { overlapGap: Math.ceil(MOUSE_WINDOW_SIZE / WINDOW_STRIDE), epochs: 15, batchSize: 32 }
      : { headScheme: MOUSE_HEAD_SCHEME }),
  });
  const loso = result.losoScorePercentiles || {};
  const rule = profileThreshold(result);
  const threshold = rule.threshold;
  if (!Number.isFinite(threshold)) {
    return { status: 502, body: { ok: false, error: "model-api did not return leave-one-sample-out percentiles; is it on the current version?" } };
  }
  if (THRESHOLD_RULE === "min80" && rule.level === null && MOUSE_HEAD_SCHEME !== "s1") {
    console.warn(`[mouse] user ${userId}: the model service sent no cohortLevel80, so the threshold is the p${THRESHOLD_PERCENTILE} alone ` +
      "(deploy the model image before ca-service)");
  }
  // A reset during training deletes the samples this model was built from. Storing the profile
  // then would bring back an enrolment the user asked to discard.
  const stillThere = (await db.get(`SELECT COUNT(*) AS n FROM mouse_samples WHERE user_id = ? AND id IN (${usedIds.map(() => "?").join(",")})`,
    userId, ...usedIds)).n;
  if (stillThere !== usedIds.length) {
    return { status: 409, body: { ok: false, error: "mouse samples changed during training (reset); profile not stored" } };
  }

  // Both percentile tables are kept with the profile (out-of-sample, which the threshold uses, and
  // the in-sample one it replaced), so an operating-point change needs no retraining.
  await db.run(
    `INSERT INTO mouse_profiles (user_id, model_path, sample_windows, balanced_accuracy, threshold, feature_version,
       enrol_percentiles, loso_percentiles, decision_version, trained_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id) DO UPDATE SET
       model_path=excluded.model_path, sample_windows=excluded.sample_windows,
       balanced_accuracy=excluded.balanced_accuracy, threshold=excluded.threshold,
       feature_version=excluded.feature_version, enrol_percentiles=excluded.enrol_percentiles,
       loso_percentiles=excluded.loso_percentiles, decision_version=excluded.decision_version,
       trained_at=CURRENT_TIMESTAMP`,
    userId, result.modelPath, positiveWindows.length, result.balancedAccuracy ?? null,
    threshold, MOUSE_FEATURE_VERSION, JSON.stringify(result.enrolScorePercentiles || {}),
    JSON.stringify(loso), MOUSE_DECISION_VERSION);
  // User study: all 440 leave-one-sample-out scores, the source of the p20, and which part of the rule set the threshold.
  await studyLog.recordProfile(userId, {
    channel: "mouse", ruleVersion: MOUSE_DECISION_VERSION, threshold,
    thresholdSource: rule.source, modelPath: result.modelPath, modelSha256: result.modelSha256,
    windowCount: positiveWindows.length, thresholdScores: result.losoScores,
  });

  return {
    status: 200,
    body: {
      ok: true,
      trained: true,
      message: "Mouse model trained.",
      windowsUsed: positiveWindows.length,
      totalWindows: total,
      ...extra,
      sessionCount,
      threshold,
      thresholdSource: THRESHOLD_SOURCE,
      thresholdRule: THRESHOLD_RULE,
      thresholdFrom: rule.source,
      losoP20: rule.p20,
      cohortLevel80: rule.level,
      balancedAccuracy: result.balancedAccuracy,
      trainedFrom: result.trainedFrom,
    },
  };
}

// The threshold a training answer gives under THRESHOLD_RULE: the p20 of the leave-one-sample-out scores, or under
// "min80" the lower of it and cohortLevel80 when the answer carries one (a number from 0 to 1; anything else, a missing
// field included, keeps the p20). source: which of the two set it.
function profileThreshold(result) {
  const p20 = Number(((result && result.losoScorePercentiles) || {})[String(THRESHOLD_PERCENTILE)]);
  const raw = result ? result.cohortLevel80 : undefined;
  const level = THRESHOLD_RULE === "min80" && typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
  const lowered = level !== null && Number.isFinite(p20) && level < p20;
  return { p20, level, threshold: lowered ? level : p20, source: lowered ? "cohort-p80" : `loso-p${THRESHOLD_PERCENTILE}` };
}

// A user with enough samples but no current profile is owed a model: an enrolment whose job was
// lost, or a profile trained under an earlier decision rule. Record that (enqueue is idempotent)
// unless the last attempt failed: that needs a person, and retrying on every status poll would spin.
// A profile trained under an earlier rule (stale) is the exception, once per rule: its rebuild is queued under the reason
// REBUILD_REASON even when the user's last job failed, unless that failed job was itself this rule's rebuild. Before
// 2026-12-01 a failure from before a rule change left such a user with an unenforced profile and only the message
// "retrain it". A failed enrolment (no profile) still waits for its passkey as before.
const REBUILD_REASON = `rule ${MOUSE_DECISION_VERSION}`;
async function ensureModelOwed(userId, totalWindows, current, stale = false) {
  if (current || totalWindows < MIN_ENROLL_WINDOWS) return null;
  const { pending, jobs } = await trainingQueue.statusFor(userId, "mouse");
  if (pending) return pending;
  if (jobs.length && jobs[0].state === "failed" && !(stale && jobs[0].reason !== REBUILD_REASON)) return null;
  return trainingQueue.enqueue(userId, "mouse", stale ? REBUILD_REASON : "owed");
}

// Live check: score the recent windows and packet-vote. Returns a SINGLE-packet
// verdict; the demo applies the consecutive-strike debounce + step-up.
async function checkMouse(userId, windows, study = null, client = "sdk") {
  if (staleClientWindows(windows)) {
    return { status: 400, body: { ok: false, error: "This client sends the retired 7-feature mouse windows. Reload the page or update the extension." } };
  }
  if (!validWindows(windows)) {
    return { status: 200, body: { ok: true, checked: false, message: "Need more mouse movement." } };
  }
  const profile = await db.get("SELECT model_path, threshold, feature_version, decision_version FROM mouse_profiles WHERE user_id = ?", userId);
  if (!profile) {
    // No model to score with. With MOUSE_ENROL_FROM=use, once the pad's samples are on file these windows are the user's
    // ordinary use: they are collected toward the rest of the enrolment, and the answer says how far it is. While the
    // work session's samples are being made (phase "work", the default since 2026-11-29) a check collects nothing and is
    // answered as for any user with no model; once they wait for the passkey it is answered as below.
    const st = await enrolPhase(userId);
    if (st.phase === "use" || st.phase === "confirm") {
      const use = st.phase === "use" ? await collectUse(userId, windows.slice(-MOUSE_SUSTAIN_WINDOW), ENROL_USE_SAMPLES, client)
        : { added: ENROL_USE_SAMPLES, needed: ENROL_USE_SAMPLES, pendingWindows: 0, sampleWindows: SAMPLE_WINDOWS };
      const ready = use.added >= use.needed;
      return { status: 200, body: { ok: true, checked: false, enrolled: false, learning: true, phase: ready ? "confirm" : "use", use,
        message: ready ? "Your samples are ready. Confirm with your passkey to build your mouse model."
          : "Learning your mouse movement from your ordinary use of the site." } };
    }
    return { status: 422, body: { ok: false, error: "No mouse model — enroll first.", enrolled: false, phase: st.phase } };
  }
  if (profile.feature_version !== MOUSE_FEATURE_VERSION || !Number.isFinite(profile.threshold)) {
    // A profile trained on the retired representation cannot score these windows.
    return { status: 422, body: { ok: false, error: "Mouse profile predates the current model — retrain it.", enrolled: false, retrain: true } };
  }
  if (profile.decision_version !== MOUSE_DECISION_VERSION) {
    // Trained under an earlier decision rule: its threshold does not belong with this vote. The
    // stored samples are enough to rebuild it, so the rebuild is queued rather than asked for.
    const total = (await db.get("SELECT COALESCE(SUM(window_count), 0) AS n FROM mouse_samples WHERE user_id = ?", userId)).n;
    const owed = await ensureModelOwed(userId, total, false, true);
    return {
      status: 422,
      body: { ok: false, enrolled: false, retrain: true, training: !!owed,
              error: owed ? "Your mouse profile is being rebuilt for the current decision rule." : "Mouse profile predates the current decision rule — retrain it." },
    };
  }
  const userThreshold = profile.threshold;

  // Must supply at least MOUSE_SUSTAIN_WINDOW windows, or the sustained buffer below can
  // never fill and every check reports warmup — silently disabling mouse enforcement. This
  // was 18, chosen for an earlier 6-of-18 rule.
  const recent = windows.slice(-MOUSE_SUSTAIN_WINDOW);
  const result = await postModelApi("/api/user/predict", {
    userId,
    windows: recent,
    modality: "mouse",
    modelPath: profile.model_path,   // the version this profile was trained as (model versions)
    threshold: userThreshold,
  });
  const scores = (result.prediction || []).map((p) => Number(p[1]));
  // The MOUSE channel decides on a SUSTAINED vote, not the 6-window packet the keystroke
  // channel uses: mouse windows are produced far more often than keystroke windows, so a 3-of-6
  // rule re-evaluated that often turns the normal per-window false-reject rate into a steady
  // stream of false locks. The vote (VOTE_K of the last VOTE_N below the user's own threshold)
  // and the percentile were chosen together by replaying the live loop on calibration data and
  // counting genuine passkey prompts per minute of movement (Experiment I; owner's choice, see the
  // constants above).
  const buffer = scores.slice(-MOUSE_SUSTAIN_WINDOW);
  const lows = buffer.filter((s) => s < userThreshold).length;
  const voteFraction = buffer.length ? lows / buffer.length : 0;
  const isWarmup = buffer.length < MOUSE_SUSTAIN_WINDOW;
  const isSuspicious = !isWarmup && lows >= MOUSE_SUSTAIN_LOW;
  const packet = buffer;   // reported below as recentWindowScores

  // Advance the PERSISTED streak and report it. The count is state derived from behavioral
  // data, so it belongs to the service that owns that data — previously the gateway and the
  // demo each kept their own copy in memory, which meant a restart amnestied an impostor
  // mid-escalation and the two callers could disagree about the same user. Callers still
  // own their strike THRESHOLD (gateway and demo both 1, the measured operating point); they no
  // longer own the count. Warm-up packets carry no verdict and neither raise nor clear it.
  const suspiciousStreak = await decisionState.updateMouseStreak(userId, { isSuspicious, warmup: isWarmup });
  // Every scored check is logged, so a user's report ("it keeps asking me") can be checked against
  // what the model actually saw: scores, threshold, how many were low, and the verdict.
  try {
    const decisionId = await db.insert(
      `INSERT INTO mouse_decisions (user_id, window_count, threshold, low_windows, vote_k, vote_n, warmup, suspicious, scores)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId, scores.length, userThreshold, lows, VOTE_K, VOTE_N, isWarmup ? 1 : 0, isSuspicious ? 1 : 0,
      JSON.stringify(scores));   // full precision: EER/AUC are computed from these offline
    if (LIVE_CAPTURE_USERS.has(String(userId))) {
      await db.run("INSERT INTO mouse_live_windows (decision_id, user_id, windows) VALUES (?, ?, ?)", decisionId, userId, JSON.stringify(recent));
    }
  } catch (e) { /* logging must never block a verdict */ }
  // User study (lib/studyLog.js; a no-op outside it). The client numbers its windows per session.
  const studyCtx = studyLog.parseContext(study);
  const studyDecisionId = studyCtx ? await studyLog.recordCheck(userId, studyCtx, {
    channel: "mouse", ruleVersion: MOUSE_DECISION_VERSION, threshold: userThreshold,
    scores: buffer, keys: Array.isArray(study.windowKeys) ? study.windowKeys.slice(-MOUSE_SUSTAIN_WINDOW).slice(-buffer.length) : null,
    lowWindows: lows, verdict: isWarmup ? "warmup" : isSuspicious ? "suspicious" : "ok", promptRequired: false,
    details: { voteK: VOTE_K, voteN: VOTE_N, suspiciousStreak },
  }) : null;
  // A top-up is open (openTopUp): the answer says how far it is, so a page that shows it stays current. Its samples are
  // the work session's tasks (enrollMouse, since 2026-11-30): a check gives it nothing. From 27 Nov until then the
  // windows of a check the profile accepted were collected toward its samples (collectUse).
  let topUp = null;
  try {
    const until = await topUpOpenUntil(userId);
    if (until) topUp = topUpInfo(until, await topUpCount(userId));
  } catch (e) { console.warn(`[mouse] user ${userId}: top-up not read (${e.message})`); }   // never blocks a verdict

  return {
    status: 200,
    body: {
      ok: true,
      checked: true,
      warmup: isWarmup,
      isSuspicious,
      suspiciousStreak,
      windowCount: scores.length,
      recentWindowScores: packet,
      ...(studyDecisionId ? { studyDecisionId } : {}),
      ...(topUp ? { topUp } : {}),
      meanScore: packet.length ? packet.reduce((a, b) => a + b, 0) / packet.length : 0,
      lowWindows: lows,
      // Reported so the SDK panel can show the same reading the extension popup does: how
      // much of the sustained buffer is low, against the count that triggers the step-up.
      // A per-window mean says nothing about how close the session is to being challenged.
      bufferMax: MOUSE_SUSTAIN_WINDOW,
      lockAt: MOUSE_SUSTAIN_LOW,
      riskPct: Math.round((100 * lows) / MOUSE_SUSTAIN_WINDOW),
      reason: isSuspicious
        ? `${lows}/${packet.length} mouse windows below this user's threshold (${VOTE_K}-of-${VOTE_N} vote)`
        : "Mouse rhythm matches.",
    },
  };
}

async function mouseStatus(userId) {
  const row = await db.get("SELECT sample_windows, balanced_accuracy, threshold, feature_version, decision_version, trained_at FROM mouse_profiles WHERE user_id = ?", userId);
  const agg = await db.get("SELECT COUNT(*) AS sessions, COALESCE(SUM(window_count),0) AS totalWindows FROM mouse_samples WHERE user_id = ?", userId);
  const current = !!row && row.feature_version === MOUSE_FEATURE_VERSION && row.decision_version === MOUSE_DECISION_VERSION;
  const totalWindows = agg ? agg.totalWindows : 0;
  // Training runs from the queue, so a client that has sent the last sample polls here: `training`
  // while a job is queued or running, `enrolled` once the profile is stored, `trainingError` if the
  // last job failed without leaving a current profile.
  const owed = await ensureModelOwed(userId, totalWindows, current, !!row && !current);
  const { pending, jobs } = await trainingQueue.statusFor(userId, "mouse");
  const failed = !current && !pending && jobs.length && jobs[0].state === "failed" ? jobs[0].last_error || "training failed" : null;
  // The enrolment's phase (enrolPhase) and what a client shows of it: the pad's samples, then the second half (the work
  // session's samples, or the samples of ordinary use this service collects from the checks), then the passkey.
  const st = current ? null : await enrolPhase(userId);
  // waiting: a trained profile's top-up (its tasks of the work session), or the current half of a first enrolment
  const waitingNow = current ? (await topUpWaiting(userId, TOPUP_SOURCE)).length : st.waiting;
  const secondAdded = current ? 0 : secondHalfAdded(st);   // all of them once they are on file (phase "training")
  const topUpUntil = current ? await topUpOpenUntil(userId) : null;
  // windows on their way to a sample: only a first enrolment collects from ordinary use (MOUSE_ENROL_FROM=use)
  const collecting = !!st && st.phase === "use";
  const usePendingWindows = collecting ? (await db.get("SELECT COUNT(*) AS n FROM mouse_use_windows WHERE user_id = ? AND used = 0", userId)).n : 0;
  return {
    phase: current ? "enrolled" : pending || owed ? "training" : st.phase,
    padSamples: ENROL_PAD_SAMPLES,
    // Where the second half comes from ("work" or "use"; null: pad samples only), and how far its work session is
    // (nothing to count unless it is the work session). The use* fields below keep the second half's count under its
    // older name for the clients from before the work session.
    secondHalf: SECOND_HALF,
    workNeeded: SECOND_HALF === "work" ? ENROL_USE_SAMPLES : 0,
    workAdded: SECOND_HALF === "work" ? secondAdded : 0,
    useNeeded: ENROL_USE_SAMPLES,
    useAdded: secondAdded,
    usePendingWindows,
    useMinutesPerSample: USE_MINUTES_PER_SAMPLE,
    topUpOpen: !!topUpUntil,
    topUpUntil: topUpUntil ? new Date(topUpUntil).toISOString() : null,
    // A trained profile's top-up while it is open (topUpInfo: its `until` in ms since 1970), or null; and where any
    // top-up's samples come from: the work session's tasks (since 2026-11-30).
    topUp: topUpUntil ? topUpInfo(topUpUntil, waitingNow) : null,
    topUpMode: TOPUP_SOURCE,
    enrolled: current,
    needsRetrain: !!row && !current,
    training: !!(pending || owed),
    trainingError: failed,
    profile: row || null,
    sessions: agg ? agg.sessions : 0,
    totalWindows,
    needWindows: MIN_ENROLL_WINDOWS,
    // Enrolment in the unit the popup shows: samples of SAMPLE_WINDOWS windows, SAMPLES_REQUIRED of them.
    sampleWindows: SAMPLE_WINDOWS,
    samplesRequired: SAMPLES_REQUIRED,
    samplesOnFile: Math.min(SAMPLES_REQUIRED, Math.floor(totalWindows / SAMPLE_WINDOWS)),
    // A top-up (openTopUp, enrollMouse): how many samples it takes, and how many of one in progress are waiting.
    topUpSamples: TOPUP_SAMPLES,
    topUpAdded: current ? waitingNow : 0,
    // The live rule, so clients send enough windows per check and label the panel correctly.
    voteN: VOTE_N,
    voteK: VOTE_K,
    thresholdPercentile: THRESHOLD_PERCENTILE,
    thresholdSource: THRESHOLD_SOURCE,
  };
}

async function mouseEnrolled(userId) {
  return !!(await db.get("SELECT 1 FROM mouse_profiles WHERE user_id = ? AND feature_version = ? AND decision_version = ?",
    userId, MOUSE_FEATURE_VERSION, MOUSE_DECISION_VERSION));
}

// Delete this user's mouse enrollment: the trained profile AND the raw sessions it was built
// from, so a re-enrollment genuinely starts from zero rather than accumulating onto samples
// the user asked to discard. Mirrors ks.resetUserTypingProfile. Destructive and irreversible,
// which is why the caller gates it behind a completed passkey verification.
// Scoped strictly to one user_id — another account's data is never touched.
// In the user's own transaction (lib/userTx.js, 2026-11-30), as the lock's deletes: a sample handled at the same moment
// is either stored before the reset, and deleted by it, or after it, and is then the first of a new enrolment (a sample
// of the work session is refused then, the pad coming first). Until then a sample stored while the reset ran escaped
// its deletes: a work sample waited on into the next enrolment, a pad sample stayed on file.
function resetMouseProfile(userId) {
  return userTx(userId, async () => {
    const before = await db.get("SELECT COUNT(*) AS n FROM mouse_samples WHERE user_id = ?", userId);
    await db.run("DELETE FROM mouse_profiles WHERE user_id = ?", userId);
    await db.run("DELETE FROM mouse_samples WHERE user_id = ?", userId);
    await dropCollected(userId);   // a top-up in progress, and the samples of ordinary use collected so far, go with the profile
    await decisionState.clear(userId, TOPUP_OPEN_KEY);
    // and everything learning from real use kept for this user (lib/mouseUse.js)
    await db.run("DELETE FROM mouse_use_samples WHERE user_id = ?", userId);
    await db.run("DELETE FROM mouse_use_anchors WHERE user_id = ?", userId);
    await db.run("DELETE FROM mouse_live_windows WHERE user_id = ?", userId);
    // The streak counted strikes against a model that no longer exists. Leaving it would
    // carry stale evidence into the next enrollment and could step the user up on their
    // first packet after re-enrolling.
    await decisionState.resetMouseStreak(userId);
    return { removedSessions: before ? before.n : 0 };
  });
}

module.exports = {
  enrollMouse,
  confirmTopUp,
  openTopUp,
  collectUse,
  enrolPhase,
  ENROL_PAD_SAMPLES,
  ENROL_USE_SAMPLES,
  ENROL_FROM,
  SECOND_HALF,
  TOPUP_OPEN_MS,
  TOPUP_SOURCE,
  retrainMouse,
  checkMouse,
  mouseStatus,
  mouseEnrolled,
  resetMouseProfile,
  validWindows,
  staleClientWindows,
  stepSpreadPx,
  MIN_STEP_IQR_PX,
  stepRuns,
  repeatShare,
  repeatedSamples,
  REPEAT_RUN,
  REPEAT_LIMIT,
  MIN_ENROLL_WINDOWS,
  MIN_SESSION_WINDOWS,
  SAMPLE_WINDOWS,
  SAMPLES_REQUIRED,
  TOPUP_SAMPLES,
  THRESHOLD_PERCENTILE,
  THRESHOLD_SOURCE,
  RECENT_WINDOW_COUNT,
  MOUSE_FEATURES,
  MOUSE_FEATURE_VERSION,
  MOUSE_HEAD_SCHEME,
  THRESHOLD_RULE,
  profileThreshold,
  REBUILD_REASON,
  MOUSE_DECISION_VERSION,
  VOTE_N,
  VOTE_K,
};
