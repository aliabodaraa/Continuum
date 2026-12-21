"""Experiment SM, steps 1, 4 and 5 (artifacts/sm_split/PREREGISTRATION_SM.md): score the targets through the thesis F2
path and compute the thesis numbers for each group.

    python analysis/sm_split/score_sm.py --config orig              # step 1: the sanity check, thesis configuration
    python analysis/sm_split/score_sm.py --config sm --smoke        # SMOKE TEST ONLY: the 1-epoch smoke network
    python analysis/sm_split/score_sm.py --config sm                # steps 4 and 5: the frozen run, once
    python analysis/sm_split/score_sm.py --config sm --from-scores  # step 5 again from the saved scores_SM.json

Scoring is score_fs.py's: the network's GAP output through l_common.score_targets, imported and not copied (a cohort of
the training users with 40 windows each, seed 7; per target a logistic head on the first 440 windows of the 3-minute
session against 880 cohort windows, seed 21; genuine stream = the whole 1-minute session; an impostor run = the first
150 windows of another pool user's 1-minute session; threshold-source scores = leave-one-sample-out over samples of 55
windows), then tau = the 20th percentile of those scores. The numbers are fs_paper_numbers.numbers, imported, at 15 / 33
/ 60 windows (the thesis rows) and 9 / 34 / 60 (its table rows) with K = ceil(0.55 N): FAR and FRR on step-disjoint
decisions pooled over the group's targets, the pooled EER of the pct statistic, the mean per-user AUC, the live loop (a
check every 6 windows, the buffer emptied after a request) and the single-window AUC and EER. Added: a 95% bootstrap
interval of the mean per-user AUC at 60 windows over the group's targets (score_fs.boot: 10,000 resamples, seed 17).
"""
import argparse
import json
import os
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sm_common as S  # noqa: E402  (puts services/model-api and analysis/phase1, 2, 6, 7 on sys.path)
import l_common as LC  # noqa: E402
import analyze_l as A  # noqa: E402
import fs_paper_numbers as FPN  # noqa: E402
import score_fs as SF  # noqa: E402

GROUPS = ("PRIMARY", "SECONDARY", "DESCRIPTIVE")
# The thesis values of the 19 development users at the thesis' printed precision (artifacts/phase7/fs_paper_numbers.json,
# FS rows): AUC 3 decimals; FAR, FRR, EER and runs caught in % with 1 decimal; requests per minute 2 decimals; seconds 1.
THESIS = {"60": {"perUserAuc": 0.968, "far": 9.3, "frr": 10.0, "pooledEer": 8.7},
          "33": {"perUserAuc": 0.961, "far": 11.8, "frr": 11.8, "pooledEer": 10.9},
          "15": {"perUserAuc": 0.941, "far": 12.6, "frr": 15.1, "pooledEer": 13.4},
          "singleWindow": {"auc": 0.872, "eer": 19.7},
          "live60": {"promptsPerMinMean": 0.37, "impostorRunsCaught": 97.0, "timeToCatchMeanS": 17.8}}


# ------------------------------------------------------------------ scoring and measures ---
def score(emb, W, targets, pool, cohort):
    """score_fs.py's lines: l_common.score_targets, then tau = the 20th percentile of the threshold-source scores."""
    units = LC.score_targets(emb, W, targets, pool, cohort)
    LC.check_finite(units, "SM")
    for u in units.values():
        u["tau"] = float(np.percentile(u["ref"], LC.Q_TAU))
    return units


def measures(units, targets):
    """fs_paper_numbers.numbers for one group of targets, plus the bootstrap interval of the 60-window per-user AUC."""
    V = {"SM": {"sm": units}}
    val, _pv, _dec = A.per_user_auc(V, targets, LC.VOTE_N)
    per = [float(val["SM"][u]) for u in targets]
    b = SF.boot(per)
    return {"n": len(targets), "targets": list(targets),
            "thesisRows": FPN.numbers(V, targets, FPN.LENGTHS),
            "tableRows": FPN.numbers(V, targets, FPN.TABLE_LENGTHS),
            "perUserAuc60": {"mean": b["mean"], "ci95": [b["lo"], b["hi"]], "resamples": SF.B, "seed": SF.SEED,
                             "perUser": dict(zip(targets, per))}}


