# Mouse Dynamics Modality — Integration Notes

Second behavioural biometric alongside keystroke dynamics. Every component below was chosen by a
pre-registered study (`artifacts/repr_arch_study/`: PREREGISTRATION*.md with SHA-256 fingerprints,
RUN_LOG.md, analysis_A … analysis_G.json). Base paper: SapiMouse.

## Dataset

- **SapiMouse** (Antal, Fejér & Buza, 2021) — 120 subjects, Apache-2.0.
  - Antal, M., Fejér, N., & Buza, K. (2021). SapiMouse: Mouse dynamics-based
    user authentication using deep feature learning. *2021 IEEE 15th Int. Symp.
    on Applied Computational Intelligence and Informatics (SACI)* (pp. 61–66).
    IEEE. https://doi.org/10.1109/SACI51354.2021.9465583
- Raw CSV columns: `client timestamp (ms), button, state, x, y`.
- Events: state ∈ {Move, Pressed, Released, Drag}; button ∈ {NoButton, Left, Right}.
- 100 base users train the shared network; 20 are held out of it entirely for evaluation
  (`artifacts/mouse-ws50-aligned/holdout_users.json`).

## Feature vector (per step) — F = 2

`[|dx|, |dy|]` — the unsigned horizontal and vertical move in pixels (SapiMouse's best raw
representation, its Table I; Experiment A found no richer representation measurably better).
`FEATURE_VERSION = "a5-absdxdy-v1"`.

- Idle gaps > 0.5 s reset the stream; zero-displacement moves (not clicks) are dropped.
- Windows: 50 steps, stride 10; a window whose normalised path (sum of hypot(|dx|/1920, |dy|/1920),
  clipped) is below 0.08 is skipped. Since 2026-11-30 the browser also skips a steady sweep: a window whose step
  lengths vary little (sd / mean at most 0.6) with at most 6 speed bursts (steps above 1.5 times its median step).
- Identical in `sdk/js/mouse-features.js`, `extension/src/features-mouse.js` and
  `services/model-api/preprocess_mouse.py` / `repr_arch_study.py` (value-for-value parity check), except the sweep
  rule, which only the two browser extractors apply (`extension/scripts/unit_features_sweep.mjs` checks that they
  agree); the training extractor keeps sweeps, so the base model and the published experiments stand as run, and
  under 1% of the SapiMouse windows are sweeps.

## Model

- Shared network: SapiMouse's FCN — Conv1D 128/k8, 256/k5, 128/k3, each BatchNorm + ReLU, global
  average pooling (`embedding`, 128-d) — trained on 100-way identification
  (`train_mouse_fcn.py` → `artifacts/mouse-fcn-a5`, scaler, `arch.json`).
- Per user (server, F2, deployed 2026-09-26, recovery plan T3.4): the network stays frozen.
  `api.py` (`train_user_f2_payload`) embeds the user's 440 windows with its `embedding` layer,
  centres them on a cohort mean and L2-normalises them, and fits a logistic head (C = 1, lbfgs)
  against 880 cohort rows. The cohort is `artifacts/mouse-fcn-a5/f2_cohort.npz`: 40 windows from each
  of the network's 100 training users, seed 7, built by `build_f2_cohort.py` with stage C's own
  function. The threshold source is leave-one-sample-out: for each 55-window sample, a head fitted
  without it (and without the 4 windows on each side) scores it. A profile is one file,
  `f2_head.json`; no per-user network is trained or loaded, and an enrolment takes about 6 s through
  the training queue. `validate_f2.py` checks that serving reproduces protocol L's analysis code bit
  for bit (the cohort, the leave-one-sample-out scores and scores on held-out windows).
