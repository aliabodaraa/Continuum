"""F2S against F2: a size-invariant mouse head, under the rule pre-registered on 30 Nov 2026 before any result
(COORDINATION.md, the entry "PRE-REGISTERED before any result ... a size-invariant mouse head"; its text is hashed
below and the script refuses to run if it changed).

Two arms were pre-registered, and --arm picks one; they differ only in the sizes:
  --arm f2s    F2S, S = {0.5, 0.71, 1, 1.41, 2} (the entry above) -> f2s_result.json / .txt
  --arm f2s-n  F2S-N, S = {0.71, 1, 1.41} (the line "SECOND TEST, PRE-REGISTERED before it is run" under the F2S
               result, 30 Nov 2026; everything else is F2S's rule, whose entry is also checked) -> f2s_n_result.json / .txt
The F2S result was produced before --arm existed, by this script without it (sha256 e75a9f43... with LF endings);
--arm f2s reproduces it.
A third arm changes the threshold, not the head (pre-registered 1 Dec 2026, the entry "1 Dec, PRE-REGISTERED before
any result ... Arm MIN80"; its evaluation is F2S's, whose entry is also checked):
  --arm min80  MIN80: F2's head unchanged; threshold = min(F2's, the 80th percentile of the full head's scores on the
               cohort rows it never trained on, api.f2_cohort_level: here the 3200 - 880 rows of the base-80 cohort
               left after F2's default_rng(21) draw). Adopted only if (1) FAR raw <= F2's + 2 points and (2) FRR at
               x1 <= F2's (exact rates, 60-window decisions). Also reported: the other conditions, the mean per-user
               AUC (the pct statistic does not depend on the threshold, so it equals F2's) and how many targets'
               thresholds came down. -> min80_result.json / .txt

Arms (both on the same frozen network, embedding, cohort and logistic head; the head code is api.py's):
  F2   the deployed head: logistic regression (C = 1, lbfgs, max_iter 5000) on the user's 440 windows against
       2 x 440 cohort rows (default_rng(21)); threshold = 20th percentile of the leave-one-sample-out scores
       (samples of 55 windows, loso.PURGE neighbours dropped). Computed with l_common.head_scores, the code of the
       paper's numbers.
  F2S  the same head fitted on the user's 440 windows at the sizes api.F2S_SIZES (api.rescale_windows: every
       |dx|, |dy| multiplied and rounded to a whole pixel) against the same 2 x 440 cohort rows at each size
       (build_f2s_cohort.scaled_cohort, the recipe of the served cohort file); threshold = 20th percentile of every
       held-out sample at every size, scored by the head refit without that sample's copies and its PURGE
       neighbours (api.f2s_fit). Nothing is rescaled at prediction.
Evaluation: the paper's protocol as fs_paper_numbers.py reproduces it (score_fs.py's stage D path): the network
trained with SapiMouse's settings on the 80 base users (artifacts/phase7/fs/fcn_sapimouse_j80) with the base-80
scaler, the 80 base users' cohort, the development users with at least 440 enrolment windows as targets (the first
440 windows of the 3-min session), the target's 1-min session as genuine stream, the first 150 windows of every other
development user's 1-min session as impostor runs. Decisions: step-disjoint 60-window blocks (eval_decision_level.
blocks), the passkey when at least 33 of the 60 windows are below the threshold (mouse_decision_length.rates),
FAR / FRR pooled over users.
Conditions: genuine windows at x1, x2 and x0.5 (api.rescale_windows) against the raw impostor runs; the raw genuine
windows against the impostor runs rescaled to the target's median step (run_ru.impostor_data's rule: k = the
target's median step over its 440 enrolment windows / the impostor's median step over all its SapiMouse windows,
np.round(x * k)).
Validity gate: F2 at x1 must give the paper's 60-window FAR 9.3% and FRR 10.0% (to one decimal); otherwise nothing
else is computed.
Decision, mechanical: F2S is adopted only if all four hold (exact rates, not rounded):
  (1) FRR(x2) of F2S <= half of F2's, and FRR(x0.5) of F2S <= F2's;
  (2) FRR(x1) of F2S <= F2's + 3 points;
  (3) FAR raw of F2S <= F2's + 5 points;
  (4) FAR with impostors rescaled of F2S <= F2's.
Reported, deciding nothing: the mean per-user AUC (pct statistic, 60-window decisions, as the paper) per condition.
Only aggregates are written.

Run inside the model-api image, the main checkout read-only at /app and this worktree's services and outputs over it:
    python /app/services/model-api/analysis/phase7/run_f2s.py --threads 6
"""
import argparse
import hashlib
import json
import math
import os
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MA = os.path.normpath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, MA)
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "phase2")))
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "phase6")))
sys.path.insert(0, HERE)
import api  # noqa: E402
import loso  # noqa: E402
import l_common as LC  # noqa: E402
import eval_decision_level as E  # noqa: E402
import mouse_decision_length as MDL  # noqa: E402
import train_fs as T  # noqa: E402
import build_f2s_cohort as BC  # noqa: E402