def rows_by_n(block):
    return {r["windows"]: r for r in block["rows"]}


def max_abs_diff(a, b):
    """Largest absolute difference over the numeric fields of two fs_paper_numbers blocks."""
    out = 0.0
    ra, rb = rows_by_n(a), rows_by_n(b)
    if sorted(ra) != sorted(rb):
        return float("inf")
    for n in ra:
        for k in ("far", "frr", "pooledEer", "perUserAuc"):
            out = max(out, abs(ra[n][k] - rb[n][k]))
        for k, v in rb[n]["live"].items():
            out = max(out, abs(ra[n]["live"][k] - v))
    for k in ("auc", "eer"):
        out = max(out, abs(a["singleWindow"][k] - b["singleWindow"][k]))
    return float(out)


def thesis_check(m):
    """The thesis values at their printed precision, from the recomputed numbers."""
    r = rows_by_n(m["thesisRows"])
    got, ok = {}, {}
    for n in ("60", "33", "15"):
        x = r[int(n)]
        got[n] = {"perUserAuc": round(x["perUserAuc"], 3), "far": round(100 * x["far"], 1),
                  "frr": round(100 * x["frr"], 1), "pooledEer": round(100 * x["pooledEer"], 1)}
    sw = m["thesisRows"]["singleWindow"]
    got["singleWindow"] = {"auc": round(sw["auc"], 3), "eer": round(100 * sw["eer"], 1)}
    lv = r[60]["live"]
    got["live60"] = {"promptsPerMinMean": round(lv["promptsPerMinMean"], 2),
                     "impostorRunsCaught": round(100 * lv["impostorRunsCaught"], 1),
                     "timeToCatchMeanS": round(lv["timeToCatchMeanS"], 1)}
    for blk, want in THESIS.items():
        for k, v in want.items():
            ok[f"{blk}.{k}"] = bool(abs(got[blk][k] - v) < 1e-9)
    return got, ok


