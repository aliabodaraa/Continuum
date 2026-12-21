"""Review round 1, part A: the analysis fixed in artifacts/review_r1/PREREGISTRATION_R1.md.

    python services/model-api/analysis/review_r1/analyze_ft.py [--smoke]     # artifacts/review_r1/ft_result.json / .txt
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


def ms(v):
    v = np.asarray(v, float)
    return {"mean": float(v.mean()), "sd": float(v.std(ddof=1)), "n": int(len(v))}


def ratio(num, den):
    num, den = np.asarray(num, float), np.asarray(den, float)
    idx = np.random.default_rng(AE.SEED).integers(0, len(num), (AE.B, len(num)))
    r = num[idx].mean(1) / den[idx].mean(1)
    return {"ratio": float(num.mean() / den.mean()), "lo": float(np.percentile(r, 2.5)), "hi": float(np.percentile(r, 97.5))}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--smoke", action="store_true")
    a = ap.parse_args()
    hashes = {} if a.smoke else F.verify_frozen()
    res, L = {**hashes, "smokeTest": a.smoke, "sizes": {}}, ["REVIEW R1-A: personal typing model, equal settings (100 epochs, patience 10)"]
    for size in F.SIZES:
        U = {arm: AE.load(os.path.join(F.OUT, "smoke" if a.smoke else "parts", size, arm)) for arm in F.ARMS}
        ids = [u[0] for u in U["FROZEN"]]
        if any([u[0] for u in U[arm]] != ids for arm in F.ARMS) or (not a.smoke and len(ids) != 99):
            raise SystemExit(f"size {size}: the arms are not complete")
        X = {arm: {u[0]: u[3] for u in U[arm]} for arm in F.ARMS}
        S = {arm: AE.per_size(U[arm]) for arm in F.ARMS}
        col = lambda arm, key: [X[arm][i][key] for i in ids]  # noqa: E731
        row = {"owners": len(ids), "arms": {}, "comparisons": {}}
        for arm in F.ARMS:
            row["arms"][arm] = {**{k: ms(col(arm, k)) for k in ("trainSeconds", "epochsRun", "secondsPerEpoch")},
                                "trainableWeights": X[arm][ids[0]]["trainableWeights"],
                                "stoppedAtCap": int(sum(col(arm, "stoppedAtCap"))),
                                "perUserAuc": ms([S[arm]["_auc"][i] for i in ids]),
                                **{k: S[arm][k] for k in ("far", "frr", "pooledEer")}}
            r = row["arms"][arm]
            L.append(f"{size:>3} {arm:<7}: {r['trainSeconds']['mean']:.1f} ± {r['trainSeconds']['sd']:.1f} s | epochs {r['epochsRun']['mean']:.1f} ± "
                     f"{r['epochsRun']['sd']:.1f} (cap {r['stoppedAtCap']}) | {r['secondsPerEpoch']['mean']:.3f} ± {r['secondsPerEpoch']['sd']:.3f} s/epoch | "
                     f"AUC {r['perUserAuc']['mean']:.4f} | FAR {r['far'] * 100:.1f} FRR {r['frr'] * 100:.1f} | weights {r['trainableWeights']}")
        for arm in ("FULL", "SCRATCH"):
            t = ratio(col(arm, "trainSeconds"), col("FROZEN", "trainSeconds"))
            e = ratio(col(arm, "secondsPerEpoch"), col("FROZEN", "secondsPerEpoch"))
            d = AE.boot([S["FROZEN"]["_auc"][i] - S[arm]["_auc"][i] for i in ids])
            row["comparisons"][f"{arm}_vs_FROZEN"] = {"timeRatio": t, "perEpochRatio": e, "aucFrozenMinusOther": d,
                                                      "speedUpClaim": t["lo"] > 1}
            L.append(f"{size:>3} {arm} / FROZEN: time x{t['ratio']:.2f} [{t['lo']:.2f}, {t['hi']:.2f}], per epoch x{e['ratio']:.2f} "
                     f"[{e['lo']:.2f}, {e['hi']:.2f}] | AUC FROZEN-{arm} {d['mean']:+.4f} [{d['lo']:+.4f}, {d['hi']:+.4f}]")
        res["sizes"][size] = row
    name = os.path.join(F.ROOT, "artifacts", "review_r1", "ft_smoke_result" if a.smoke else "ft_result")
    json.dump(res, open(name + ".json", "w"), indent=1)
    open(name + ".txt", "w", encoding="utf-8").write("\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
