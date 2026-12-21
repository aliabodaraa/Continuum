"""Review round 1, supplement: three paired differences that the revised paper states and that the two frozen analyses
(analyze_ft.py, analyze_sb.py) did not store. Descriptive, written on 18 Dec 2026 AFTER both results had been read; it
adds no test and changes no reading rule. Same data, same per-user AUC and same bootstrap as the frozen analyses.

    python services/model-api/analysis/review_r1/supplement_r1.py        # artifacts/review_r1/supplement_r1.json / .txt

  FULL - SCRATCH under the long limits (100 epochs, patience 10): the paper says the three trainings are at the same
      level with all the training windows, and that the base model with every layer trained is the most accurate with
      five passages.
  FROZEN under the short limits (30, 6) - SCRATCH under the long ones: the paper sets these two at equal accuracy.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
for _p in ("phase3", "phase7"):
    sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", _p)))
import analyze_ec as AE  # noqa: E402

ROOT = os.path.normpath(os.path.join(HERE, "..", "..", "..", ".."))
R1 = os.path.join(ROOT, "artifacts", "review_r1")


def auc(run, size, arm):
    users = AE.load(os.path.join(R1, run, "parts", size, arm))
    return [u[0] for u in users], AE.per_size(users)["_auc"]


res, L = {"note": "descriptive supplement, computed after ft_result and sb_result were read", "sizes": {}}, []
for size in ("130", "all"):
    ids, long_scratch = auc("ft", size, "SCRATCH")
    _, long_full = auc("ft", size, "FULL")
    ids_s, short_frozen = auc("sb", size, "FROZEN")
    if ids != ids_s or len(ids) != 99:
        raise SystemExit(f"size {size}: owners differ")
    row = {}
    for key, a, b in (("FULL_long_minus_SCRATCH_long", long_full, long_scratch),
                      ("FROZEN_short_minus_SCRATCH_long", short_frozen, long_scratch)):
        d = AE.boot([a[i] - b[i] for i in ids])
        row[key] = {**d, "differs": bool(d["lo"] > 0 or d["hi"] < 0)}
        L.append(f"{size:>3} AUC {key}: {d['mean']:+.4f} [{d['lo']:+.4f}, {d['hi']:+.4f}] | higher for {d['higherFor']}, "
                 f"lower for {d['lowerFor']} of {d['n']}")
    res["sizes"][size] = row
json.dump(res, open(os.path.join(R1, "supplement_r1.json"), "w"), indent=1)
open(os.path.join(R1, "supplement_r1.txt"), "w", encoding="utf-8").write("\n".join(L) + "\n")
print("\n".join(L))
