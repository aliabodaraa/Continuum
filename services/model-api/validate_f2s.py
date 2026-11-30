"""Equivalence gate for F2S in production (pre-registered 30 Nov 2026, COORDINATION.md): model-api's serving code must
compute the rule as written, independently of the functions the evaluation (analysis/phase7/run_f2s.py) shares with it.

1. Cohort: artifacts/mouse-fcn-a5/f2s_cohort.npz equals build_f2s_cohort.scaled_cohort on the deployed network bit for
   bit, its size-1 rows and mean equal f2_cohort.npz's, and it names the deployed network, scaler and F2 cohort.
2. Training and scores: for two of the deployed network's 100 training users (never a development or test user), 440
   enrolment windows and the next 200 windows of their 3-minute session. api.train_user_f2_payload with headScheme
   "f2s" and then api.predict_user_payload through a scratch model folder must reproduce, to 1e-9, a re-implementation
   of the rule written here with c_common's embedder and l_common's folds: the windows at the five sizes
   (np.round(x * s)), F2's 2 x 440 negatives (default_rng(21)) at each size, one logistic head on all of it, the
   leave-one-sample-out scores of every held-out sample at every size (2,200), their percentiles (p20 = threshold),
   the in-sample scores at size 1, and the 200 test windows scored RAW (nothing rescaled at prediction).
3. Refusals: a head naming another F2S cohort, or other sizes, is refused with 409 (retrain); an F2 head still scores.
4. Size invariance, as a property of the code: the head is fitted on every size, so the training rows at size 2 are
   the windows at size 2 (a check that rescale_windows is applied to the user's windows, not to the cohort only).

The scratch folder, artifacts/users/_validate_f2s/, is removed afterwards. Run inside model-api, from /app:
    python services/model-api/validate_f2s.py
"""
import json
import os
import shutil
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "analysis", "phase2"))
import api  # noqa: E402
import build_f2s_cohort as BC  # noqa: E402
import c_common as CC  # noqa: E402
import l_common as LC  # noqa: E402

TOL = 1e-9
N_ENROL, N_TEST, N_USERS = 440, 200, 2
SIZES = (0.5, 0.71, 1.0, 1.41, 2.0)


def rule_scores(emb, mu, C1_raw_rows, enrol, test):
    """The pre-registered rule, written out without api.f2s_fit / f2s_negatives / rescale_windows."""
    from sklearn.linear_model import LogisticRegression
    n = len(enrol)
    E = np.stack([LC.unit(emb(np.round(np.asarray(enrol, np.float64) * s).astype(np.float32)) - mu) for s in SIZES])
    idx = np.random.default_rng(21).choice(C1_raw_rows.shape[1], 2 * n, replace=False)
    neg = np.concatenate([C1_raw_rows[i][idx] for i in range(len(SIZES))])

    def fit(P):
        X = np.concatenate([P, neg])
        y = np.r_[np.ones(len(P)), np.zeros(len(neg))]
        return LogisticRegression(C=1.0, solver="lbfgs", max_iter=5000).fit(X, y)
    full = fit(np.concatenate(list(E)))
    oof = np.zeros((len(SIZES), n))
    for keep, held in LC.loso_folds(n):
        h = fit(np.concatenate([E[i][keep] for i in range(len(SIZES))]))
        for i in range(len(SIZES)):
            oof[i, held] = h.predict_proba(E[i][held])[:, 1]
    test_scores = full.predict_proba(LC.unit(emb(test) - mu))[:, 1]
    enrol_scores = full.predict_proba(E[SIZES.index(1.0)])[:, 1]
    return oof.ravel(), test_scores, enrol_scores, E


