"""Equivalence gate for MIN80 in production (pre-registered 1 Dec 2026, COORDINATION.md; not adopted by its rule, adopted
by the owner as a product decision the same day): the cohortLevel80 that api.train_user_f2_payload returns must be the
level analysis/phase7/run_f2s.py --arm min80 computed.

For two of the deployed network's 100 training users (never a development or test user), 440 enrolment windows:
1. Production: api.train_user_f2_payload (headScheme "f2") through a scratch model folder returns cohortLevel80 and
   cohortLevelRows, and writes the same level into f2_head.json.
2. The harness's path: the windows embedded as l_common does (unit(emb(X) - mu)), the full head refit with
   api._f2_fit on F2's 2 x 440 negatives (default_rng(21)), and api.f2_cohort_level on f2_cohort.npz's rows.
3. Written out independently here: the rows that draw left over (np.setdiff1d), scored by l_common.head_scores's full
   head, and their 80th percentile.
All three must agree to 1e-12; the rows left over must be the 4000 - 880 rows F2 did not draw (disjoint from its
negatives, together all of the cohort). The threshold under MIN80 is min(p20 of the leave-one-sample-out scores, the
level); it is printed with both parts.

The scratch folder, artifacts/users/_validate_min80/, is removed afterwards. Run inside model-api, from /app:
    python services/model-api/validate_min80.py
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
import c_common as CC  # noqa: E402
import l_common as LC  # noqa: E402

TOL = 1e-12
N_ENROL, N_USERS, Q = 440, 2, 80


def main():
    ok = True
    emb = CC.deployed_embedder(CC.load_scaler_c())
    with np.load(api.F2_COHORT_PATH, allow_pickle=False) as z:
        mu, C = z["mu"], z["C"]
    drawn = np.random.default_rng(21).choice(len(C), 2 * N_ENROL, replace=False)
    rest = api.f2_cohort_rest(len(C), N_ENROL)
    mine = np.setdiff1d(np.arange(len(C)), drawn)
    good = (np.array_equal(rest, mine) and not np.intersect1d(rest, drawn).size and len(rest) + len(drawn) == len(C)
            and len(rest) == len(C) - 2 * N_ENROL)
    ok &= good
    print(f"{'PASS' if good else 'FAIL'}  the rows left over are the {len(rest)} of {len(C)} cohort rows F2 does not draw as "
          "negatives (disjoint from them, together the whole cohort)")

    users = []
    for u in CC.base100_users():
        W = CC.sapimouse_long(u)
        if len(W) >= N_ENROL:
            users.append((u, W))
        if len(users) == N_USERS:
            break

    scratch = os.path.join(api.ARTIFACTS_DIR, "users", "_validate_min80")
    try:
        for u, W in users:
            enrol = api.to_window_array(W[:N_ENROL].tolist())
            path = os.path.join(scratch, u, "mouse_model")
            res, code = api.train_user_f2_payload({
                "userId": f"validate-min80-{u}", "modality": "mouse", "headScheme": "f2",
                "thresholdScheme": "leave-one-sample-out", "sampleWindows": LC.SAMPLE,
                "positiveWindows": enrol.tolist(), "modelPath": path})
            if code != 200:
                raise SystemExit(f"FAIL  {u}: training returned {code}: {res}")
            head = json.load(open(os.path.join(path, api.F2_HEAD_FILE)))
            prod = res.get("cohortLevel80")

            E = LC.unit(emb(enrol) - mu)                                  # the harness's embedding
            full = api._f2_fit(E, C[drawn])                               # the harness's refit of the full head
            harness = api.f2_cohort_level(full, C, N_ENROL, Q)
            out, _ref = LC.head_scores(E, C, {"rest": C[mine]})           # independent: l_common's own full head
            independent = float(np.percentile(out["rest"], Q))

            p20 = res["losoScorePercentiles"]["20"]
            good = (isinstance(prod, float) and abs(prod - harness) <= TOL and abs(prod - independent) <= TOL
                    and head.get("cohortLevel80") == prod and res.get("cohortLevelRows") == len(C) - 2 * N_ENROL
                    and res.get("headScheme") == "f2")
            ok &= good
            print(f"{'PASS' if good else 'FAIL'}  {u}: cohortLevel80 production {prod:.12f}, harness {harness:.12f} "
                  f"(|d| {abs(prod - harness):.1e}), independent {independent:.12f} (|d| {abs(prod - independent):.1e}); "
                  f"p20 {p20:.6f} -> MIN80 threshold {min(p20, prod):.6f} ({'lowered' if prod < p20 else 'unchanged'})")
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    print("ALL MIN80 CHECKS PASSED" if ok else "MIN80 CHECKS FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
