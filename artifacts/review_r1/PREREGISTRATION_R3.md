# Pre-registration R3: the personal typing model under the short training limit (18 Dec 2026)

Written and hashed, with `run_sb.py` and `analyze_sb.py` (services/model-api/analysis/review_r1/), before any full run and
before `analyze_ft.py` (part A) was run. Owner, 18 Dec 2026: approved this run after the timing run, "to be 100% sure",
with its result reported whatever it shows.

## Why

The submitted paper says that the fine-tuned base model trains 1.5 to 1.6 times faster than a network trained from scratch.
That figure compared the fine-tuned model under its own limits (at most 30 epochs, patience 6) with the scratch network
under other limits (100 and 10). Part A (PREREGISTRATION_R1.md) gives the three trainings equal limits of 100 and 10. Its
times so far show no shorter training with the convolution frozen: each epoch is shorter, more epochs are run.

One question stays open. The system trains under the short limits. Is the base model what makes these limits enough, or
would a network trained from scratch under the same short limits be as accurate? Part A cannot tell, since its limits are long.

## What had been seen when this was written

- Part A: the times and the epochs in the logs and part files, complete for 130 windows and for about 80 of the 99 owners
  with all the windows. No AUC or other accuracy of part A had been computed.
- Experiment SC (October 2026): fine-tuned base under 30 and 6 against scratch under 100 and 10, mean per-user AUC 0.911
  against 0.912 with 130 windows and 0.959 against 0.967 with all the windows (40 impostors each).
- R2: the paper's design 0.9645 against the network of Lu et al. trained from scratch with up to 1,000 epochs 0.9670.
- No training from scratch under the short limits had been run, except the smoke test of this script on the first two
  owners (mechanics only, `sb/smoke`). In it the FROZEN arm gave the stored epochs and scores of experiment EC for both
  owners at both sizes (largest difference 0.0).

## Design

Everything of part A is kept: `time_sc.prepare`, the 99 KeyRecs owners, the temporal 70/30 split with five windows dropped
on each side, the live validation split, negatives from 200 Aalto participants, seeds 1000 + owner, the random state reset
before each arm, Adam 3e-4, batch 16, the model with the lowest validation loss kept, impostors at test all 98 other owners
(first 150 windows each), 4 threads with deterministic operations, the three arms built by `run_ft.build`:

- SCRATCH: fresh weights, every layer trainable;
- FULL: the Buffalo base weights, every layer trainable;
- FROZEN: the Buffalo base weights, the convolution frozen (the paper's design).

**The one change:** at most 30 epochs and patience 6, the limits of the paper's personal typing model (its Table of
training settings), for all three arms.

**Sizes:** 130 windows and the whole enrolment block.

**No time is an outcome.** Several processes run at once and the charger does not matter. Each process leaves after ten
owners and is started again, for memory. A finished owner is never trained again.

**Check.** The FROZEN arm is the design of the paper's personal model as experiment EC trained it (the live validation
split). Its epochs and the owner's scores are compared with the stored models of that experiment
(`artifacts/phase7/ec/parts`), and the number of owners with the same epochs and the largest score difference are reported.
An earlier timing run on ten owners did not always give the stored epochs, so a difference is expected to be possible. The
three arms of this run are compared with each other whatever the check gives.

## Outcome and reading rule

**Outcome:** the mean per-user AUC of 20-window decisions for each arm and size (`analyze_ec.per_size`, as in part A).
Also reported: FAR, FRR and pooled EER of the same decisions, the epochs run (mean and standard deviation) and the number
of trainings that reached the 30 epochs.

**Comparisons:** the paired difference of the per-user AUC with a 95% bootstrap interval over owners (10,000 resamples,
seed 17) for FROZEN minus SCRATCH, FROZEN minus FULL and FULL minus SCRATCH.

**Reading rule, for each size:**
- The paper's design is said to be more accurate than training from scratch under the short limits only if the interval of
  FROZEN minus SCRATCH lies above 0. If the interval contains 0, the paper says that the two are as accurate under the short
  limits as under the long ones, and the base model is given no advantage. If it lies below 0, the paper says that training
  from scratch is the more accurate.
- A gain is attributed to the base weights if FULL minus SCRATCH also lies above 0, and to freezing only if FROZEN minus
  FULL lies above 0.

**Secondary:** for each arm, the per-user AUC under part A's long limits minus the AUC under the short limits, with the
same interval. The short limits are said to cost an arm accuracy only if this interval lies above 0.

**Where it is reported:** Section 4-3 of the revised paper and the reply to reviewer comment 8, whichever way it comes
out. The thesis and the defence slides follow the same result.

The analysis runs once (`analyze_sb.py` refuses to run when `sb_result.json` exists).