# ------------------------------------------------------------------ step 1: the sanity check ---
def run_orig(a):
    t0 = time.time()
    code = S.code_hashes()
    import tensorflow as tf
    tf.config.threading.set_intra_op_parallelism_threads(a.threads)
    j = json.load(open(S.SPLIT_J))
    W = S.Windows("orig")
    dev = list(j["development"])
    targets = sorted([u for u in dev if len(W.get(u, "long")) >= LC.BUDGET], key=lambda u: int(u[4:]))  # score_fs.py
    pool = [u for u in dev if len(W.get(u, "short"))]
    cohort = list(j["baseTraining"])
    fs_scaler, ref_scaler = json.load(open(os.path.join(S.ORIG_NET, "scaler.json"))), json.load(open(S.ORIG_SCALER))
    checks = {"cohortIsBase80": cohort == LC.base80_users(),
              "targets19User98ImpostorOnly": len(targets) == 19 and "user98" not in targets and "user98" in pool,
              "pool20": len(pool) == 20,
              "fsNetworkScalerEqualsReference": all(fs_scaler[k] == ref_scaler[k] for k in ("mean", "std"))}
    emb = S.embedder(S.ORIG_NET, S.ORIG_SCALER)
    units = score(emb, W, targets, pool, cohort)

    stored = LC.units_from_json(json.load(open(S.FS_SCORES))["units"])
    same = sorted(stored) == sorted(units) and all(
        len(stored[u]["genuine"]) == len(units[u]["genuine"]) and len(stored[u]["ref"]) == len(units[u]["ref"]) and
        sorted(stored[u]["runs"]) == sorted(units[u]["runs"]) and
        all(len(stored[u]["runs"][o]) == len(units[u]["runs"][o]) for o in units[u]["runs"]) for u in units)
    checks["streamsEqualStoredFs"] = bool(same)
    unit_diff = float("inf")
    if same:
        unit_diff = max(max(np.max(np.abs(stored[u]["genuine"] - units[u]["genuine"])),
                            np.max(np.abs(stored[u]["ref"] - units[u]["ref"])),
                            max(np.max(np.abs(stored[u]["runs"][o] - units[u]["runs"][o])) for o in units[u]["runs"]))
                        for u in units)
    m = measures(units, targets)
    ref = json.load(open(S.THESIS_NUMBERS))
    num_diff = {"thesisRowsVsFs": max_abs_diff(m["thesisRows"], ref["FS"]),
                "tableRowsVsFsTable": max_abs_diff(m["tableRows"], ref["FS_table"])}
    got, ok = thesis_check(m)
    passed = bool(all(checks.values()) and all(ok.values()))
    res = {"step": "1 (sanity): score_sm.py on the thesis configuration", "passed": passed, "codeSha256": code,
           "config": {"network": os.path.relpath(S.ORIG_NET, S.ROOT).replace(os.sep, "/"),
                      "networkSha256": S.dir_sha(os.path.join(S.ORIG_NET, "final_model")),
                      "scaler": os.path.relpath(S.ORIG_SCALER, S.ROOT).replace(os.sep, "/"),
                      "cohort": "SPLIT_J baseTraining (80)", "targets": targets, "impostorPool": pool},
           "checks": checks, "thesisValuesReproduced": ok, "thesisValuesRecomputed": got, "thesisValues": THESIS,
           "maxAbsDiffScoresVsStoredFs": unit_diff, "maxAbsDiffNumbersVsFsPaperNumbers": num_diff,
           "measures": m, "threads": a.threads, "seconds": round(time.time() - t0, 1)}
    os.makedirs(S.SANITY, exist_ok=True)
    S.write_json(os.path.join(S.SANITY, "scores_orig.json"), {"units": LC.units_to_json(units)})
    S.write_json(S.SANITY_SCORE, res, indent=1)
    L = [f"SM STEP 1 (sanity check): the new scripts on the thesis configuration, {len(targets)} development targets, "
         f"{len(pool)} impostor users, cohort {len(cohort)}: {'PASS' if passed else 'FAIL'}",
         f"  checks: {checks}",
         f"  scores vs stored FS units: max |diff| {unit_diff:.3g}; numbers vs fs_paper_numbers.json: {num_diff}"]
    for n in ("15", "33", "60"):
        L.append(f"  N={n}: recomputed {got[n]} | thesis {THESIS[n]}")
    L.append(f"  single window: recomputed {got['singleWindow']} | thesis {THESIS['singleWindow']}")
    L.append(f"  live loop at 60: recomputed {got['live60']} | thesis {THESIS['live60']}")
    p = m["perUserAuc60"]
    L.append(f"  per-user AUC at 60 windows {p['mean']:.4f}, 95% bootstrap interval [{p['ci95'][0]:.4f}, {p['ci95'][1]:.4f}]")
    txt = "\n".join(L)
    S.write_text(os.path.join(S.SANITY, "sanity_result.txt"), txt + "\n")
    print(txt, flush=True)
    if not passed:
        raise SystemExit("the sanity check FAILED: stop and report")