def main():
    ok = True
    emb = CC.deployed_embedder(CC.load_scaler_c())
    users100 = CC.base100_users()

    # 1. the cohort file
    mu, C, _frac = BC.scaled_cohort(emb, (CC.sapimouse_long(u) for u in users100), SIZES)
    with np.load(api.F2S_COHORT_PATH, allow_pickle=False) as z:
        fmu, fC, fsizes, meta = z["mu"], z["C"], z["sizes"], json.loads(str(z["meta"]))
    with np.load(api.F2_COHORT_PATH, allow_pickle=False) as z:
        mu2, C2 = z["mu"], z["C"]
    st = api._f2_state()
    same = (fC.dtype == C.dtype and fC.shape == C.shape and np.array_equal(fC, C) and np.array_equal(fmu, mu)
            and tuple(float(s) for s in fsizes) == SIZES == api.F2S_SIZES)
    f2same = np.array_equal(fmu, mu2) and np.array_equal(fC[SIZES.index(1.0)], C2)
    named = (meta.get("baseModelSha256"), meta.get("scalerSha256"), meta.get("f2CohortSha256")) == \
        (st["baseModelSha256"], st["scalerSha256"], st["cohortSha256"])
    for good, what in ((same, f"cohort file equals build_f2s_cohort.scaled_cohort bit for bit ({fC.shape}, {fC.dtype})"),
                       (f2same, "its size-1 rows and mean equal f2_cohort.npz's"),
                       (named, "it names the deployed network, scaler and F2 cohort")):
        ok &= good
        print(f"{'PASS' if good else 'FAIL'}  {what}")

    users = []
    for u in users100:
        W = CC.sapimouse_long(u)
        if len(W) >= N_ENROL + N_TEST:
            users.append((u, W))
        if len(users) == N_USERS:
            break

    scratch = os.path.join(api.ARTIFACTS_DIR, "users", "_validate_f2s")
    try:
        for u, W in users:
            enrol = api.to_window_array(W[:N_ENROL].tolist())
            test = api.to_window_array(W[N_ENROL:N_ENROL + N_TEST].tolist())
            ref, test_ref, enrol_ref, E = rule_scores(emb, mu, C, enrol, test)

            path = os.path.join(scratch, u, "mouse_model")
            res, code = api.train_user_f2_payload({
                "userId": f"validate-f2s-{u}", "modality": "mouse", "headScheme": "f2s",
                "thresholdScheme": "leave-one-sample-out", "sampleWindows": LC.SAMPLE,
                "positiveWindows": enrol.tolist(), "modelPath": path})
            if code != 200:
                raise SystemExit(f"FAIL  {u}: training returned {code}: {res}")
            pred, code = api.predict_user_payload({
                "userId": f"validate-f2s-{u}", "modality": "mouse", "modelPath": path, "windows": test.tolist()})
            if code != 200 or pred.get("headScheme") != "f2s":
                raise SystemExit(f"FAIL  {u}: prediction returned {code}: {pred}")
            head = json.load(open(os.path.join(path, api.F2_HEAD_FILE)))

            d_loso = float(np.max(np.abs(np.asarray(res["losoScores"]) - ref)))
            d_pct = max(abs(res["losoScorePercentiles"][str(q)] - float(np.percentile(ref, q))) for q in api.LOSO_PERCENTILES)
            d_enrol = max(abs(res["enrolScorePercentiles"][str(q)] - float(np.percentile(enrol_ref, q))) for q in api.LOSO_PERCENTILES)
            d_test = float(np.max(np.abs(np.asarray([p[1] for p in pred["prediction"]]) - test_ref)))
            meta_ok = (head["scheme"] == "f2s" and tuple(head["sizes"]) == SIZES and res["headScheme"] == "f2s"
                       and head["f2sCohortSha256"] == api._f2s_state()["cohortSha256"]
                       and head["negatives"] == len(SIZES) * 2 * N_ENROL and res["negativeWindowCount"] == len(SIZES) * 2 * N_ENROL)
            good = max(d_loso, d_pct, d_enrol, d_test) <= TOL and len(res["losoScores"]) == len(SIZES) * N_ENROL and meta_ok
            ok &= good
            print(f"{'PASS' if good else 'FAIL'}  {u}: max |serving - rule| LOSO ({len(res['losoScores'])} scores) {d_loso:.1e}, "
                  f"percentiles {d_pct:.1e}, enrolment {d_enrol:.1e}, {N_TEST} raw test windows {d_test:.1e}; threshold (p20) "
                  f"{res['losoScorePercentiles']['20']:.6f}; head file {'ok' if meta_ok else 'WRONG'}; trained in {res['trainingSeconds']:.1f} s")

            # 4. the windows at size 2 are what the head was fitted on (the embedding of round(2x))
            twice = api._f2_embed(api.rescale_windows(enrol, 2.0))
            good = float(np.max(np.abs(twice - E[SIZES.index(2.0)]))) == 0.0 and not np.array_equal(twice, E[SIZES.index(1.0)])
            ok &= good
            print(f"{'PASS' if good else 'FAIL'}  {u}: the size-2 training rows are the windows at twice their size")

        # 3. refusals, on the last user's folder
        u = users[-1][0]
        path = os.path.join(scratch, u, "mouse_model")
        hp = os.path.join(path, api.F2_HEAD_FILE)
        h0 = json.load(open(hp))
        test = api.to_window_array(users[-1][1][N_ENROL:N_ENROL + 60].tolist())
        for label, change in (("another F2S cohort", {"f2sCohortSha256": "0" * 64}),
                              ("other sizes", {"sizes": [1.0, 2.0]}),
                              ("an unknown scheme", {"scheme": "f3"})):
            json.dump({**h0, **change}, open(hp, "w"))
            api.invalidate_user_model_cache(path)
            pred, code = api.predict_user_payload({"userId": "v", "modality": "mouse", "modelPath": path, "windows": test.tolist()})
            good = code == 409 and pred.get("retrain") is True
            ok &= good
            print(f"{'PASS' if good else 'FAIL'}  a head naming {label} is refused ({code})")
        res, code = api.train_user_f2_payload({
            "userId": f"validate-f2s-{u}", "modality": "mouse", "headScheme": "f2", "thresholdScheme": "leave-one-sample-out",
            "sampleWindows": LC.SAMPLE, "positiveWindows": users[-1][1][:N_ENROL].tolist(), "modelPath": path})
        pred, code2 = api.predict_user_payload({"userId": "v", "modality": "mouse", "modelPath": path, "windows": test.tolist()})
        good = code == 200 and code2 == 200 and pred.get("headScheme") == "f2" and len(res["losoScores"]) == N_ENROL
        ok &= good
        print(f"{'PASS' if good else 'FAIL'}  an F2 head still trains and scores alongside ({code}, {code2})")
        r1, c1 = api.dispatch_train({"userId": "v", "headScheme": "f2s", "modality": "keystroke", "positiveWindows": []})
        r2, c2 = api.dispatch_train({"userId": "v", "headScheme": "f3", "modality": "mouse", "positiveWindows": []})
        good = c1 == 400 and "f2s is for the mouse modality" in r1["error"] and c2 == 400 and "unknown headScheme" in r2["error"]
        ok &= good
        print(f"{'PASS' if good else 'FAIL'}  /api/user/train routes headScheme f2s to the F2S path and refuses an unknown one")
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    print("ALL F2S CHECKS PASSED" if ok else "F2S CHECKS FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
