"""The owner's private data under MIN80 (pre-registered 1 Dec 2026 in COORDINATION.md; this part is reported, it decides
nothing). For each of his profiles, fitted exactly as the live code fits F2, two thresholds:
    F2     the 20th percentile of the leave-one-sample-out scores (deployed)
    MIN80  the lower of F2's and the 80th percentile of the head's scores on the cohort rows not drawn as its
           negatives (other people's windows the head never trained on)
Profiles: A (dots of five days, 13 Sep - 5 Oct; live 24 Oct - 24 Nov), P30 (30 Nov, one sitting), P01a (1 Dec 07:06-07:10,
pad 4 + tasks 4), P01b (1 Dec, tasks of 07:10 and the top-up of 07:28; live). Validity: each F2 threshold equals the
one it had live where it was live (A 0.262084, P30 0.701875, P01b 0.7707). Scored: his 558 checks of 22-24 Nov, his 3
of 30 Nov and 2 of 1 Dec; a check asks for the passkey at 33 or more of 60 low. Aggregates only.
    docker run --rm -m 6g -e OPENBLAS_NUM_THREADS=1 -e ARTIFACTS_DIR=/repo/artifacts -v <repo>:/repo:ro \
        -v <private dir>:/data:ro continuum/model-api:local python \
        /repo/services/model-api/analysis/phase7/owner_min80_check.py /data
"""
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "..")))
import api  # noqa: E402

A_IDS = [32, 33, 35, 37, 136, 205, 206, 239]
N, K, Q, QI = 60, 33, 20, 80


def load(d, name):
    with open(os.path.join(d, name), encoding="utf-8") as f:
        return json.load(f)


def main(d):
    old, n30, n01 = load(d, "owner_mouse_2026-11-24.json"), load(d, "owner_mouse_2026-11-30.json"), load(d, "owner_mouse_2026-12-01.json")
    api._f2_state()
    with np.load(api.F2S_COHORT_PATH, allow_pickle=False) as z:
        C1 = z["C"][[float(s) for s in z["sizes"]].index(1.0)]
    by_old = {s["id"]: s["windows"] for s in old["samples"]}
    by_01 = {s["id"]: s["windows"] for s in n01["samples"]}
    W = lambda ws: np.concatenate([np.asarray(w, np.float64) for w in ws])
    profiles = [("A (5 days)", W([by_old[i] for i in A_IDS]), 0.262084),
                ("P30 (30 Nov)", W([s["windows"] for s in n30["samples"]]), 0.701875),
                ("P01a (1 Dec 07:10)", W([by_01[i] for i in range(338, 346)]), None),
                ("P01b (1 Dec 07:28, live)", W([by_01[i] for i in range(342, 350)]), 0.7707)]
    sets = [("22-24 Nov", [c["windows"] for c in old["checks"]]), ("30 Nov", [c["windows"] for c in n30["checks"]]),
            ("1 Dec", [c["windows"] for c in n01["checks"]])]
    emb = {name: [api._f2_embed(np.asarray(w, np.float64)[-N:]) for w in ws] for name, ws in sets}
    for label, P, live in profiles:
        n = len(P)
        E = api._f2_embed(P)[None]
        used = np.random.default_rng(api.F2_NEG_SEED).choice(len(C1), 2 * n, replace=False)
        unused = np.setdiff1d(np.arange(len(C1)), used)
        full, oof = api.f2s_fit(E, C1[used][None])
        t_f2 = float(np.percentile(oof.ravel(), Q))
        t_imp = float(np.percentile(full.predict_proba(C1[unused])[:, 1], QI))
        t_min = min(t_f2, t_imp)
        ok = "" if live is None else (" (live, equal)" if abs(t_f2 - live) < 5e-5 else f" (LIVE WAS {live}: NOT EQUAL)")
        out = [f"{label}: F2 {t_f2:.4f}{ok}, cohort-80th {t_imp:.4f}, MIN80 {t_min:.4f}"]
        for name, es in emb.items():
            f2 = mi = 0
            for e in es:
                sc = full.predict_proba(e)[:, 1]
                f2 += int((sc < t_f2).sum() >= K)
                mi += int((sc < t_min).sum() >= K)
            out.append(f"{name}: passkey F2 {f2}/{len(es)}, MIN80 {mi}/{len(es)}")
        print(" | ".join(out))


if __name__ == "__main__":
    main(sys.argv[1])