# ------------------------------------------------------------------ steps 4 and 5 ---
def run_sm(a):
    t0 = time.time()
    code = S.code_hashes()
    hashes = {} if a.smoke else S.verify_frozen()
    if not a.smoke:
        S.check_sanity(code)
    out_dir = S.SMOKE if a.smoke else S.OUT
    net = S.SMOKE_NET if a.smoke else S.SM_NET
    scores_path = os.path.join(out_dir, "scores_SM.json")
    result_path = os.path.join(out_dir, "sm_result.json")
    if not a.smoke and not a.from_scores and (os.path.exists(scores_path) or os.path.exists(result_path)):
        raise SystemExit("SM is scored once; use --from-scores to recompute step 5 from the saved scores")
    info = json.load(open(os.path.join(net, "results.json")))
    if not a.smoke and (info.get("smokeTest") or info.get("preregistrationSmSha256") != hashes["preregistrationSmSha256"]):
        raise SystemExit("the network was not trained under this pre-registration")
    # no user of 73-120 in network training, validation, the scaler fit or the cohort
    S.assert_no_eval(info["trainUsers"], "network training and validation users (results.json)")
    if info["trainUsers"] != S.TRAIN_USERS:
        raise SystemExit("the network was not trained on users 1-72")
    if S.sha(os.path.join(net, "scaler.json")) != info["scalerSha256"]:
        raise SystemExit("the scaler differs from the one fitted on the training windows")
    if S.dir_sha(os.path.join(net, "final_model")) != info["finalModelSha256"]:
        raise SystemExit("the network files differ from the ones saved at training")
    cohort = list(S.TRAIN_USERS)
    S.assert_no_eval(cohort, "cohort")
    g, ginfo = S.groups()
    targets = list(ginfo["eligible"])
    l_split = json.load(open(S.SPLIT_L))
    ginfo["neverTargetButProtocolLSelectionTarget"] = [u for u in ginfo["eligibleNeverTarget"] if u in l_split["baseVal"]]

    if a.from_scores:
        d = json.load(open(scores_path))
        if d.get("smokeTest") != a.smoke or (not a.smoke and d.get("preregistrationSmSha256") != hashes["preregistrationSmSha256"]):
            raise SystemExit(f"{scores_path} was produced under another pre-registration or mode")
        units = LC.units_from_json(d["units"])
        for u in units.values():
            u["tau"] = float(np.percentile(u["ref"], LC.Q_TAU))
        pool, counts = d["impostorPool"], d["windowCounts"]
        score_seconds = d["seconds"]
    else:
        import tensorflow as tf
        tf.config.threading.set_intra_op_parallelism_threads(a.threads)
        j = json.load(open(S.SPLIT_J))
        W = S.Windows("SM")
        counts = {u: {"enrol3min": int(len(W.get(u, "long"))), "test1min": int(len(W.get(u, "short")))}
                  for u in S.TRAIN_USERS + S.EVAL_USERS}
        bad = [u for u in counts if counts[u] != j["counts"][u]]
        if bad:
            raise SystemExit(f"window counts differ from SPLIT_J for {bad[:5]}: eligibility must be re-derived")
        pool = [u for u in S.EVAL_USERS if len(W.get(u, "short"))]
        if not set(targets) <= set(pool) <= set(S.EVAL_USERS):
            raise SystemExit("targets and impostors must be evaluation people")
        if any(len(W.get(u, "long")) < LC.BUDGET for u in targets):
            raise SystemExit("a target has fewer than 440 enrolment windows")
        emb = S.embedder(net, os.path.join(net, "scaler.json"))
        units = score(emb, W, targets, pool, cohort)
        for u in targets:                                  # l_common's impostor runs: every other pool user, first 150
            want = {o: min(LC.IMP_RUN, counts[o]["test1min"]) for o in pool if o != u}
            got = {o: len(r) for o, r in units[u]["runs"].items()}
            if got != want or len(units[u]["genuine"]) != counts[u]["test1min"] or len(units[u]["ref"]) != LC.BUDGET:
                raise SystemExit(f"{u}: streams differ from the l_common construction")
        score_seconds = round(time.time() - t0, 1)
        S.write_json(scores_path, {**hashes, "codeSha256": code, "smokeTest": a.smoke, "targets": targets,
                                   "impostorPool": pool, "cohort": cohort, "windowCounts": counts,
                                   "seconds": score_seconds, "units": LC.units_to_json(units)})

    res = {**hashes, "experiment": "SM", "smokeTest": a.smoke, "codeSha256": code,
           "split": {"network": "users 1-72 (SapiMouse section V.A)", "evaluation": "users 73-120"},
           "network": {"dir": os.path.relpath(net, S.ROOT).replace(os.sep, "/"),
                       **{k: info[k] for k in ("identificationTop1", "identificationChance", "classes", "epochsRun",
                                               "bestEpoch", "bestValLoss", "trainWindows", "valWindows", "testWindows",
                                               "minutes", "threads", "recipe", "finalModelSha256", "scalerSha256")}},
           "cohort": {"users": len(cohort), "perUser": LC.COHORT_PER_USER, "seed": LC.COHORT_SEED},
           "targets": len(targets), "impostorPool": pool, "impostorRunsPerTarget": len(pool) - 1,
           "groupInfo": ginfo, "groups": {}, "scoringSeconds": score_seconds}
    for name in GROUPS:
        res["groups"][name] = measures(units, g[name])
    res["seconds"] = round(time.time() - t0, 1)
    S.write_json(result_path, res, indent=1)
    write_reports(res, out_dir)
    if a.smoke:
        print(f"SMOKE TEST: {len(targets)} targets, {len(pool)} impostor users ({len(pool) - 1} runs per target), cohort "
              f"{len(cohort)}, groups {[len(g[k]) for k in GROUPS]}, units finite; reports written under "
              f"{os.path.relpath(out_dir, S.ROOT)} (not a result)", flush=True)
    else:
        print(open(os.path.join(out_dir, "sm_result.txt"), encoding="utf-8").read(), flush=True)