PREREG_MARK = b"- 30 Nov, PRE-REGISTERED before any result"
PREREG_SHA = "2b21ae3249ee2088802b8d71836acf287c3dc35b79ca05fa5d6c0f37716b93dd"
PREREG_N_MARK = b"  - SECOND TEST, PRE-REGISTERED before it is run"
PREREG_N_SHA = "b6d1a6cad286a9acb5c697d85f89ebc4f92f232d5527790a50f66171787bc955"
HOLDOUT = os.path.join(LC.ROOT, "artifacts", "mouse-fcn-a5", "holdout_users.json")
OUT = os.path.join(LC.ROOT, "artifacts", "phase7")
MIN80_MARK = b"- 1 Dec, PRE-REGISTERED before any result"
MIN80_UNTIL = b"  - Evaluation as for F2S"
MIN80_SHA = "df0ef2390b020be56376eaca676f001b54ca3dc1fc31a236853fb18a9252b89f"
ARMS = {"f2s": {"label": "F2S", "kind": "sizes", "sizes": (0.5, 0.71, 1.0, 1.41, 2.0), "stem": "f2s_result",
                "prereg": ((PREREG_MARK, PREREG_SHA),),
                "title": f"pre-registered 30 Nov 2026, rule sha {PREREG_SHA[:12]}"},
        "f2s-n": {"label": "F2S-N", "kind": "sizes", "sizes": (0.71, 1.0, 1.41), "stem": "f2s_n_result",
                  "prereg": ((PREREG_MARK, PREREG_SHA), (PREREG_N_MARK, PREREG_N_SHA)),
                  "title": f"pre-registered 30 Nov 2026, rule sha {PREREG_SHA[:12]} + {PREREG_N_SHA[:12]}, sizes 0.71, 1, 1.41"},
        "min80": {"label": "MIN80", "kind": "min80", "sizes": (1.0,), "stem": "min80_result",
                  "prereg": ((PREREG_MARK, PREREG_SHA), (MIN80_MARK, MIN80_SHA, MIN80_UNTIL)),
                  "title": f"pre-registered 1 Dec 2026, rule sha {MIN80_SHA[:12]}, F2S's evaluation {PREREG_SHA[:12]}"}}
COHORT_Q = 80
N, K = 60, 33
GATE = {"far": 9.3, "frr": 10.0}
CONDITIONS = ("x1", "x2", "x0.5", "impScaled")


def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def prereg_entry(path, mark=PREREG_MARK, until=None):
    """The text of a pre-registration: a top-level entry ("- ...") with its sub-items, or one sub-item ("  - ...").
    With `until`, the entry ends with the first line that starts with it (so items added later, such as a result,
    do not change the hashed text). Line ends are LF whatever the file's."""
    lines = [ln.rstrip(b"\r\n") for ln in open(path, "rb").readlines()]
    stops = (b"- ",) if mark.startswith(b"- ") else (b"- ", b"  - ")
    out = []
    for ln in lines:
        if not out:
            if ln.startswith(mark):
                out.append(ln)
            continue
        if ln.startswith(stops) and not (until and ln.startswith(until)):
            break
        out.append(ln)
        if until and ln.startswith(until):
            break
    return b"".join(x + b"\n" for x in out)


def progress(what, t0):
    """Progress only (no score, rate or threshold), to stderr."""
    print(f"[f2s] {what} ({time.time() - t0:.0f} s)", file=sys.stderr, flush=True)


def median_step(X):
    X = np.asarray(X, np.float64)
    return float(np.median(np.hypot(X[..., 0], X[..., 1])))


