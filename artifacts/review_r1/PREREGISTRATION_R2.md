# Pre-registration R2: the two published methods under the paper's protocol (reviewer comment 2, 17 Dec 2026)

Written and hashed, with `run_orig.py` and `analyze_orig.py` (services/model-api/analysis/review_r1/), before any of these
runs. An addition to PREREGISTRATION_R1.md, whose runs it does not touch. The paper's networks, settings, people and
published numbers stay as they are. The results are reported whatever they show.

## C1. Typing: the design of Lu et al. [1] against the paper's

**Same for both:** the 99 KeyRecs owners, the windows, the temporal 70/30 split with the five-window gap, the validation
block, the negatives drawn from 200 Aalto participants, the seeds, all 98 other participants as impostors (first 150
windows), decisions of twenty windows in disjoint blocks. These are the lines of `run_ks.run_target` as run in experiment
IM, whose stored scores are the paper's numbers (0.965; 13.0%; 3.3%; 8.3%).
**Lu et al.'s design:** the same architecture with fresh weights for each user and every layer trainable, at most 1,000
epochs (the number their Section 5.2 gives), early stopping with patience 10 and the best weights kept (they name no
stopping rule), Adam 3e-4, batch 16.
**Check:** with the paper's design the script must reproduce the stored scores of the first owner. The owners may be split over
several processes, since each has its own seed and no time is measured here. Every process runs the check first.
**Reported:** per-user AUC (mean, 95% bootstrap interval), pooled EER, and FAR and FRR of both designs under both votes: more
than 3 of 20 windows below 0.50 (Lu et al.) and at least 10 of 20 (the paper). The paired AUC difference, paper minus Lu.

## C2. Mouse: the method of SapiMouse [2] against the paper's channel

**Same for both:** the 80 people who train the network, the two groups of evaluation people (the paper's 19 and the 20 set
aside), their recordings, the movement per decision (five blocks of 128 steps, 60 windows), the impostors (the other people
of the group, the first 1,536 steps of their one-minute sessions, the first 150 windows in the paper's channel).
**SapiMouse's method:** non-overlapping 128-event blocks, the fully convolutional network trained with its recipe on those
blocks, a one-class SVM for each user fitted on all blocks of the three-minute session, the mean score of five consecutive
blocks. Three networks, seeds 101 to 103, results averaged over them. Its enrolment uses the whole three-minute session,
as published, which is more movement than the paper's 440 windows.
**Threshold:** the paper of SapiMouse gives none, so the paper's own rule is applied: the 20th percentile of the user's
out-of-sample enrolment scores (the session cut into eight parts, each scored by a model trained on the other seven). The
10th percentile is reported beside it.
**Reported, for each group:** per-user AUC, pooled EER (scores put on the percentile scale of each user's enrolment, as in
the paper), FAR and FRR. The paired per-user AUC difference, paper minus SapiMouse, for each group and for both together.

## Reading rule

Bootstrap over people (10,000 resamples, seed 17). A difference in AUC is stated only if its 95% interval excludes zero,
otherwise the two are described as at the same level. FAR and FRR are described as a trade-off when one rises and the other
falls.
