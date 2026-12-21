# Pre-registration SM: the thesis mouse system on SapiMouse's own user split

Written on 2026-12-06 after the sanity check (step 1, section 6) and before the network is trained on the new split.
The owner decided on 6 Dec 2026 to follow SapiMouse (Antal et al. 2021, section V.A): users 1-72 train the network and
users 73-120 are the evaluation people. This file, `services/model-api/analysis/sm_split/sm_common.py`,
`train_sm.py` and `score_sm.py`, and every existing file they import or read (`sm_common.DEPENDENCIES`) are hashed into
`PREREGISTRATION_SM.sha256`. The scripts refuse to run if any of them differs, and the frozen runs also refuse unless
step 1 passed with exactly the same code.

## 1. Question

How does the thesis mouse system perform, with every setting unchanged, when its network is trained on SapiMouse's
training users (1-72) and it is evaluated on SapiMouse's evaluation users (73-120)? This is a measurement. No
hypothesis is tested, and nothing is compared statistically with the thesis numbers.

## 2. Split

- **Network:** all 72 users of 1-72, as `train_fs.py` uses every user outside its holdout. Each user's 3-minute session
  (the first file in sorted order, as in `train_fs.py` and SPLIT_J) gives the training windows (first 80% of steps) and
  the validation windows (last 20%). The 1-minute session gives the identification test windows.
- **Evaluation people:** users 73-120. None of them enters network training, validation, the scaler fit or the cohort.
  The code asserts this.
- **Targets:** the users of 73-120 who meet SPLIT_J's eligibility rule (at least 440 windows in the 3-minute session
  and at least 150 in the 1-minute session). The rule is computed from SPLIT_J's counts, and the counts are re-checked
  against the windows the code builds: **38 people**.
- **Impostors for each target:** every other user of 73-120, using the first 150 windows of that user's 1-minute
  session, as `l_common.score_targets` builds impostor runs (47 runs per target). The 10 ineligible users (user75,
  user79, user80, user82, user87, user94, user97, user98, user99, user114) are impostors only, as user98 was in the
  thesis. Four of them (user75, user80, user82, user87) have 440 enrolment windows but fewer than 150 test windows.
  `score_fs.py`'s own target rule (enrolment only) would have made them targets; this run does not.

## 3. Frozen settings (experiment FS, the system the thesis reports, unchanged)

- A5 input (|dx|, |dy|), windows of 50 steps with stride 10, the deployed step filter.
- FCN arm B6 (128/256/128 filters, GAP), seed 101. SapiMouse's recipe: Adam 1e-4, batch 16, 100 epochs,
  ReduceLROnPlateau(val loss, 0.5, 50, min 1e-6), and the weights with the lowest validation loss
  (`train_fs.train_sapimouse`, imported).
- FeatureScaler fitted on the training windows of users 1-72 only.
- F2 path (`l_common.score_targets`, imported):
  - the frozen network's GAP output;
  - the cohort of users 1-72, 40 windows each from the 3-minute session (seed 7);
  - per target, a logistic head (C = 1) on the first 440 windows of the 3-minute session against 880 cohort windows
    (seed 21);
  - the genuine stream is the whole 1-minute session;
  - the threshold is the 20th percentile of the leave-one-sample-out scores (samples of 55 windows, 4 purged on each
    side).
- Decision: the passkey is asked when at least 33 of the last 60 windows are below the threshold. The live loop checks
  every 6 windows and empties the buffer after a request.
- Implementation only (not settings): image `continuum-ci/model-api:local` (Python 3.11.17, TensorFlow 2.15.0,
  scikit-learn 1.5.0, NumPy 1.26.4). Training uses 8 intra-op and 2 inter-op threads (container: 10 CPUs, 4 GB).
  Scoring uses 6 intra-op threads (container: 6 CPUs, 4 GB), like step 1.

## 4. Groups

