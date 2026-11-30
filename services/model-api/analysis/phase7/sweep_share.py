"""Steady-sweep windows among impostors (30 Nov 2026), model-free.

The owner's work-session profile turned him down at the start of use and after every passkey; the windows it rejected
were steady movement (step variability cv <= 0.6 and at most 6 speed bursts per window), which no enrolment sample
holds. A rule that leaves such windows unscored (as near-still windows already are) removed all nine of his false
locks of 30 Nov in a replay. Before it is weighed with a model: how much of an impostor's movement would it leave
unscored? The features are those of the in-pod replay (scratchpad glide_feats.js), on the windows the earlier
comparisons used: the 20 held-out SapiMouse users (run_ru.impostor_data) and the 10 Balabit users
(run_onesit_q3.balabit_windows). Prints shares only.

    docker run --rm -m 6g -v <repo>:/repo -w /repo continuum/model-api:local \
        python /repo/services/model-api/analysis/phase7/sweep_share.py --balabit /repo/data/balabit/training_files
"""
import argparse
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import run_ru as RU  # noqa: E402
import run_onesit_q3 as Q3  # noqa: E402


def feats(X):
    """X: (n, 50, 2) windows of |dx|,|dy|. Returns cv, bursts and the share of steps under 2 px per window."""
    m = np.hypot(X[..., 0], X[..., 1]).astype(np.float64)
    mean = m.mean(axis=1)
    cv = m.std(axis=1) / np.where(mean > 0, mean, 1.0)
    med = np.median(m, axis=1)
    mid = m[:, 1:-1]
    peaks = ((mid > m[:, :-2]) & (mid >= m[:, 2:]) & (mid > (med * 1.5)[:, None])).sum(axis=1)
    u2 = (m < 2).mean(axis=1)
    return cv, peaks, u2


RULES = {
    "cv60b6": lambda cv, pk, u2: (cv <= 0.6) & (pk <= 6),
    "cv65b6u5": lambda cv, pk, u2: (cv <= 0.65) & (pk <= 6) & (u2 <= 0.05),
    "glide": lambda cv, pk, u2: (cv <= 0.6) & (pk <= 5) & (u2 == 0),
}


def report(name, data):
    allX = [X for X in data.values() if len(X)]
    if not allX:
        print(f"{name}: no windows")
        return
    cv, pk, u2 = feats(np.concatenate(allX))
    line = [f"{name}: {len(data)} users, {len(cv)} windows"]
    for r, f in RULES.items():
        line.append(f"{r} {100 * f(cv, pk, u2).mean():.1f}%")
    per = []
    for u, X in data.items():
        if len(X):
            c, p, s = feats(X)
            per.append(100 * RULES["cv60b6"](c, p, s).mean())
    line.append(f"| cv60b6 per user: median {np.median(per):.1f}%, max {np.max(per):.1f}%")
    print("  ".join(line))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--balabit", required=True)
    a = ap.parse_args()
    sapi = RU.impostor_data(5.0)
    report("SapiMouse held-out (raw)", {u: d["raw"] for u, d in sapi.items()})
    report("Balabit", Q3.balabit_windows(a.balabit))


if __name__ == "__main__":
    main()
