"""The owner's own case for the size-invariant heads (30 Nov 2026, descriptive; the decisions were taken on SapiMouse,
COORDINATION.md entries of 30 Nov). His profile of 14:50:26 UTC (eight samples, 440 windows) rejected the three checks
that followed it. For each arm, a head is fitted on his eight samples exactly as api.py fits it, the threshold is the
20th percentile of the leave-one-sample-out scores, and his three checks are scored raw: low windows of 60, and the
passkey when 33 or more are low.
    F2     sizes (1,)                    the deployed head; must give his live threshold again (validity)
    F2S-N  sizes (0.71, 1, 1.41)
    F2S    sizes (0.5, 0.71, 1, 1.41, 2)
Reads his private export (kept outside the repository) and prints aggregates only:
    docker run --rm -m 6g -e OPENBLAS_NUM_THREADS=1 -e ARTIFACTS_DIR=/repo/artifacts -v <repo>:/repo:ro \
        -v <private dir>:/data:ro continuum/model-api:local \
        python /repo/services/model-api/analysis/phase7/owner_f2s_check.py /data/owner_mouse_2026-11-30.json
"""
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "..")))
import api  # noqa: E402

ARMS = [("F2", (1.0,)), ("F2S-N", (0.71, 1.0, 1.41)), ("F2S", (0.5, 0.71, 1.0, 1.41, 2.0))]
VOTE_N, VOTE_K, Q = 60, 33, 20


def main(path):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    pos = np.concatenate([np.asarray(s["windows"], np.float64) for s in d["samples"]])
    n = len(pos)
    assert n == 440, n
    api._f2_state()
    with np.load(api.F2S_COHORT_PATH, allow_pickle=False) as z:
        C_all, all_sizes = z["C"], [float(s) for s in z["sizes"]]
    print(f"owner: {len(d['samples'])} samples, {n} windows; live threshold {d['profile']['threshold']:.6f}; "
          f"checks {len(d['checks'])}")
    for label, sizes in ARMS:
        idx = [all_sizes.index(s) for s in sizes]
        E = np.stack([api._f2_embed(api.rescale_windows(pos, s)) for s in sizes])
        neg = api.f2s_negatives(C_all[idx], n)
        full, oof = api.f2s_fit(E, neg)
        thr = float(np.percentile(oof.ravel(), Q))
        own = full.predict_proba(E[sizes.index(1.0)])[:, 1]
        line = [f"{label:6s} threshold {thr:.6f} | own windows at/above {100 * np.mean(own >= thr):.0f}%"]
        for c in d["checks"]:
            w = np.asarray(c["windows"], np.float64)[-VOTE_N:]
            sc = full.predict_proba(api._f2_embed(w))[:, 1]
            low = int((sc < thr).sum())
            line.append(f"{str(c['checkedAt'])[11:19]} low {low}/{len(sc)} {'PASSKEY' if low >= VOTE_K else 'ok'}"
                        f" (median {np.median(sc):.2f})")
        print(" | ".join(line))


if __name__ == "__main__":
    main(sys.argv[1])
