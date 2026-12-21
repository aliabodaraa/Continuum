"""Review round 1, part C: the analysis fixed in artifacts/review_r1/PREREGISTRATION_R3.md. Runs once.

    python services/model-api/analysis/review_r1/analyze_sb.py [--smoke]     # artifacts/review_r1/sb_result.json / .txt
"""
import argparse
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
for _p in ("phase3", "phase7"):
    sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", _p)))
sys.path.insert(0, HERE)
import analyze_ec as AE  # noqa: E402
import run_ft as F  # noqa: E402
import run_sb as S  # noqa: E402

PAIRS = (("FROZEN", "SCRATCH"), ("FROZEN", "FULL"), ("FULL", "SCRATCH"))


def ms(v):
    v = np.asarray(v, float)
    return {"mean": float(v.mean()), "sd": float(v.std(ddof=1)), "n": int(len(v))}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--smoke", action="store_true")
    a = ap.parse_args()
    name = os.path.join(S.ROOT, "artifacts", "review_r1", "sb_smoke_result" if a.smoke else "sb_result")
    if os.path.exists(name + ".json") and not a.smoke:
        raise SystemExit("sb_result.json exists: the analysis runs once")
    hashes = {} if a.smoke else S.verify_frozen()
    res = {**hashes, "smokeTest": a.smoke, "epochsCap": S.EPOCHS, "patience": S.PATIENCE, "sizes": {}}
    L = [f"REVIEW R1-C: personal typing model under the short limits ({S.EPOCHS} epochs, patience {S.PATIENCE})"]
    for size in S.SIZES:
        U = {arm: AE.load(os.path.join(S.OUT, "smoke" if a.smoke else "parts", size, arm)) for arm in S.ARMS}
        ids = [u[0] for u in U["FROZEN"]]
        if any([u[0] for u in U[arm]] != ids for arm in S.ARMS) or (not a.smoke and len(ids) != 99):
            raise SystemExit(f"size {size}: the arms are not complete")
        X = {arm: {u[0]: u[3] for u in U[arm]} for arm in S.ARMS}
        P = {arm: AE.per_size(U[arm]) for arm in S.ARMS}
        col = lambda arm, key: [X[arm][i][key] for i in ids]  # noqa: E731
        row = {"owners": len(ids), "arms": {}, "comparisons": {}, "shortAgainstLong": {}}
        for arm in S.ARMS:
            row["arms"][arm] = {"epochsRun": ms(col(arm, "epochsRun")), "stoppedAtCap": int(sum(col(arm, "stoppedAtCap"))),
                                "perUserAuc": ms([P[arm]["_auc"][i] for i in ids]),
                                **{k: P[arm][k] for k in ("far", "frr", "pooledEer")}}
            r = row["arms"][arm]
            L.append(f"{size:>3} {arm:<7}: AUC {r['perUserAuc']['mean']:.4f} ± {r['perUserAuc']['sd']:.4f} | FAR {r['far'] * 100:.1f} "
                     f"FRR {r['frr'] * 100:.1f} EER {r['pooledEer'] * 100:.1f} | epochs {r['epochsRun']['mean']:.1f} ± "
                     f"{r['epochsRun']['sd']:.1f} (at the cap {r['stoppedAtCap']})")
        for x, y in PAIRS:                                               # paired difference of the per-user AUC
            d = AE.boot([P[x]["_auc"][i] - P[y]["_auc"][i] for i in ids])
            row["comparisons"][f"{x}_minus_{y}"] = {**d, "differs": bool(d["lo"] > 0 or d["hi"] < 0)}
            L.append(f"{size:>3} AUC {x} - {y}: {d['mean']:+.4f} [{d['lo']:+.4f}, {d['hi']:+.4f}] | higher for {d['higherFor']}, "
                     f"lower for {d['lowerFor']} of {d['n']}")
        if not a.smoke:                                                  # the same arm with part A's limits (100 epochs, patience 10)
            for arm in S.ARMS:
                long_ = AE.per_size(AE.load(os.path.join(F.OUT, "parts", size, arm)))["_auc"]
                d = AE.boot([long_[i] - P[arm]["_auc"][i] for i in ids])
                row["shortAgainstLong"][arm] = {**d, "longMean": float(np.mean([long_[i] for i in ids])),
                                                "differs": bool(d["lo"] > 0 or d["hi"] < 0)}
                L.append(f"{size:>3} {arm:<7} AUC long - short: {d['mean']:+.4f} [{d['lo']:+.4f}, {d['hi']:+.4f}] "
                         f"(long {row['shortAgainstLong'][arm]['longMean']:.4f})")
        found = [x for x in X["FROZEN"].values() if x.get("ecFound")]
        diffs = [x["ecMaxDiff"] for x in found if x.get("ecMaxDiff") is not None]
        row["storedModelCheck"] = {"owners": len(found), "sameEpochs": int(sum(x["ecSameEpochs"] for x in found)),
                                   "maxScoreDiff": float(max(diffs)) if diffs else None}
        c = row["storedModelCheck"]
        L.append(f"{size:>3} FROZEN against experiment EC's stored models: {c['sameEpochs']} of {c['owners']} with the same epochs, "
                 f"largest score difference {c['maxScoreDiff']}")
        res["sizes"][size] = row
    json.dump(res, open(name + ".json", "w"), indent=1)
    open(name + ".txt", "w", encoding="utf-8").write("\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