def rates(units, targets):
    """mouse_decision_length.rates with the decision counts."""
    g_rej = g_n = i_acc = i_n = 0
    for u in targets:
        t = units[u]["tau"]
        for b in E.blocks(units[u]["genuine"], N):
            g_n += 1; g_rej += int((b < t).sum() >= K)
        for r in units[u]["runs"].values():
            for b in E.blocks(r, N):
                i_n += 1; i_acc += int((b < t).sum() < K)
    far, frr = MDL.rates({"v": units}, targets, N, K)
    assert abs(far - i_acc / i_n) < 1e-15 and abs(frr - g_rej / g_n) < 1e-15
    return {"far": far, "frr": frr, "genuineDecisions": g_n, "genuineRejected": g_rej,
            "impostorDecisions": i_n, "impostorAccepted": i_acc}


def per_user_auc(units, targets):
    ev = E.evaluate({u: units[u] for u in targets}, N)
    return float(np.mean([ev["perUser"][u]["aucPct"] for u in targets]))


def window_low(units, targets):
    g = np.concatenate([np.asarray(units[u]["genuine"]) < units[u]["tau"] for u in targets])
    i = np.concatenate([np.asarray(r) < units[u]["tau"] for u in targets for r in units[u]["runs"].values()])
    return {"genuineLow": float(g.mean()), "impostorLow": float(i.mean())}


