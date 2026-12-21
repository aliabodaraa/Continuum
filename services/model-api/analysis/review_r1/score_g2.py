"""Review round 1, part B (artifacts/review_r1/PREREGISTRATION_R1.md): the paper's mouse system, unchanged, on the 20
SapiMouse people set aside. First the same lines must reproduce the paper's numbers on its 19 people.

    python services/model-api/analysis/review_r1/score_g2.py --threads 6     # artifacts/review_r1/g2_result.json / .txt
"""
import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "sm_split")))
import sm_common as S  # noqa: E402
import l_common as LC  # noqa: E402
import score_sm as SS  # noqa: E402

OUT = os.path.join(S.ROOT, "artifacts", "review_r1")


def verify_frozen():
    want = json.load(open(os.path.join(OUT, "PREREGISTRATION_R1.sha256")))
    bad = [p for p in want if S.sha(os.path.join(S.ROOT, p)) != want[p]]
    if bad:
        raise SystemExit(f"frozen files differ: {bad}")
    return {"preregistrationR1Sha256": want["artifacts/review_r1/PREREGISTRATION_R1.md"]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--threads", type=int, default=6)
    a = ap.parse_args()
    hashes = verify_frozen()
    out = os.path.join(OUT, "g2_result")
    if os.path.exists(out + ".json"):
        raise SystemExit("already scored once")
    import tensorflow as tf
    tf.config.threading.set_intra_op_parallelism_threads(a.threads)
    j = json.load(open(S.SPLIT_J))
    cohort = list(j["baseTraining"])
    aside, dev = list(j["lockbox"]), list(j["development"])
    if set(aside) & set(cohort) or set(aside) & set(dev) or set(aside) - set(json.load(open(S.HOLDOUT_J40))["holdout_users"]):
        raise SystemExit("the set-aside people are not outside the network's training")
    emb = S.embedder(S.ORIG_NET, S.ORIG_SCALER)
    W = S.Windows("review R1-B")
    res, L = {**hashes}, ["REVIEW R1-B: the paper's mouse system on the people set aside"]
    for name, people in (("paper19", dev), ("setAside", aside)):
        targets = S.numeric([u for u in people if len(W.get(u, "long")) >= LC.BUDGET])
        pool = [u for u in people if len(W.get(u, "short"))]
        units = SS.score(emb, W, targets, pool, cohort)
        m = SS.measures(units, targets)
        if name == "paper19":
            got, ok = SS.thesis_check(m)
            if not all(ok.values()):
                raise SystemExit(f"the paper's numbers were not reproduced: {got}")
        res[name] = {"targets": targets, "impostorPool": pool, "measures": m}
        S.write_json(os.path.join(OUT, f"g2_scores_{name}.json"), {"units": LC.units_to_json(units)})
        p = m["perUserAuc60"]
        L.append(f"{name}: {len(targets)} people, {len(pool)} in the impostor pool, per-user AUC at 60 {p['mean']:.4f} "
                 f"[{p['ci95'][0]:.4f}, {p['ci95'][1]:.4f}]")
        for r in m["tableRows"]["rows"]:
            L.append(f"  N={r['windows']:>2} ({r['lowNeeded']} low): FAR {r['far'] * 100:.1f}%  FRR {r['frr'] * 100:.1f}%  EER "
                     f"{r['pooledEer'] * 100:.1f}%  AUC {r['perUserAuc']:.4f} | live {r['live']['promptsPerMinMean']:.2f}/min, caught "
                     f"{r['live']['impostorRunsCaught'] * 100:.1f}%, {r['live']['timeToCatchMeanS']:.1f} s")
        w = m["tableRows"]["singleWindow"]
        L.append(f"  single window: AUC {w['auc']:.3f}, EER {w['eer'] * 100:.1f}%")
    S.write_json(out + ".json", res, indent=1)
    S.write_text(out + ".txt", "\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