# ------------------------------------------------------------------ reports ---
def pc(x):
    return f"{100 * x:.1f}%"


def write_reports(res, out_dir):
    smoke = res["smokeTest"]
    ref = json.load(open(S.THESIS_NUMBERS))
    sanity = json.load(open(S.SANITY_SCORE)) if os.path.exists(S.SANITY_SCORE) else None
    fs_net = json.load(open(os.path.join(S.ORIG_NET, "results.json")))
    dev_ci = sanity["measures"]["perUserAuc60"]["ci95"] if sanity else None
    cols = [(f"{k} ({res['groups'][k]['n']})", res["groups"][k]) for k in GROUPS]
    head = "SMOKE TEST - NOT A RESULT. " if smoke else ""

    # text
    L = [f"{head}EXPERIMENT SM: the thesis mouse system (settings unchanged) on SapiMouse's split, network users 1-72, "
         f"targets = eligible users of 73-120, {res['impostorRunsPerTarget']} impostor runs per target"]
    nw = res["network"]
    L.append(f"  network: best epoch {nw['bestEpoch']} of {nw['epochsRun']}, {nw['minutes']:.0f} min, identification top-1 "
             f"{nw['identificationTop1']:.4f} (chance {nw['identificationChance']:.4f})")
    for name, m in cols:
        p = m["perUserAuc60"]
        L.append(f"  {name}: per-user AUC at 60 windows {p['mean']:.4f} [{p['ci95'][0]:.4f}, {p['ci95'][1]:.4f}]")
        for blk in ("thesisRows", "tableRows"):
            for row in m[blk]["rows"]:
                lv = row["live"]
                L.append(f"    N={row['windows']:>2} ({row['lowNeeded']} low): FAR {pc(row['far']):>6}  FRR {pc(row['frr']):>6}  "
                         f"EER {pc(row['pooledEer']):>6}  per-user AUC {row['perUserAuc']:.4f} | live {lv['promptsPerMinMean']:.2f}/min, "
                         f"never asked {lv['usersNeverPrompted'] * 100:.0f}%, caught {pc(lv['impostorRunsCaught'])}, "
                         f"time to catch {lv['timeToCatchMeanS']:.1f} s")
        sw = m["thesisRows"]["singleWindow"]
        L.append(f"    single window: mean AUC {sw['auc']:.3f}, mean EER {pc(sw['eer'])}")
    S.write_text(os.path.join(out_dir, "sm_result.txt"), "\n".join(L) + "\n")

    # markdown
    fr, tr = rows_by_n(ref["FS"]), rows_by_n(ref["FS_table"])
    thesis = {"auc60": f"{fr[60]['perUserAuc']:.3f}" + (f" [{dev_ci[0]:.3f}, {dev_ci[1]:.3f}]" if dev_ci else ""),
              "rule": f"{pc(fr[60]['far'])} / {pc(fr[60]['frr'])}", "eer60": pc(fr[60]["pooledEer"])}

    def four(r):
        return f"{pc(r['far'])} / {pc(r['frr'])} / {pc(r['pooledEer'])} / {r['perUserAuc']:.3f}"

    def cell(m, what):
        r, t = rows_by_n(m["thesisRows"]), rows_by_n(m["tableRows"])
        p = m["perUserAuc60"]
        sw, lv = m["thesisRows"]["singleWindow"], r[60]["live"]
        return {"auc60": f"{p['mean']:.3f} [{p['ci95'][0]:.3f}, {p['ci95'][1]:.3f}]",
                "rule": f"{pc(r[60]['far'])} / {pc(r[60]['frr'])}", "eer60": pc(r[60]["pooledEer"]),
                "r33": four(r[33]), "r15": four(r[15]), "r34": four(t[34]), "r9": four(t[9]),
                "single": f"{sw['auc']:.3f} / {pc(sw['eer'])}",
                "ppm": f"{lv['promptsPerMinMean']:.2f}", "never": f"{lv['usersNeverPrompted'] * 100:.0f}%",
                "caught": pc(lv["impostorRunsCaught"]), "ttc": f"{lv['timeToCatchMeanS']:.1f} s"}[what]

    ref_cells = {"auc60": thesis["auc60"], "rule": thesis["rule"], "eer60": thesis["eer60"], "r33": four(fr[33]),
                 "r15": four(fr[15]), "r34": four(tr[34]), "r9": four(tr[9]),
                 "single": f"{ref['FS']['singleWindow']['auc']:.3f} / {pc(ref['FS']['singleWindow']['eer'])}",
                 "ppm": f"{fr[60]['live']['promptsPerMinMean']:.2f}",
                 "never": f"{fr[60]['live']['usersNeverPrompted'] * 100:.0f}%",
                 "caught": pc(fr[60]["live"]["impostorRunsCaught"]), "ttc": f"{fr[60]['live']['timeToCatchMeanS']:.1f} s"}
    rows = [("Per-user AUC, 60-window decisions [95% interval]", "auc60"),
            ("FAR / FRR at the deployed rule (33 of 60)", "rule"),
            ("EER, 60-window decisions (pooled)", "eer60"),
            ("33 windows (19 low): FAR / FRR / EER / AUC", "r33"),
            ("15 windows (9 low): FAR / FRR / EER / AUC", "r15"),
            ("Single window: AUC / EER", "single"),
            ("Live loop at 60: genuine requests per minute", "ppm"),
            ("Live loop at 60: users never asked", "never"),
            ("Live loop at 60: impostor runs caught", "caught"),
            ("Live loop at 60: mean time to catch", "ttc"),
            ("Table rows, 34 windows (19 low): FAR / FRR / EER / AUC", "r34"),
            ("Table rows, 9 windows (5 low): FAR / FRR / EER / AUC", "r9")]
    gi = res["groupInfo"]
    M = [f"# Experiment SM: the thesis mouse system on SapiMouse's user split", ""]
    if smoke:
        M += ["**SMOKE TEST - NOT A RESULT** (a 1-epoch network).", ""]
    M += [f"Pre-registration `artifacts/sm_split/PREREGISTRATION_SM.md`"
          + (f" (sha256 {res['preregistrationSmSha256'][:8]})" if res.get("preregistrationSmSha256") else "")
          + ", frozen before training. Scripts: `services/model-api/analysis/sm_split/` (sm_common.py, train_sm.py, "
          "score_sm.py). Result: `artifacts/sm_split/sm_result.json` / `.txt`. Scores: `scores_SM.json`.",
          "",
          "## What was run",
          "",
          f"- **Split (SapiMouse, section V.A):** users 1-72 train the network; users 73-120 are the evaluation people.",
          f"- **Network:** the thesis FCN (arm B6, A5 windows, seed 101), trained with SapiMouse's recipe on users 1-72 "
          f"({nw['trainWindows']:,} training and {nw['valWindows']:,} validation windows). Best epoch {nw['bestEpoch']} of "
          f"{nw['epochsRun']}, {nw['minutes']:.0f} min. Identification top-1 on the 72 users' 1-minute sessions: "
          f"**{nw['identificationTop1']:.3f}** (chance {nw['identificationChance']:.3f}; the thesis network on its 80 users: "
          f"{fs_net['identificationTop1']:.3f}).",
          f"- **Channel, unchanged:** cohort = users 1-72 ({res['cohort']['perUser']} windows each); 440 enrolment windows; "
          "threshold = 20th percentile of the leave-one-sample-out scores; passkey at 33 low windows of 60.",
          f"- **Targets:** the {res['targets']} people of 73-120 who meet SPLIT_J's eligibility (enrolment session >= 440 "
          f"windows, test session >= 150). **Impostors:** every other user of 73-120, the first 150 windows of the "
          f"1-minute session, {res['impostorRunsPerTarget']} runs per target. The {len(gi['ineligible'])} ineligible users "
          "are impostors only, as user98 was in the thesis.",
          "",
          "## Results",
          "",
          "| | " + " | ".join(n for n, _ in cols) + " | Thesis development (19), reference |",
          "|:--|" + ":--:|" * (len(cols) + 1)]
    for label, key in rows:
        M.append(f"| {label} | " + " | ".join(cell(m, key) for _, m in cols) + f" | {ref_cells[key]} |")
    M += ["",
          "- **PRIMARY** = the eligible people of 73-120 who are not SPLIT_J development: never used to choose any setting.",
          f"- **SECONDARY** = all {len(gi['eligible'])} eligible people of 73-120. {len(gi['eligibleDevelopment'])} of them "
          f"are the thesis development users the settings were tuned on ({', '.join(gi['eligibleDevelopment'])}).",
          f"- **DESCRIPTIVE** = the {len(gi['eligibleNeverTarget'])} eligible SPLIT_J base-training people outside K3's "
          f"lockbox 2 ({', '.join(gi['eligibleNeverTarget'])}): not targets in protocols J and K or in the thesis numbers. "
          + (f"{len(gi['neverTargetButProtocolLSelectionTarget'])} of them "
             f"({', '.join(gi['neverTargetButProtocolLSelectionTarget'])}) were base-val targets in protocol L's selection "
             "of a metric embedding that was not adopted." if gi["neverTargetButProtocolLSelectionTarget"] else ""),
          "- The reference column is the thesis (artifacts/phase7/fs_paper_numbers.json): another network (80 users) "
          "and other people, so no test is made between the columns. Its interval comes from the step 1 sanity run.",
          f"- Eligibility: {len(gi['ineligibleButEnrolOk'])} people of 73-120 have 440 enrolment windows but fewer than 150 "
          f"test windows ({', '.join(gi['ineligibleButEnrolOk'])}); score_fs.py's own target rule (enrolment only) would "
          "have taken them as targets. Here they are impostors only."]
    if sanity:
        M.append(f"- Step 1 (sanity check): the same scripts on the thesis configuration reproduced the thesis numbers "
                 f"({'PASS' if sanity['passed'] else 'FAIL'}; scores vs the stored FS scores max |diff| "
                 f"{sanity['maxAbsDiffScoresVsStoredFs']:.2g}).")
    S.write_text(os.path.join(out_dir, "RESULTS_SM.md"), "\n".join(M) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", choices=["orig", "sm"], required=True)
    ap.add_argument("--threads", type=int, default=6, help="TensorFlow intra-op threads (score_fs.py's default)")
    ap.add_argument("--smoke", action="store_true", help="SMOKE TEST ONLY (config sm)")
    ap.add_argument("--from-scores", action="store_true", help="step 5 again from the saved scores")
    a = ap.parse_args()
    if a.config == "orig":
        if a.smoke or a.from_scores:
            raise SystemExit("--smoke / --from-scores belong to --config sm")
        return run_orig(a)
    return run_sm(a)


if __name__ == "__main__":
    main()