- **PRIMARY (27):** the eligible people of 73-120 who are not SPLIT_J development users, so they were never used to
  choose any setting. They are 7 SPLIT_J lockbox-1 users (user73, user78, user90, user92, user93, user95, user103) and
  20 SPLIT_J base-training users (user74, user76, user77, user81, user83, user84, user88, user96, user100, user102,
  user105, user106, user109, user110, user112, user113, user116, user117, user118, user120).
- **SECONDARY (38):** all eligible people of 73-120, the same people as SapiMouse as far as the 440-window enrolment
  allows. It is labelled as containing the 11 SPLIT_J development users the settings were tuned on (user85, user86,
  user89, user91, user101, user104, user107, user108, user111, user115, user119).
- **DESCRIPTIVE (12):** the eligible base-training people outside K3's lockbox 2, never targets in protocols J and K
  or in the thesis numbers (user74, user76, user77, user83, user84, user102, user106, user110, user113, user116,
  user118, user120). Five of them (user76, user77, user84, user106, user113) were base-val targets in protocol L's
  selection of a metric embedding that was not adopted. No F2 setting was chosen on them.

## 5. Measures (per group)

- Everything `fs_paper_numbers.py` gives (its `numbers()`, imported). This covers N = 15, 33 and 60 windows (the thesis
  rows) and N = 9, 34 and 60 (its table rows), with K = ceil(0.55 N):
  - FAR and FRR on step-disjoint decisions, pooled over the group's targets;
  - the pooled EER of the pct statistic;
  - the mean per-user AUC;
  - the live loop: genuine requests per minute, users never asked, impostor runs caught, mean time to catch;
  - the single-window mean AUC and EER.
- The mean per-user AUC at 60 windows, with a 95% bootstrap interval over the group's targets (10,000 resamples, seed
  17; `score_fs.boot`).
- The network's identification top-1 on the 1-minute sessions of users 1-72 (chance 1/72).
- Reference only, not tested against: the thesis development numbers (19 users, `artifacts/phase7/fs_paper_numbers.json`)
  and their interval from step 1.

## 6. Step 1, done before this file was written

The new scripts were pointed at the thesis configuration: the stored network `artifacts/phase7/fs/fcn_sapimouse_j80`,
the base-80 scaler and cohort, the 19 development targets and the 20 development users as impostors.

- `train_sm.py --check-orig`: on the base-80 users, its data equal `train_fs.load_data` array for array (43,142
  training and 10,583 validation windows), and the scaler equals the reference base-80 scaler.
- `score_sm.py --config orig`: the scores equal the stored FS scores exactly (maximum absolute difference 0). The numbers
  equal `fs_paper_numbers.json` exactly, and every thesis value is reproduced:
  - 60 windows: AUC 0.968, FAR 9.3%, FRR 10.0%, EER 8.7%;
  - 33 windows: 11.8 / 11.8 / 10.9% / 0.961;
  - 15 windows: 12.6 / 15.1 / 13.4% / 0.941;
  - single window: AUC 0.872, EER 19.7%;
  - live loop: 0.37 requests per minute, 97.0% of impostor runs caught, 17.8 s to catch.
  - The development group's per-user AUC at 60 windows is 0.9677 [0.9453, 0.9866].
- Records: `artifacts/sm_split/sanity/`.

## 7. Rules, fixed now

- Results are reported as they come. No setting changes after they are seen.
- One run. A crash that leaves no result is re-run once and logged. A bug fix is logged, and both runs are reported.
- Smoke tests run the code end to end with a 1-epoch network before the hashes are stored. Their outputs go under
  `artifacts/sm_split/smoke/`. They are not results.
- Nothing deployed, and no paper or thesis text, changes from this experiment without the owner's decision.

## 8. Notes

- The 7 lockbox-1 and 8 lockbox-2 users among the targets were opened before, in protocols J and K. After this run none
  of the 38 targets is untouched.
- Users 1-72 include 8 SPLIT_J development users and 13 SPLIT_J lockbox-1 users. They now train the network.
- Each target here faces 47 impostor runs, against 19 in the thesis. Rates such as FAR and runs caught are shares and
  stay comparable, but the two groups differ in people and in network, so the reference column is context only.
