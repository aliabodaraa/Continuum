# Pre-registration R1: two measurements asked for by the journal's reviewer (17 Dec 2026)

Written and hashed, with `run_ft.py`, `analyze_ft.py` and `score_g2.py` (services/model-api/analysis/review_r1/), before
any full run. Owner, 17 Dec 2026: approved both measurements and reporting them whatever they show. The revision rests on
the SUBMITTED paper: its network, settings, people and published numbers stay as they are.

## A. Training time of the personal typing model (reviewer comment 8)

The submitted paper says that fine-tuning the base with its convolution frozen trains 1.5 to 1.6 times faster than
training from scratch. That measurement used 10 owners, one run each, and different limits for the two arms (30 epochs and
patience 6 against 100 and 10). The seconds per epoch were about equal, so the gain may come from the limits. The reviewer
asks for equal settings and data.

**Data:** experiment SC's, unchanged (`time_sc.prepare`): the 99 KeyRecs owners, the temporal 70/30 split with five
windows dropped on each side, the live validation split, negatives from 200 Aalto participants (twice the owner's windows),
seeds 1000 + owner. Impostors at test: all 98 other owners (first 150 windows each), as in the paper.

**Arms, one difference at a time:**
- SCRATCH: the same architecture, fresh weights, every layer trainable (the design of Lu et al.);
- FULL: the Buffalo base weights, every layer trainable;
- FROZEN: the Buffalo base weights, the convolution frozen (the paper's design).

**Equal settings:** Adam 3e-4, batch 16, sparse categorical cross-entropy, at most 100 epochs, early stopping on the
validation loss with patience 10 and the best weights restored. The random state is reset to the owner's seed before each
arm. The three arms of an owner run one after the other in the same process, in an order that rotates with the owner.

**Enrolment sizes:** 130 windows (five passages) and the whole enrolment block (about 300 windows).

**Timed:** building the model and fitting it. Environment: Docker container (Debian 13, Python 3.11, TensorFlow 2.15, CPU
only, 4 threads) on an Intel Core i9-14900HX laptop; one training at a time. One unrecorded training comes first.

**Reported for each arm and size:** training time, epochs and seconds per epoch as mean and standard deviation over the 99
owners (one training per owner and arm); per-user AUC of 20-window decisions (mean, as in experiment SC).
**Comparisons:** FULL against FROZEN (the effect of freezing) and SCRATCH against FROZEN (the effect of the paper's design).
Time: the ratio of the mean times with a 95% bootstrap interval over owners (10,000 resamples, seed 17). AUC: the paired
difference with the same bootstrap.

**Reading rule:** a speed-up is claimed for a comparison only if the interval of its ratio lies above 1 at that size, and
is attributed to freezing only if FULL against FROZEN shows it. Otherwise the paper's sentence is corrected. AUC: a
difference is stated only if its interval excludes 0.

## B. The mouse channel on the 20 people set aside (reviewer comment 9)

SapiMouse has 120 people. The paper's split (SPLIT_J, fixed 15 Sep 2026) gives 80 to the network, 20 to the evaluation and
sets 20 aside. The paper's network never saw those 20 (exclude_j40.json).

**System:** exactly the paper's (experiment FS): network `phase7/fs/fcn_sapimouse_j80`, its scaler, the 80-person cohort,
440 enrolment windows, the 20th-percentile threshold, 33 low windows of 60. Nothing is trained or chosen again.
**Targets:** the set-aside people with at least 440 enrolment windows. **Impostors:** the other set-aside people, the first
150 windows of their one-minute sessions, as for the paper's 20.
**First,** the same script must reproduce the paper's numbers on its 19 people (0.968; 9.3%; 10.0%; 8.7%).
**Reported, whatever they are:** FAR, FRR, pooled EER and mean per-user AUC (95% bootstrap interval) at 9, 34 and 60 windows.

**Disclosure:** these 20 were scored once, on 18 Sep 2026, with earlier versions of the channel (protocol J, P6), and that
result supported moving to the present type of rule. They are described as people the network never saw, not as untouched.
