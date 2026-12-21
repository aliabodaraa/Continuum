# Experiment SM: the thesis mouse system on SapiMouse's user split

Pre-registration `artifacts/sm_split/PREREGISTRATION_SM.md` (sha256 92bb6cbe), frozen before training. Scripts: `services/model-api/analysis/sm_split/` (sm_common.py, train_sm.py, score_sm.py). Result: `artifacts/sm_split/sm_result.json` / `.txt`. Scores: `scores_SM.json`.

## What was run

- **Split (SapiMouse, section V.A):** users 1-72 train the network; users 73-120 are the evaluation people.
- **Network:** the thesis FCN (arm B6, A5 windows, seed 101), trained with SapiMouse's recipe on users 1-72 (39,416 training and 9,693 validation windows). Best epoch 28 of 100, 52 min. Identification top-1 on the 72 users' 1-minute sessions: **0.351** (chance 0.014; the thesis network on its 80 users: 0.387).
- **Channel, unchanged:** cohort = users 1-72 (40 windows each); 440 enrolment windows; threshold = 20th percentile of the leave-one-sample-out scores; passkey at 33 low windows of 60.
- **Targets:** the 38 people of 73-120 who meet SPLIT_J's eligibility (enrolment session >= 440 windows, test session >= 150). **Impostors:** every other user of 73-120, the first 150 windows of the 1-minute session, 47 runs per target. The 10 ineligible users are impostors only, as user98 was in the thesis.

## Results

| | PRIMARY (27) | SECONDARY (38) | DESCRIPTIVE (12) | Thesis development (19), reference |
|:--|:--:|:--:|:--:|:--:|
| Per-user AUC, 60-window decisions [95% interval] | 0.978 [0.960, 0.992] | 0.967 [0.947, 0.984] | 0.974 [0.944, 0.994] | 0.968 [0.945, 0.987] |
| FAR / FRR at the deployed rule (33 of 60) | 9.0% / 6.2% | 8.7% / 9.4% | 10.6% / 7.0% | 9.3% / 10.0% |
| EER, 60-window decisions (pooled) | 6.2% | 7.9% | 9.0% | 8.7% |
| 33 windows (19 low): FAR / FRR / EER / AUC | 9.5% / 6.3% / 8.0% / 0.971 | 9.5% / 10.3% / 9.0% / 0.960 | 11.5% / 8.9% / 11.3% / 0.965 | 11.8% / 11.8% / 10.9% / 0.961 |
| 15 windows (9 low): FAR / FRR / EER / AUC | 10.8% / 10.1% / 10.6% / 0.960 | 10.7% / 14.7% / 12.2% / 0.945 | 12.8% / 12.6% / 12.6% / 0.952 | 12.6% / 15.1% / 13.4% / 0.941 |
| Single window: AUC / EER | 0.910 / 15.6% | 0.888 / 17.9% | 0.899 / 17.2% | 0.872 / 19.7% |
| Live loop at 60: genuine requests per minute | 0.28 | 0.44 | 0.36 | 0.37 |
| Live loop at 60: users never asked | 81% | 76% | 75% | 79% |
| Live loop at 60: impostor runs caught | 95.4% | 95.8% | 94.0% | 97.0% |
| Live loop at 60: mean time to catch | 17.6 s | 17.6 s | 17.6 s | 17.8 s |
| Table rows, 34 windows (19 low): FAR / FRR / EER / AUC | 9.1% / 6.4% / 7.5% / 0.971 | 9.0% / 10.5% / 8.3% / 0.960 | 10.8% / 10.4% / 9.1% / 0.965 | 10.6% / 12.1% / 11.4% / 0.960 |
| Table rows, 9 windows (5 low): FAR / FRR / EER / AUC | 9.6% / 17.8% / 11.7% / 0.948 | 9.5% / 21.7% / 13.5% / 0.935 | 11.1% / 22.9% / 14.3% / 0.940 | 12.2% / 21.9% / 15.4% / 0.924 |

- **PRIMARY** = the eligible people of 73-120 who are not SPLIT_J development: never used to choose any setting.
- **SECONDARY** = all 38 eligible people of 73-120. 11 of them are the thesis development users the settings were tuned on (user85, user86, user89, user91, user101, user104, user107, user108, user111, user115, user119).
- **DESCRIPTIVE** = the 12 eligible SPLIT_J base-training people outside K3's lockbox 2 (user74, user76, user77, user83, user84, user102, user106, user110, user113, user116, user118, user120): not targets in protocols J and K or in the thesis numbers. 5 of them (user76, user77, user84, user106, user113) were base-val targets in protocol L's selection of a metric embedding that was not adopted.
- The reference column is the thesis (artifacts/phase7/fs_paper_numbers.json): another network (80 users) and other people, so no test is made between the columns. Its interval comes from the step 1 sanity run.
- Eligibility: 4 people of 73-120 have 440 enrolment windows but fewer than 150 test windows (user75, user80, user82, user87); score_fs.py's own target rule (enrolment only) would have taken them as targets. Here they are impostors only.
- Step 1 (sanity check): the same scripts on the thesis configuration reproduced the thesis numbers (PASS; scores vs the stored FS scores max |diff| 0).
