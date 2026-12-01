"""Old profile against new, with today's code (1 Dec 2026, descriptive; the owner asked: "check in git, the system
accepted me when we used only the dots"). Every head is fitted exactly as the live code fits it (api.py, F2: the frozen
network, the cohort, the logistic head, the leave-one-sample-out threshold at the 20th percentile; vote 33 of 60).
Arms, by the samples they are built from:
    A      his profile live from 24 Oct to 24 Nov: samples 32, 33, 35, 37, 136, 205, 206, 239 (dots, five days,
           13 Sep - 5 Oct). Validity: its threshold must equal the one his 22-24 Nov checks were scored with.
    D1     six dot samples of ONE sitting (27-32, 13 Sep 21:29-21:30).
    NOW    his eight samples of 30 Nov (one sitting, 14:44-14:50 UTC).
Scored: his 558 checks of 22-24 Nov (ordinary use, as recorded) and his three checks of 30 Nov after the profile.
A check asks for the passkey when 33 or more of its 60 windows are below the threshold. Aggregates only.
    docker run --rm -m 6g -e OPENBLAS_NUM_THREADS=1 -e ARTIFACTS_DIR=/repo/artifacts -v <repo>:/repo:ro \
        -v <private dir>:/data:ro continuum/model-api:local python \
        /repo/services/model-api/analysis/phase7/owner_old_vs_now.py /data/owner_mouse_2026-11-24.json \
        /data/owner_mouse_2026-11-30.json
"""
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "..")))
import api  # noqa: E402

A_IDS = [32, 33, 35, 37, 136, 205, 206, 239]
D1_IDS = [27, 28, 29, 30, 31, 32]
N, K, Q = 60, 33, 20


def fit(windows):
    E = api._f2_embed(windows)[None]                     # sizes (1,): exactly F2
    with np.load(api.F2S_COHORT_PATH, allow_pickle=False) as z:
        C1 = z["C"][[float(s) for s in z["sizes"]].index(1.0)][None]
    full, oof = api.f2s_fit(E, api.f2s_negatives(C1, len(windows)))
    return full, float(np.percentile(oof.ravel(), Q))


def lows(head, thr, windows):
    sc = head.predict_proba(api._f2_embed(np.asarray(windows, np.float64)[-N:]))[:, 1]
    return int((sc < thr).sum()), len(sc)


def main(old_path, new_path):
    with open(old_path, encoding="utf-8") as f:
        old = json.load(f)
    with open(new_path, encoding="utf-8") as f:
        new = json.load(f)
    api._f2_state()
    by_id = {s["id"]: np.asarray(s["windows"], np.float64) for s in old["samples"]}
    arms = [("A (dots, 5 days)", np.concatenate([by_id[i] for i in A_IDS])),
            ("D1 (dots, 1 sitting)", np.concatenate([by_id[i] for i in D1_IDS])),
            ("NOW (30 Nov, 1 sitting)", np.concatenate([np.asarray(s["windows"], np.float64) for s in new["samples"]]))]
    live_thr = sorted({round(float(c["threshold"]), 6) for c in old["checks"] if c.get("threshold") is not None})
    live_susp = sum(1 for c in old["checks"] if c.get("suspicious") and not c.get("warmup"))
    scored_old = [c for c in old["checks"] if c.get("windows") and len(c["windows"]) >= N]
    print(f"22-24 Nov: {len(old['checks'])} checks, {len(scored_old)} with 60 windows; live threshold(s) {live_thr}; "
          f"live passkey checks {live_susp}")
    for label, W in arms:
        head, thr = fit(W)
        ask_old, per_day = 0, {}
        for c in scored_old:
            lo, n = lows(head, thr, c["windows"])
            day = str(c["checked_at"])[:10]
            per_day.setdefault(day, [0, 0])
            per_day[day][1] += 1
            if lo >= K:
                ask_old += 1
                per_day[day][0] += 1
        today = []
        for c in new["checks"]:
            lo, n = lows(head, thr, c["windows"])
            today.append(f"{lo}/{n}{' PASSKEY' if lo >= K else ''}")
        days = " ".join(f"{d[5:]}: {v[0]}/{v[1]}" for d, v in sorted(per_day.items()))
        print(f"{label:24s} windows {len(W)} threshold {thr:.6f} | 22-24 Nov passkey checks {ask_old}/{len(scored_old)} "
              f"({100 * ask_old / max(1, len(scored_old)):.1f}%; {days}) | 30 Nov checks: {', '.join(today)}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
