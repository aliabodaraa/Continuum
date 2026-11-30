"""Build the cohort file F2S trains against: artifacts/mouse-fcn-a5/f2s_cohort.npz.

F2S (api.py, section "F2S"; pre-registered 30 Nov 2026 in COORDINATION.md) fits F2's logistic head on
the user's windows at the sizes api.F2S_SIZES against the same cohort rows at each of those sizes. The
rows are F2's cohort (build_f2_cohort.py: 40 windows from each of the network's 100 training users,
seed 7, c_common.cohort_c), each window rescaled with api.rescale_windows (every |dx|, |dy| multiplied
and rounded to a whole pixel) and embedded exactly as api._f2_embed does: scaled, one predict call per
user session (batch 1024), centred on the F2 cohort's mean (computed from the raw windows, as F2's),
L2-normalised. At size 1 the rows equal f2_cohort.npz's C bit for bit; the builder checks that.

scaled_cohort() is the one recipe; analysis/phase7/run_f2s.py calls it for the evaluation network, so
the evaluated cohort and the served one cannot be built differently.

The file holds mu (= f2_cohort.npz's), sizes, C (sizes x rows x dim) and meta (JSON): the recipe and the
hashes of the network, scaler and F2 cohort it was built for. api.py refuses it if any of them changes.

Run once, inside the model-api container, from /app (SapiMouse under data/sapimouse):
    python services/model-api/build_f2s_cohort.py            # refuses to overwrite an existing file
    python services/model-api/build_f2s_cohort.py --force    # rebuild: every F2S profile must then be
                                                             # retrained (bump MOUSE_DECISION_VERSION)
"""
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "analysis", "phase2"))
import api  # noqa: E402
import l_common as LC  # noqa: E402

OUT = os.path.join(LC.ROOT, "artifacts", "mouse-fcn-a5", "f2s_cohort.npz")
F2_COHORT = os.path.join(LC.ROOT, "artifacts", "mouse-fcn-a5", "f2_cohort.npz")


def scaled_cohort(raw_embed, user_windows, sizes, per_user=LC.COHORT_PER_USER, seed=LC.COHORT_SEED):
    """F2's cohort recipe (l_common.cohort / c_common.cohort_c) at several sizes.

    raw_embed(X): the network's embedding of raw windows (scaled, one predict call), not centred.
    user_windows: each cohort user's windows, in the cohort's user order.
    Returns mu (the mean of the raw size-1 rows, as F2's), C (len(sizes), rows, dim) with
    C[i] = unit(raw_embed(rescale(X, sizes[i]))[rows] - mu), and the share of raw cohort steps that are
    not whole pixels (rounding at size 1 changes only those)."""
    rng = np.random.default_rng(seed)
    Z1, Zs, frac, steps = [], [[] for _ in sizes], 0, 0
    for X in user_windows:
        X = np.asarray(X)
        E1 = raw_embed(X)
        idx = rng.choice(len(E1), min(per_user, len(E1)), replace=False)
        Z1.append(E1[idx])
        for i, s in enumerate(sizes):
            Zs[i].append(raw_embed(api.rescale_windows(X, s))[idx])
        frac += int((X[idx] != np.round(X[idx])).sum())
        steps += int(X[idx].size)
    Z1 = np.concatenate(Z1)
    mu = Z1.mean(0)
    C = np.stack([LC.unit(np.concatenate(z) - mu) for z in Zs])
    return mu, C, frac / max(steps, 1)


def main():
    import c_common as CC
    if os.path.exists(OUT) and "--force" not in sys.argv:
        raise SystemExit(f"{OUT} exists; F2S profiles are trained against it. Use --force to rebuild.")
    emb = CC.deployed_embedder(CC.load_scaler_c())
    users = CC.base100_users()
    mu, C, frac = scaled_cohort(emb, (CC.sapimouse_long(u) for u in users), api.F2S_SIZES)
    with np.load(F2_COHORT, allow_pickle=False) as z:
        mu2, C2, meta2 = z["mu"], z["C"], json.loads(str(z["meta"]))
    one = api.F2S_SIZES.index(1.0)
    if not (np.array_equal(mu, mu2) and np.array_equal(C[one], C2)):
        raise SystemExit("the size-1 rows differ from f2_cohort.npz: not F2's cohort "
                         f"(max |d| mu {np.abs(mu - mu2).max():.3g}, C {np.abs(C[one] - C2).max():.3g})")
    meta = {
        "builtBy": "services/model-api/build_f2s_cohort.py",
        "recipe": "F2's cohort (c_common.cohort_c) at each size: api.rescale_windows, embedded as api._f2_embed, "
                  "centred on the F2 cohort mean",
        "sizes": list(api.F2S_SIZES), "rounding": "np.round(float64(x) * size)",
        "users": len(users), "perUser": LC.COHORT_PER_USER, "seed": LC.COHORT_SEED,
        "rows": int(C.shape[1]), "dim": int(C.shape[2]), "dtype": str(C.dtype),
        "nonIntegerStepShare": frac,
        "baseModel": "artifacts/mouse-fcn-a5/final_model", "baseModelSha256": meta2["baseModelSha256"],
        "scaler": "artifacts/mouse-fcn-a5/scaler.json", "scalerSha256": meta2["scalerSha256"],
        "f2Cohort": "artifacts/mouse-fcn-a5/f2_cohort.npz", "f2CohortSha256": LC.sha(F2_COHORT),
    }
    if (meta["baseModelSha256"], meta["scalerSha256"]) != (CC.dir_sha(CC.DEPLOYED["base"]), LC.sha(CC.DEPLOYED["scaler"])):
        raise SystemExit("f2_cohort.npz was built for another network or scaler than the deployed ones")
    tmp = OUT + ".tmp.npz"
    np.savez(tmp, mu=mu, sizes=np.asarray(api.F2S_SIZES, np.float64), C=C, meta=np.array(json.dumps(meta, sort_keys=True)))
    os.replace(tmp, OUT)
    print(f"wrote {OUT}: {C.shape[0]} sizes x {C.shape[1]} rows x {C.shape[2]}, sha256 {LC.sha(OUT)}")
    print(json.dumps(meta, indent=1, sort_keys=True))


if __name__ == "__main__":
    main()