def condition_units(scores, ref):
    """scores: {"g1","g2","g05": genuine scores; "r:<o>", "s:<o>": raw / rescaled impostor runs}."""
    tau = float(np.percentile(ref, LC.Q_TAU))
    runs_raw = {k[2:]: v for k, v in scores.items() if k.startswith("r:")}
    runs_sc = {k[2:]: v for k, v in scores.items() if k.startswith("s:")}
    mk = lambda g, runs: {"genuine": g, "runs": runs, "ref": ref, "tau": tau}  # noqa: E731
    return {"x1": mk(scores["g1"], runs_raw), "x2": mk(scores["g2"], runs_raw), "x0.5": mk(scores["g05"], runs_raw),
            "impScaled": mk(scores["g1"], runs_sc)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--prereg", default=os.path.join(LC.ROOT, "COORDINATION.md"))
    ap.add_argument("--out", default=OUT, help="folder for the result .json / .txt (default artifacts/phase7)")
    ap.add_argument("--arm", choices=sorted(ARMS), default="f2s", help="the pre-registered arm (its sizes)")
    a = ap.parse_args()
    t0 = time.time()
    arm = ARMS[a.arm]
    SIZES, LABEL = arm["sizes"], arm["label"]
    for mark, want, *until in arm["prereg"]:
        if hashlib.sha256(prereg_entry(a.prereg, mark, *until)).hexdigest() != want:
            raise SystemExit(f"the pre-registered rule in COORDINATION.md ({mark.decode().strip()[:40]}...) differs "
                             "from the one this script implements")
    if (loso.SAMPLE, loso.PURGE) != (LC.SAMPLE, LC.PURGE) or api.F2_NEG_SEED != LC.NEG_SEED:
        raise SystemExit("api.py's F2S constants differ from the pre-registered ones")
    hashes = T.verify_frozen()
    import tensorflow as tf
    tf.config.threading.set_intra_op_parallelism_threads(a.threads)
    info = json.load(open(os.path.join(T.NET, "results.json")))
    if info.get("preregistrationFsSha256") != hashes["preregistrationFsSha256"] or info.get("smokeTest"):
        raise SystemExit("the evaluation network is not experiment FS's frozen network")

    # --- the evaluation network (the paper's), as score_fs.py loads it, and its state for api._f2_embed
    m = tf.keras.models.load_model(os.path.join(T.NET, "final_model"), compile=False)
    sub = tf.keras.Model(m.input, m.get_layer("embedding").output)
    emb = LC.embedder_from(sub, LC.load_scaler())
    sc = json.load(open(LC.SCALER))
    st = {"mean": np.asarray(sc["mean"], np.float64), "std": np.asarray(sc["std"], np.float64), "embed": sub,
          "dim": int(sub.output_shape[-1])}
    st["std"][st["std"] == 0] = 1.0

    W = LC.Windows("F2S evaluation")
    j, _ = LC.splits()
    dev = list(j["development"])
    if set(dev) != set(json.load(open(HOLDOUT))["holdout_users"]) or len(dev) != 20:
        raise SystemExit("the development users must be the deployed network's 20 held-out users")
    targets = sorted([u for u in dev if len(W.get(u, "long")) >= LC.BUDGET], key=lambda u: int(u[4:]))
    pool = [u for u in dev if len(W.get(u, "short"))]

    # --- cohort: F2's (l_common.cohort) and F2S's (the served recipe); the size-1 rows must be F2's
    base = LC.base80_users()
    mu, C = LC.cohort(emb, W, base)
    mu_s, C_s, frac = BC.scaled_cohort(emb, (W.get(u, "long") for u in base), SIZES)
    one = SIZES.index(1.0)
    cohort_check = {"muEqual": bool(np.array_equal(mu, mu_s)), "size1RowsEqual": bool(np.array_equal(C, C_s[one])),
                    "nonIntegerStepShare": frac}
    if not (cohort_check["muEqual"] and cohort_check["size1RowsEqual"]):
        raise SystemExit(f"the F2S cohort's size-1 rows are not F2's: {cohort_check}")
    st["mu"] = mu
    progress("cohorts built", t0)

    # --- test windows, embedded once with api._f2_embed (= l_common's unit(emb(X) - mu), checked below)
    meds = {}
    for o in pool:
        Xo = np.concatenate([W.get(o, w) for w in ("long", "short") if len(W.get(o, w))])
        meds[o] = median_step(Xo)
    Zs = {o: api._f2_embed(W.get(o, "short"), st) for o in pool}
    emb_check = max(float(np.abs(Zs[o] - LC.unit(emb(W.get(o, "short")) - mu)).max()) for o in pool)
    if emb_check != 0.0:
        raise SystemExit(f"api._f2_embed differs from l_common's embedding by {emb_check}")

    stored = LC.units_from_json(json.load(open(os.path.join(T.OUT, "scores_FS.json")))["units"])
    tests_of, enrol_of, target_meds, ks = {}, {}, [], []
    for u in targets:
        X = W.get(u, "long")[:LC.BUDGET]
        if len(X) != LC.BUDGET:
            raise SystemExit(f"{u}: {len(X)} enrolment windows")
        G = W.get(u, "short")
        mu_u = median_step(X)
        target_meds.append(mu_u)
        tests = {"g1": Zs[u], "g2": api._f2_embed(api.rescale_windows(G, 2.0), st),
                 "g05": api._f2_embed(api.rescale_windows(G, 0.5), st)}
        for o in pool:
            if o == u or not len(Zs[o]):
                continue
            k = mu_u / meds[o] if meds[o] > 0 else 1.0
            ks.append(k)
            tests["r:" + o] = Zs[o][:LC.IMP_RUN]
            tests["s:" + o] = api._f2_embed(api.rescale_windows(W.get(o, "short")[:LC.IMP_RUN], k), st)
        tests_of[u], enrol_of[u] = tests, X
    progress("test windows embedded", t0)

    # --- F2 (l_common.head_scores, the paper's code) and the validity gate
    units = {"F2": {c: {} for c in CONDITIONS}, LABEL: {c: {} for c in CONDITIONS}}
    stored_diff = 0.0
    for u in targets:
        E1 = LC.unit(emb(enrol_of[u]) - mu)
        out, ref = LC.head_scores(E1, C, tests_of[u])
        for c, U in condition_units(out, ref).items():
            units["F2"][c][u] = U
        s = stored[u]
        stored_diff = max(stored_diff, float(np.abs(out["g1"] - s["genuine"]).max()), float(np.abs(ref - s["ref"]).max()),
                          max(float(np.abs(out["r:" + o] - s["runs"][o]).max()) for o in s["runs"]))
        if sorted(s["runs"]) != sorted(k[2:] for k in out if k.startswith("r:")):
            raise SystemExit(f"{u}: impostor runs differ from scores_FS.json")
        progress(f"F2 target {len(units['F2']['x1'])} of {len(targets)}", t0)
    res = {"experiment": LABEL, "arm": a.arm, "preregEntrySha256": PREREG_SHA,
           **({"preregLineSha256": PREREG_N_SHA} if a.arm == "f2s-n" else {}),
           **({"preregMin80Sha256": MIN80_SHA, "cohortQuantile": COHORT_Q} if a.arm == "min80" else {}), **hashes,
           "codeSha256": {p: sha(os.path.join(MA, p)) for p in ("api.py", "loso.py", "build_f2s_cohort.py",
                                                                "analysis/phase7/run_f2s.py")},
           "network": os.path.relpath(T.NET, LC.ROOT), "networkSha256": api._sha256_dir(os.path.join(T.NET, "final_model")),
           "scalerSha256": LC.sha(LC.SCALER), "sizes": list(SIZES), "rule": {"windows": N, "lowNeeded": K, "tauPercentile": LC.Q_TAU},
           "targets": len(targets), "impostorPool": len(pool), "cohortRows": int(C.shape[0]), "cohortCheck": cohort_check,
           "embedCheckMaxAbsDiff": emb_check, "storedScoresMaxAbsDiff": stored_diff,
           "medianStep": {"targetsMedianOfMedians": float(np.median(target_meds)),
                          "impostorScaleFactor": {"median": float(np.median(ks)), "p10": float(np.percentile(ks, 10)),
                                                  "p90": float(np.percentile(ks, 90))}}}
    res["arms"] = {"F2": {c: {**rates(units["F2"][c], targets), "perUserAuc": per_user_auc(units["F2"][c], targets),
                              **window_low(units["F2"][c], targets)} for c in CONDITIONS}}
    g = res["arms"]["F2"]["x1"]
    gate_ok = round(100 * g["far"], 1) == GATE["far"] and round(100 * g["frr"], 1) == GATE["frr"]
    res["validityGate"] = {"pass": bool(gate_ok), "far": 100 * g["far"], "frr": 100 * g["frr"], "paper": GATE}
    if not gate_ok:
        res["decision"] = "INVALID: F2 does not reproduce the paper's FAR 9.3% / FRR 10.0%; nothing else was computed"
        write(res, a.out, arm)
        return

    taus = {"F2": [], LABEL: []}
    if arm["kind"] == "min80":
        # --- MIN80 (api.f2_cohort_level, the served code): F2's head refit with api._f2_fit, which must score the
        # genuine windows exactly as l_common.head_scores did (the same head); its 80th percentile on the cohort rows
        # outside its negatives caps F2's threshold.
        same_head, lowered, drops = 0.0, 0, []
        for u in targets:
            E1 = LC.unit(emb(enrol_of[u]) - mu)
            neg = C[np.random.default_rng(api.F2_NEG_SEED).choice(len(C), 2 * len(E1), replace=False)]
            full = api._f2_fit(E1, neg)
            same_head = max(same_head, float(np.abs(full.predict_proba(tests_of[u]["g1"])[:, 1]
                                                    - units["F2"]["x1"][u]["genuine"]).max()))
            level = api.f2_cohort_level(full, C, len(E1), COHORT_Q)
            tau_f2 = units["F2"]["x1"][u]["tau"]
            if level < tau_f2:
                lowered += 1
                drops.append(tau_f2 - level)
            for c in CONDITIONS:
                units[LABEL][c][u] = {**units["F2"][c][u], "tau": min(tau_f2, level)}
            taus["F2"].append(tau_f2)
            taus[LABEL].append(units[LABEL]["x1"][u]["tau"])
            progress(f"{LABEL} target {len(taus[LABEL])} of {len(targets)}", t0)
        if same_head > 1e-12:
            raise SystemExit(f"api._f2_fit does not reproduce F2's head (max |d| {same_head:.2e})")
        res["sameHeadMaxAbsDiff"] = same_head
        res["cohortRestRows"] = int(len(api.f2_cohort_rest(len(C), LC.BUDGET)))
        res["thresholdsLowered"] = {"targets": lowered, "of": len(targets),
                                    "meanDrop": float(np.mean(drops)) if drops else 0.0,
                                    "maxDrop": float(np.max(drops)) if drops else 0.0}
    else:
        # --- F2S (api.f2s_fit, api.f2s_negatives, api.rescale_windows: the served code)
        for u in targets:
            X = enrol_of[u]
            E_sz = np.stack([api._f2_embed(api.rescale_windows(X, s), st) for s in SIZES])
            neg = api.f2s_negatives(C_s, len(X))
            full, oof = api.f2s_fit(E_sz, neg)
            ref = oof.ravel()
            out = {k: full.predict_proba(v)[:, 1] for k, v in tests_of[u].items()}
            for c, U in condition_units(out, ref).items():
                units[LABEL][c][u] = U
            taus["F2"].append(units["F2"]["x1"][u]["tau"])
            taus[LABEL].append(units[LABEL]["x1"][u]["tau"])
            progress(f"{LABEL} target {len(taus[LABEL])} of {len(targets)}", t0)
    res["arms"][LABEL] = {c: {**rates(units[LABEL][c], targets), "perUserAuc": per_user_auc(units[LABEL][c], targets),
                              **window_low(units[LABEL][c], targets)} for c in CONDITIONS}
    res["thresholdMean"] = {k: float(np.mean(v)) for k, v in taus.items()}

    f2, f2s = res["arms"]["F2"], res["arms"][LABEL]
    if arm["kind"] == "min80":
        crit = {
            "1_farRaw": bool(f2s["x1"]["far"] <= f2["x1"]["far"] + 0.02),
            "2_frrX1": bool(f2s["x1"]["frr"] <= f2["x1"]["frr"]),
        }
    else:
        crit = {
            "1_largerAndSmaller": bool(f2s["x2"]["frr"] <= 0.5 * f2["x2"]["frr"] and f2s["x0.5"]["frr"] <= f2["x0.5"]["frr"]),
            "2_frrX1": bool(f2s["x1"]["frr"] <= f2["x1"]["frr"] + 0.03),
            "3_farRaw": bool(f2s["x1"]["far"] <= f2["x1"]["far"] + 0.05),
            "4_farRescaled": bool(f2s["impScaled"]["far"] <= f2["impScaled"]["far"]),
        }
    res["criteria"] = crit
    res["decision"] = "ADOPT" if all(crit.values()) else "NOT ADOPT"
    res["seconds"] = round(time.time() - t0, 1)
    write(res, a.out, arm)


def write(res, out_dir, arm):
    os.makedirs(out_dir, exist_ok=True)
    stem = os.path.join(out_dir, arm["stem"])
    lab = arm["label"]
    json.dump(res, open(stem + ".json", "w"), indent=1)
    gt = res["validityGate"]
    L = [f"{lab} vs F2 ({arm['title']}): {res['targets']} development targets, "
         f"{res['impostorPool']} impostor users, paper protocol (FS network), 60-window decisions, passkey at 33 low",
         f"validity gate (F2 at x1 = paper FAR {GATE['far']}% / FRR {GATE['frr']}%): FAR {gt['far']:.1f}% FRR {gt['frr']:.1f}% "
         f"-> {'PASS' if gt['pass'] else 'FAIL'} (max |score - stored| {res['storedScoresMaxAbsDiff']:.2e})"]
    w = max(4, len(lab))
    head = f"  {'arm':<{w}} {'FRR x1':>7} {'FRR x2':>7} {'FRR x0.5':>8} {'FAR raw':>8} {'FAR resc':>9} | AUC x1 / x2 / x0.5 / resc"
    L.append(head)
    for name, r in res["arms"].items():
        L.append(f"  {name:<{w}} {100 * r['x1']['frr']:6.1f}% {100 * r['x2']['frr']:6.1f}% {100 * r['x0.5']['frr']:7.1f}% "
                 f"{100 * r['x1']['far']:7.1f}% {100 * r['impScaled']['far']:8.1f}% | {r['x1']['perUserAuc']:.4f} / "
                 f"{r['x2']['perUserAuc']:.4f} / {r['x0.5']['perUserAuc']:.4f} / {r['impScaled']['perUserAuc']:.4f}")
    if "criteria" in res:
        r = res["arms"]["F2"]
        L.append(f"  decisions: genuine {r['x1']['genuineDecisions']} per condition, impostor {r['x1']['impostorDecisions']} per condition")
        L.append(f"  mean threshold: F2 {res['thresholdMean']['F2']:.4f}, {lab} {res['thresholdMean'][lab]:.4f}")
        if "thresholdsLowered" in res:
            tl = res["thresholdsLowered"]
            L.append(f"  thresholds lowered by the cohort's {res['cohortQuantile']}th percentile ({res['cohortRestRows']} unseen "
                     f"cohort rows): {tl['targets']} of {tl['of']} targets (mean drop {tl['meanDrop']:.4f}, largest {tl['maxDrop']:.4f})")
        for k, v in res["criteria"].items():
            L.append(f"  criterion {k}: {'holds' if v else 'fails'}")
    L.append(f"DECISION: {res['decision']}")
    txt = "\n".join(L)
    open(stem + ".txt", "w", encoding="utf-8").write(txt + "\n")
    print(txt)


if __name__ == "__main__":
    main()