- Per user (server, F2S, built 2026-11-30, NOT adopted; `headScheme: "f2s"` in `api.py`, selected by
  `MOUSE_HEAD_SCHEME = "f2s"` in `lib/mouse.js`). F2 leans on movement size: windows that move about
  twice as far as the enrolment are turned down, and impostors rescaled to the user's step size pass
  more often. F2S keeps F2's frozen network, embedding, cohort mean and logistic head, but fits the head
  on the user's 440 windows at five sizes (×0.5, 0.71, 1, 1.41, 2; every |dx|, |dy| multiplied and
  rounded to a whole pixel, `api.rescale_windows`) against the same 880 cohort rows at each size
  (`artifacts/mouse-fcn-a5/f2s_cohort.npz`, built by `build_f2s_cohort.py`; its size-1 rows are
  `f2_cohort.npz`'s bit for bit). The threshold is the 20th percentile of all 2,200 leave-one-sample-out
  scores: each held-out sample at every size, scored by a head refit without that sample's copies and
  the 4 windows on each side. Prediction is F2's, on the raw windows; nothing is rescaled. The rule was
  pre-registered in COORDINATION.md (30 Nov 2026) before any result, and `analysis/phase7/run_f2s.py`
  evaluated it with the serving functions on the paper's protocol (19 development users, FS network,
  60-window decisions, passkey at 33 low; `artifacts/phase7/f2s_result.txt`). F2 reproduced the paper
  exactly (FAR 9.3%, FRR 10.0%). F2S held genuine users at other sizes (FRR 11.7% at ×2 and at ×0.5,
  against F2's 65.0% and 55.0%; 6.7% at ×1), and its impostor acceptance no longer depended on size
  (17.6% raw, 17.5% rescaled to the target's step). But it let in about twice as many impostors as F2
  (17.6% against 9.3%, above the 14.3% the rule allowed, and above F2's 12.5% with impostors rescaled).
  A second pre-registered test, F2S-N (the sizes ×0.71, 1 and 1.41 only, everything else the same;
  `run_f2s.py --arm f2s-n`, `artifacts/phase7/f2s_n_result.txt`), met three of the four conditions
  (FRR 6.7% at ×1, 31.7% at ×2, 35.0% at ×0.5; FAR 13.7% raw) but not the fourth: with impostors
  rescaled to the target's step it let in 14.5% against F2's 12.5%. Neither was adopted, and the live
  rule stays F2. `validate_f2s.py` checks the serving code against the rule written out independently,
  and the refusal of heads trained on another cohort or other sizes.
- Threshold rule MIN80 (rule `f2-sm-loso-p20-min80-33of60`, live since 2026-12-01): the owner's product
  decision of 1 Dec 2026, against its pre-registered result. The F2 head is unchanged. The threshold is the
  lower of the 20th percentile of the leave-one-sample-out scores and the head's 80th percentile on the
  cohort rows it never trained on (the 4000 − 880 rows of `f2_cohort.npz` not drawn as its negatives,
  returned by model-api as `cohortLevel80`), so a threshold can come down to where about 20% of other
  people's windows score above it, and never goes up. Why: the leave-one-sample-out threshold measures the
  user against his own held-out samples, and samples made in one sitting are near copies of each other, so
  it comes out high; the owner's one-morning profile of 1 Dec had 0.77 and turned down a check whose median
  score was 0.63, while his profile from dots of five days had 0.26 (and MIN80 barely moves it, 0.25).
  Pre-registered on 1 Dec 2026 (COORDINATION.md) and measured on the paper's protocol
  (`analysis/phase7/run_f2s.py --arm min80`, `artifacts/phase7/min80_result.txt`; 19 development users,
  60-window decisions): FAR went from 9.3% to 15.7%, above the 11.3% its rule allowed, so the rule did not
  adopt it; FRR fell from 10.0% to 8.3%, from 65.0% to 36.7% at twice the movement and from 55.0% to 28.3%
  at half; with impostors rescaled to the user's step FAR went from 12.5% to 17.2%; per-user AUC is
  unchanged at 0.968 (the threshold does not enter it); 14 of 19 thresholds came down (mean 0.44 to 0.24).
  The owner adopted it knowing the cost, about one impostor decision in six accepted against one in
  eleven. A training answer without `cohortLevel80` (a model service from before it) keeps the p20.
  `validate_min80.py` checks that the served value equals the evaluated one. The paper and the thesis keep
  F2's numbers.
- Per user (server, S1, 2026-09-23 to 2026-09-26; still in `api.py`, selected by
  `MOUSE_HEAD_SCHEME = "s1"` in `lib/mouse.js`): base → `embedding` → Dense(2, softmax), `conv1` and
  `bn1` frozen, fine-tuned with Adam 3e-4, 15 epochs, batch 32, early stopping 6; negatives = 2 ×
  positives from `data/mouse_only/Mouse_A5_W50_base.h5` (base users only). One call
  (`train_user_loso_payload`) trains 8 leave-one-sample-out fold models and then the final model on
  all 8 samples (about 2.5 min). `validate_loso.py` reproduces the stored P1 Method-B scores exactly.
- Per user (extension): head only on the frozen `embedding`, trained in the page
  (`extension/src/mouse-model.js`); negatives are the same 660 base-user windows, bundled as
  precomputed embeddings (`extension/data/mouse-impostors.json`). Experiment G: no measurable
  accuracy cost against the server.

## Decision

- Server (F2 since 2026-09-26, rule `f2-loso-p20-33of60`; the same rule S1 used): per-user
  threshold = 20th percentile of the user's leave-one-sample-out scores; a window is low below it;
  suspicious when 33 of the last 60 windows are low. Each profile stores both tables (out-of-sample
  and in-sample) for q ∈ {1, 2, 5, 10, 15, 20, 30, 40, 50} and the rule it was trained for
  (`decision_version`); a profile from an earlier rule is rebuilt from its stored samples, never
  scored against this vote.
- Evidence for F2 (protocol L, pre-registered; `docs/recovery/RESULTS_L_stageC.md`): on the untouched
  Bogazici users it was non-inferior to S1 (per-user AUC of 33-window decisions +0.0203 [+0.0039,
  +0.0376], better for 12 of 19) and better on pooled EER (-7.76 points [-10.93, -3.19]); on the 19
  development users no difference was detected (-0.0019 [-0.0162, +0.0127]). At this rule on Bogazici
  it prompted more than S1 (median 0.76 against 0.33 prompts per minute of movement) and caught more
  impostor runs (72% against 53%). Both are weak there (per-user AUC about 0.72-0.74, against about
  0.96 on SapiMouse): the SapiMouse-trained network transfers poorly to other hardware and tasks.
- S1 (2026-09-23 to 2026-09-26): on the untouched first lockbox (P6, 20 users) it caught 95.0% of
  40-s impostor runs (2 users below 80%) at 0.33 genuine prompts per minute of movement, against
  77.1% (8 users below 80%) at 0.17 for the rule it replaced (q = 1 of the in-sample scores, 30 of
  60, from Experiment I). The pre-registered P6 test did not adopt S1 (prompt increase +0.15 [0.00,
  +0.31] against a +0.10 margin): S0 stands in the record and S1 was deployed as the owner's
  disclosed deviation (RUN_LOG).
- Extension (unchanged): q = 2 of its in-sample scores, suspicious when the mean of the last 60
  scores is below the threshold (Experiment I: 0.22 prompts/min, 87.3% caught).
- History of the server point: the pre-registered rule of Experiment I required ≥ 90% capture and
  would have kept Experiment F's point (q = 5, 12 of 20: 2.85 prompts/min, 99.4% caught); the
  owner chose the comfort-first q = 1, 30 of 60 (0.29/min, 86.5%), which S1 replaced. Experiment H
  kept that recipe's threshold on in-sample enrolment scores (held-out validation windows and the
  first 55 windows of use cost capture beyond the 5-point margin); protocol J's P1 then measured the
  leave-one-sample-out source that S1 uses. The extension's point (q = 2, mean of 60) is also a
  comfort-first owner decision (G's pre-registered point: q = 10, 14 of 20: 1.95/min, 100%).
- 60 windows = 640 steps ≈ 17 s of movement. One suspicious decision = one passkey prompt in every
  client (gateway `MOUSE_STRIKES_TO_LOCK = 1`); the buffer restarts after a prompt.
- Every scored check is logged in ca-service `mouse_decisions` (window count, threshold, low
  windows, rule, verdict, scores) to measure prompts per minute on real users.

## Enrolment

- Server: 8 samples × 55 windows = 440. Four come from the pad (about a minute of its tasks). From 2026-11-27 the other
  four came from the user's ordinary use in the same session (the next point); since 2026-11-30 they come from a work
  session of four everyday tasks right after the pad (the point after it), and `MOUSE_ENROL_FROM=use` restores
  ordinary use. A pad sample saves itself when complete; the SDK and demo show "Sample k of 4" (pips and time left).
  Each sample must show a step-size interquartile range ≥ 5 px. `MOUSE_ENROL_USE_SAMPLES=0` on ca-service restores the
  enrolment of eight pad samples.
- Half of the enrolment from ordinary use (2026-11-27). A profile from one sitting on the pad turned its own user down
  at every check: the owner's of 25 and 27 Nov (thresholds 0.79), and, replayed, his six dot-pad samples of one sitting
  in September (0.55). On the pad he moved slowly and exactly (median step 4.1 px, 17% of steps under 2 px); in
  ordinary use not (7.3 px, 3.5%). What had accepted him before was samples spread over days, never the pad: six dot
  samples over four days asked 0.20 times per minute on the same checks. The comparison was fixed in COORDINATION.md
  before it ran (`services/model-api/analysis/phase7/run_onesit*.py`, `artifacts/phase7/onesit_*`): on his 558 checks
  of 22-24 Nov a profile from one pad sitting asked at every check; one of four pad samples and four samples of his
  ordinary use (and one of eight samples of ordinary use) asked for no passkey on his other days, where the mixed
  profile then live asked 6 and 4 times, and caught 87% of the 20 held-out SapiMouse users and 94-97% of the free use
  of the 10 Balabit users (the mixed profile: 79.9/76.5% and 63.5/26.0%, raw/scaled to his step). One genuine user,
  test days close together, Balabit recorded over remote desktop.
  How it works: after the pad's fourth sample ca-service answers the user's checks, which no model can score yet, by
  collecting their windows (`lib/mouse.js` `collectUse`, table `mouse_use_windows`): each distinct window once, in the
  order it arrives, a sample cut every 55, as the comparison cut them. Each client's first check of a collection is
  only remembered (since 29 Nov): it carries the page's last 60 windows, movement from before. In the owner's first
  enrolment with this flow (28 Nov, the demo site with the extension) that check held the pad's own last movement, and
  the first sample of "ordinary use" moved as the pad does (median step 4.1 px and 15% of steps under 2 px, like the
  pad's 4.0-5.8 px and 15-21%; the other three 5.8-6.1 px and 4-6%). Replayed through this code with the real model
  service (`services/ca-service/scripts/replay_enrol_use.js`), his checks of 23 and 24 Nov gave the same 220 windows
  and the same thresholds as the comparison (0.3393 and 0.3601, difference 0) before that rule; with it the samples
  begin after the first check and the thresholds are 0.4243 and 0.3624. The comparison run with the same change
  (`analysis/phase7/run_onesit_skipfirst.py`, `artifacts/phase7/onesit_skipfirst_result.*`) still finds both mixed
  profiles acceptable: 1 request in 11.5 min of his other days and none in 4.6 min, against the profile M's 6 and 4,
  and 87-88% of the SapiMouse impostors caught, raw and scaled.
  The pace (since 29 Nov). That first enrolment took its samples of ordinary use from about a minute and a half of
  continuous movement; the profile (threshold 0.62) accepted him the same evening, one passkey request in 60 checks,
  and turned him down the next morning, three in eight, when his movement had longer and faster steps and more small
  ones than that minute held (median 6.1 px, 12.5% under 2 px, 90th percentile 22 px; the samples 6.0 px, 5%, 12 px).
  The comparison's samples came from minutes of work. So the windows are now taken at a pace: of each check, the new
  windows the bucket allows (20 at most at once, filling with one sample's worth in three minutes;
  `MOUSE_USE_MINUTES_PER_SAMPLE`, 3, 0 = none), the newest first, and a window not taken when it came is never taken.
  Four samples then cover at least about twelve minutes of ordinary use in the same session; the pad's last answer says
  so (`useMinutes`) and the SDK's window after the pad tells the user. The same rule on his checks of 23 and 24 Nov
  (`replay_enrol_use.js` through the product code; `analysis/phase7/run_onesit_pace.py`, results in
  `artifacts/phase7/onesit_pace*_result.*`, the two giving the same thresholds, 0.3953 and 0.3923): no passkey request
  in 11.5 min and in 4.6 min of his other days, against M's 6 and 4, and 87.4-88.1% of the SapiMouse impostors caught.
  22 Nov does not give four samples at this pace. The four samples wait in `mouse_topup_samples`, an hour at most, and reach the profile
  only through the confirmation, which the gateway calls with the step-up token of a passkey: the user's word that the
  movement was his. A lock drops what was collected and waits (`lib/lock.js`). Two clients of one user on the same
  movement (a site's own SDK and the browser extension on that site) would give it twice, a few steps apart, so while
  the extension is feeding (a check of its own in the last five minutes) only its windows are taken; the gateway says
  which client a check comes from by the request's origin (`useSourceAllows`). The clients record nothing new for it:
  they go on sending their checks, show how far the collection is (the SDK: the mouse row and a small card; the
  extension: its popup, the toolbar's mouse bar) and ask for the passkey at the end (the SDK: the card or the
  "+ train" window; the extension: a small request on the page that opens the gateway's page). The demo app's gate
  held a new user on the dashboard only while the pad's samples were missing (since 2026-11-30 also during the work
  session). Status and onboarding answers carry `phase` / `mousePhase`: pad, use (or work), confirm, training,
  enrolled. Tests: `services/ca-service/test/enrolUse.test.js`
  (SQLite and PostgreSQL), `services/gateway/test/topUp.test.js`, `apps/demo/test/mouseGate.test.js`,
  `extension/scripts/e2e_headless_sdk_mouse_use.mjs`, `unit_worker_mouse_use.mjs`, `e2e_headless_ext_mouse_use.mjs`;
  `e2e_headless_sdk_mouse.mjs` keeps the SDK working against a server that takes eight pad samples. Since 2026-11-30
  this collection serves a first enrolment only with `MOUSE_ENROL_FROM=use`. A trained profile's top-up used it from
  27 to 30 Nov and since then takes the work session's tasks (see "More samples for a trained profile" below).
- The work session (2026-11-30). The owner, 29 Nov: watching a user's ordinary use cannot make him behave naturally;
  design tasks that bring his natural movement out. Measured that evening on his laptop: in the three minutes after his
  pad samples his movement was filling time, median step 13 px (his first sample of "ordinary use" 16.6 px), where his
  ordinary use of 22-29 Nov was 5.4-7.3 px and his new pad samples 5.0 px. So the second half of a first enrolment is
  now a work session in the same sitting, right after the pad (`sdk/guard.js` `mouseWorkFlow`; ca-service
  `MOUSE_ENROL_FROM=work`, the default). The enrolment window grows to the page and gives four everyday tasks, one
  sample each:
  - a shop: two goals of four (the cheapest headphones rated 4 stars or more, where the cheapest pair has 3.5; a lamp
    under $40; the backpack with the most stars; the cheapest mug), then the checkout;
  - a mail inbox: drag the travel messages into their folder, plus two of three (star a bill, open a message and its
    link, archive a newsletter);
  - a news article: select the sentence that says when the bridge opened (since 30 Nov any part of it that holds the
    date counts too: the owner's "The bridge finally opened in October 1961" was refused), plus two of: double-click a
    name, select a number, open a related article;
  - account settings: two goals of five (switches, a dropdown, radio buttons, a slider, a colour), then save.
  Nothing is highlighted, so the user searches, reads and decides as in his work. Every goal is verified from the
  app's state (the cart, the folders, the selected words, the saved values), so moving alone fills nothing. Orders,
  prices and goals are drawn anew each run, and the tasks follow the panel's language (Arabic right to left). Each
  sample is exactly 55 windows taken evenly across its task by the pad's own recorder, sent with `source: "work"`. A
  refused sample restarts the task; a goal can be skipped after 45 s and an extra goal replaces it; goals done before
  55 windows bring one more. Outside the onboarding the session can wait ("Continue later"): the samples on file stay,
  and the panel's mouse row ("enrolment continues — click to go on") opens it again at the next task, chosen by the
  count on file (after a partial expiry or a lost answer an app can come twice). Left while the model is built, the
  panel follows the build and switches the mouse on once it is there. `Continuum.confirmMouseSamples()` (the
  extension's enrolment page, `connect.html`) never opens over the passkey prompt or the onboarding, and
  `Continuum.mouseEnrolment()` says "off" when the organisation turned the mouse off. ca-service takes a work sample
  only in phase `work` (409 `work_not_open` before the pad's
  four, `work_full` once four wait, `pad_full` for a pad sample after the pad), checks it as a pad sample, and keeps it
  waiting in `mouse_topup_samples`, whose new column `source` (work or use) keeps the two halves apart at a switch or a
  rollback. Checks in phase `work` collect nothing. The passkey's confirmation moves the four in and queues the model,
  and nothing else builds a first model: a first enrolment's pad samples are cut to their last 55 windows (one oversized
  pad sample used to build a model with no passkey), and a task, of a first enrolment or of a top-up, must be exactly 55. Enrolment samples, the confirmation, the
  collection from use, a lock, a reset and a top-up's opening run in one per-user transaction (`lib/userTx.js`, a
  PostgreSQL advisory lock), so nothing from around a lock or a reset is left waiting. The design was reviewed first
  as a working prototype with a live readout of what the model sees. The test's robot checks the mechanics only
  (`extension/scripts/e2e_headless_sdk_work.mjs`, English and Arabic; `services/ca-service/test/enrolWork.test.js`,
  SQLite and PostgreSQL). Not measured yet: a person's samples from the session. The reading rule is fixed in
  COORDINATION.md before the owner's enrolment is read.
- Steady sweeps are not scored (2026-11-30). The owner's first work-session profile (threshold 0.67) locked him at the
  start of use and after every passkey: nine locks in about twenty minutes. Every decision used the new profile, and
  most of his checks scored high (window medians 0.85-0.96); the locks came from stretches of steady movement, the
  pointer gliding at a near-constant speed with no aim (in one check 92% of the steps sideways, none up or down), as
  when it is shaken to be found after a passkey. Step size did not separate them (median 7 px in a rejected and in an
  accepted check). Windows of step variability at most 0.6 with at most 6 speed bursts: none of his eight samples'
  windows hold such movement (2%), his profile turned down 91% of them against 28% of his other windows that morning,
  they were 3% of his ordinary use of 22-24 Nov by a stricter test and 12% by this one, and under 1% of the impostors'
  windows (the 20 held-out SapiMouse users 0.8%, the 10 Balabit users 0.7%, at most 6.6% for one user;
  `services/model-api/analysis/phase7/sweep_share.py`). Left unscored (and untrained on) as near-still windows are, a
  replay of that morning's 75 checks keeps none of the nine locks (10 checks wait for more windows instead), at the
  cost of a few seconds more before a verdict; an impostor must still aim and click to act on a page, and those windows
  are scored. Decided on one person's morning, after his locks were seen: the reading rule of 30 Nov is amended in
  COORDINATION.md before it is read.
- The pad (`sdk/guard.js` `mouseTasks`, 2026-11-24) asks for short tasks in place of one dot to chase, in shuffled
  rounds of nine kinds: click a dot near or far, click numbers in a row, double-click a word, select words by
  dragging, drag a handle along a bar (across or down), click a thin bar at a mark, follow a text with the pointer,
  pick from a menu, drag a card into a box. A sample is saved once it holds 55 windows and four finished tasks, as
  its last 55 windows, so movement without the tasks saves nothing; a task still open after 18 s can be skipped and
  then does not count. Why: the dot taught long, fast hops only. In the owner's browsing of 22-24 Nov the median
  step was 5.4 px against 10.6 px in his dot samples, a window covered half the path, and his own profile turned
  31% of those windows down (2% once rescaled to his enrolment's size). Recording, windows and the server's checks
  are unchanged. Test: `extension/scripts/e2e_headless_sdk_mouse.mjs`, where a robot does every kind of task with
  real mouse input, in English and Arabic.
- The pad's shape and directions (2026-11-25). The first task pad ran sideways: in the owner's seven samples from it
  64% of the steps were sideways, 24% slanted and 12% up or down, a window travelled 63 px up and down, and 3% of the
  steps were 25 px or longer; his real use the same day (1,897 windows) was 41 / 35 / 24, 188 px and 9%. The pad was
  a strip up to 1100 px wide and half the window high, and its texts, bars and hops ran across it. Now the samples'
  card is as tall as the window with one row above the pad and one below it, and the pad is at most 1.8 times as wide
  as the height left for it; a hop's direction is drawn first (a quarter sideways, the rest slanted or up and down)
  and the hop shortened to fit; half the texts are set as a list, one word a line; both bars stand upright every
  other time; half the cards are dropped a good way above or below. Measured with the test's robot, whose straight
  moves show what the tasks ask for (14 samples each): 68% sideways, 24% slanted, 7% up or down and 127 px up and
  down a window before; 45%, 38%, 18% and 195 px now. The test holds the sideways share to 62% at most. Not measured:
  a person's samples on the new pad.
- The whole pad and the range of the user's movement (2026-11-29). The owner: the pad has room and its tasks do not
  use it (numbers to click close together, words set one under the other); and his pad samples of 28-29 Nov were finer
  and slower than his ordinary use (median step 4.0-5.8 px against 5.4-6.1, 15-21% of the steps under 2 px against
  5-12.5%, 90th percentile 18 px against 13-22). The pad (`sdk/guard.js` `mouseTasks`) now has ten kinds: a ring after
  ISO/TS 9241-411's multi-directional tapping task (Soukoreff & MacKenzie 2004, Int. J. Human-Computer Studies 61),
  five or seven circles evenly round a circle clicked across it, its size and the circles' size changing from ring to
  ring; dots one at a time anywhere on the pad, as in SapiMouse's click game; cards dragged a middling or long way in
  any direction; and the page-like tasks, each begun a chosen way from the pointer, the numbers spread over the pad and
  the texts mostly in wide lines (a list one time in four). What comes next is chosen from what the user did: every
  movement between two presses or releases of the button on the pad is counted by direction (eight) and distance
  (under 150 px, 150-400, 400 or more), and the next targets go where that count is furthest below the mix wanted, in
  the parts of the pad used least so far. The mix: every direction, each side as its opposite, a little more across
  than up and down (37 / 37 / 26% of the movements across / slanted / up or down, so that the steps come out near his
  real use's 41 / 35 / 24; every direction alike gave the robot's steps 35 / 43 / 22); short / middling / long 20 / 45
  / 35%, a long way that does not fit the pad in a direction (up and down a laptop's pad of about 400 px) counted as
  middling; round targets small / middling / large 10 / 45 / 45%; six words of text to follow (fine, slow steps, which
  small targets and long reading give, were what his samples had too many of). As built, this mix came from a switch on
  the pointer's pace: 30 / 45 / 25%, smaller targets and nine words until more than 15% of the steps on the pad were
  slower than 300 px/s (about 2 px a step at the owner's 150 or so events a second). The robot turned it on in every run
  (47% of its steps), so the numbers below are this mix; with the switch off the same robot gave 32 / 53 / 15% and a
  median of 255 px. The switch was not kept (2026-11-29): its thresholds come from one laptop and no one's samples on
  this pad, and a pad cannot know a new user's ordinary pace before it has seen it, so a user who always moves slowly
  (a touchpad) would be asked for movements unlike their own use. The mix is the same for everyone. Rounds still hold
  every kind once, the next kind drawn with more weight where its movements are missing; recording, the 55 windows
  and four tasks a sample needs and the skip are unchanged. The test's robot now moves as a person does in its timing
  (Fitts' law, a bell-shaped speed, a correction at the end; `extension/scripts/lib/pad-robot.mjs`), paced at a
  mouse's rate for the measurement (it reached 45 events a second, so its step sizes are not a person's). On a stage of
  880 x 395 px (the test's 1280 x 900 window), 14 samples each, the pad of 25 Nov then this one: movements between clicks
  short / middling / long 39 / 50 / 11% then 23 / 53 / 24%, median 178 then 297 px; right 16 and left 22% then 19 and
  18%, up-left 6 then 9% (every direction now 8-19%, each within 2 points of its opposite); the middle 90% of the
  presses across 74% x 73% of the pad then 82% x 81%; steps' median 5.0 then 6.0 px, 90th percentile 17.5 then 22.4 px,
  25 px or more 4 then 8%; their directions as the model sees them 42 / 35 / 23 then 39 / 38 / 24, and 174 then 222 px
  up and down a window. On a stage of 1208 x 617 px (a 1920 x 1080 window, `PAD_WINDOW=1920,1080`): short / middling /
  long 34 / 42 / 24% then 22 / 43 / 35%, median 189 then 290 px; the presses across 75% x 79% then 82% x 80%; steps'
  median 6.0 then 7.1 px; directions as the model sees them 40 / 38 / 21 then 36 / 39 / 25. So the long share is set
  by the pad's size as much as by the tasks: on the laptop-sized pad a long way fits only across or slanted.
  `e2e_headless_sdk_mouse.mjs` holds the first set (`PAD_MEASURE_ONLY=1` measures another copy of guard.js with
  `GUARD_FILE`). Not measured: a person's samples on this pad.
- More samples for a trained profile (2026-11-25, "Add samples" on the trained screen). The first enrolment stays in
  one session (the owner's decision), and what a one-sitting profile lacks can be added on another day: the passkey,
  then four samples, then the passkey again (2026-11-26), and the model is rebuilt from the newest eight samples,
  half new and half earlier. From 2026-11-27 to 11-30 the four were samples of ordinary use, collected from the checks
  the profile accepted while the top-up was open. Since 2026-11-30 they are the work session's guided tasks (the
  owner's decision: samples never come from real use; a first enrolment stays in one sitting; what had accepted him
  before, measured 27 Nov, were samples from more than one sitting, so "+" on another day adds four guided tasks behind
  the passkey). The passkey that buys the gateway's grant opens the top-up at ca-service (`/v1/mouse/topup/open`) for an
  hour; while it is open the enrolment route takes a task of exactly 55 windows sent with `source: "work"`, checked as
  a task of the enrolment's work session (window count, step spread, no repeated movement, also against the tasks of
  the same top-up, with the same answers), and stores it in `mouse_topup_samples` with source `work` (200, with `topUp`:
  open, until, added, needed 4, ready, mode `work`). The open top-up is the gate, with the grant or without; a pad
  sample is never a top-up sample now, and without an open top-up a trained profile answers `already_enrolled`. A
  top-up that has its four answers `topup_full`. The checks give a top-up nothing; their answers and the status carry
  the same `topUp` while it is open (`topUpMode` says `work` at any time), so a page can show how far it is. The four
  wait until the second passkey, which moves them in and rebuilds the model from the newest eight (the four samples
  before them and the four tasks), and a sample is deleted once it has waited a little over an hour; a lock drops
  what waits, and a new opening or a reset too. A top-up's samples of ordinary use left waiting by the version before
  are not counted. There is no setting that brings the collection back for a top-up. The second passkey is there
  because the top-up stays open long after the first: for one day the fourth sample rebuilt the model by itself, so
  whoever sat down in that time could finish the samples and the profile learned them. Tests:
  `services/ca-service/test/topUp.test.js`, `enrolWork.test.js` and `enrolUse.test.js` (SQLite and PostgreSQL),
  `services/gateway/test/topUp.test.js`. Not measured: whether a top-up lowers the requests of a user other than the
  owner, nor a person's top-up tasks.
- What the pad does not settle (2026-11-25): a profile built from one short sitting. The owner's eight samples of one
  sitting gave a threshold of 0.79 and turned down all his ordinary movement minutes later (two passkey requests in
  five checks); his sample from the old dot pad in that sitting was as slow as the task samples (median step 5.1 px
  against 4.0, and 7 to 15 px in his dot samples of earlier days), so the sitting, not only the pad, set the pace.
  The mix of four of those samples with four from earlier days (threshold 0.2556) asked for no passkey in his next
  166 checks (17 of 60 low at the median, 27 at most, 33 needed).
- ca-service stores samples; once the total reaches 440 it queues training in its durable training
  queue (`training_jobs`, one job at a time) instead of training inside the request, and every
  extra sample queues a rebuild. The model is always trained on the user's latest 440 windows, in
  time order. The enrolment reply is 202 with `training: true`; clients poll `/status`, which
  reports `training`, `trainingError`, `sampleWindows`, `samplesRequired`, `samplesOnFile`,
  `voteN`, `voteK`, `thresholdPercentile`, `thresholdSource`. The profile stores the threshold,
  both percentile tables, the feature version and the decision rule; 7-column clients are refused.
- `services/ca-service/scripts/retrain_mouse_profiles.js` retrains every stored profile when the
  recipe or the operating point changes; a profile it misses is rebuilt from the queue the next
  time its status or a check is read.
- Stored 7-column windows convert exactly to the current representation (|col| × 1920):
  `services/ca-service/scripts/migrate_mouse_a5.js` (server), `fromRetired7` (extension).

## Channels are not fused

Keystroke and mouse decide independently; either may request the passkey. Score-level fusion
needs a corpus in which the same people contribute both modalities.
