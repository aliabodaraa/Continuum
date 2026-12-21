"""Analysis of review round 1, part C (artifacts/review_r1/PREREGISTRATION_R2.md).

    python services/model-api/analysis/review_r1/analyze_orig.py      # artifacts/review_r1/orig_result.json / .txt

Typing: Lu et al.'s design against the paper's design (stored scores of experiment IM), the same 99 owners, 98 impostors
each, twenty-window decisions, each design under both votes. Mouse: SapiMouse's method against the paper's channel
(g2_scores_*.json), the same people and recordings, the movement of five blocks per decision.
"""
import glob
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MA = os.path.normpath(os.path.join(HERE, "..", ".."))
for _p in ("phase7", "phase3", "phase2", "phase1"):
    sys.path.insert(0, os.path.join(MA, "analysis", _p))
sys.path.insert(0, HERE)
import ks_common as KC  # noqa: E402
import eval_decision_level as E  # noqa: E402
import run_orig as RO  # noqa: E402

ROOT = RO.ROOT
REV = os.path.join(ROOT, "artifacts", "review_r1")
N_BOOT, SEED = 10000, 17
VOTES = {"lu": 4, "paper": 10}           # low windows needed out of 20: more than 3 (Lu et al.), at least 10 (the paper)
BLOCKS, IMP_BLOCKS = 5, 12               # five blocks per decision; 12 blocks = the first 150 windows of the paper


def boot(v):
    v = np.asarray(v, float)
    v = v[np.isfinite(v)]
    m = v[np.random.default_rng(SEED).integers(0, len(v), (N_BOOT, len(v)))].mean(1)
    return {"n": int(len(v)), "mean": float(v.mean()), "ci95": [float(x) for x in np.percentile(m, [2.5, 97.5])]}


def typing(stamp):
    def load(folder):
        out = {}
        for f in glob.glob(os.path.join(folder, "*.json")):
            r = json.load(open(f))
            out[int(r["participant"])] = r
        return out
    lu = load(os.path.join(RO.OUT, "parts", "typing"))
    ours = load(os.path.join(ROOT, "artifacts", "phase7", "im", "parts"))
    if sorted(lu) != sorted(ours) or len(lu) != 99 or any(r.get("preregistrationR2Sha256") != stamp for r in lu.values()):
        raise SystemExit("typing: 99 owners of this registration expected")
    res = {"users": 99, "checkMaxDiff": max(r["checkMaxDiff"] for r in lu.values())}
    auc = {}
    for name, recs in (("lu", lu), ("paper", ours)):
        G, I, per, wa = [], [], {}, []
        for t in sorted(recs):
            r = recs[t]
            gb = KC.blocks(np.asarray(r["genuine"], float))
            ib = [b for v in r["runs"].values() for b in KC.blocks(np.asarray(v, float))]
            G += gb; I += ib
            per[t] = E.auc_fast(np.array([b.mean() for b in gb]), np.array([b.mean() for b in ib]))
        g, i = np.array([b.mean() for b in G]), np.array([b.mean() for b in I])
        gl, il = np.array([(b < 0.5).sum() for b in G]), np.array([(b < 0.5).sum() for b in I])
        auc[name] = per
        res[name] = {"perUserAuc": boot(list(per.values())), "pooledEer": float(E.eer_fast(g, i)),
                     "genuineDecisions": len(G), "impostorDecisions": len(I),
                     "epochsMean": float(np.mean([r["epochsRun"] for r in recs.values()])),
                     "votes": {k: {"far": float((il < v).mean()), "frr": float((gl >= v).mean())} for k, v in VOTES.items()}}
    res["aucPaperMinusLu"] = boot([auc["paper"][t] - auc["lu"][t] for t in sorted(lu)])
    return res


def pct(ref, s):
    """Percentile (0-100) of each score among the user's own enrolment scores."""
    ref = np.sort(np.asarray(ref, float))
    return 100.0 * np.searchsorted(ref, np.asarray(s, float), side="right") / len(ref)


def groups(v, k):
    return [v[a:a + k] for a in range(0, len(v) - k + 1, k)]


def mouse(stamp):
    docs = [json.load(open(os.path.join(RO.OUT, "parts", "mouse", f"scores_s{s}.json"))) for s in (0, 1, 2)]
    if any(d.get("preregistrationR2Sha256") != stamp for d in docs):
        raise SystemExit("mouse: scores of another registration")
    g2 = json.load(open(os.path.join(REV, "g2_result.json")))
    res, diffs = {"seeds": [d["seed"] for d in docs], "valTop1": [d["valTop1"] for d in docs]}, []
    for mine, theirs in (("paper19", "paper20"), ("setAside", "setAside")):
        targets = g2[mine]["targets"]
        ours = g2[mine]["measures"]["perUserAuc60"]["perUser"]
        row60 = [r for r in g2[mine]["measures"]["tableRows"]["rows"] if r["windows"] == 60][0]
        per, per_seed = {u: [] for u in targets}, []
        for d in docs:
            recs = {r["participant"]: r for r in d["groups"][theirs]}
            P, Q, acc = [], [], {q: {"g": [], "i": []} for q in (10, 20)}
            for u in targets:
                r = recs[u]
                G = groups(np.asarray(r["genuine"], float), BLOCKS)
                I = [x for v in r["runs"].values() for x in groups(np.asarray(v, float)[:IMP_BLOCKS], BLOCKS)]
                g, i = np.array([x.mean() for x in G]), np.array([x.mean() for x in I])
                per[u].append(E.auc_fast(g, i) if len(g) else float("nan"))
                P += [pct(r["enrolScores"], x).mean() for x in G]; Q += [pct(r["enrolScores"], x).mean() for x in I]
                for q in acc:
                    t = np.percentile(r["enrolScores"], q)
                    acc[q]["g"] += list(g < t); acc[q]["i"] += list(i >= t)
            per_seed.append({"pooledEer": float(E.eer_fast(np.array(P), np.array(Q))), "genuineDecisions": len(P),
                             "impostorDecisions": len(Q),
                             **{f"q{q}": {"far": float(np.mean(a["i"])), "frr": float(np.mean(a["g"]))} for q, a in acc.items()}})
        val = {u: float(np.nanmean(v)) for u, v in per.items()}
        mean = lambda f: float(np.mean([f(s) for s in per_seed]))  # noqa: E731
        d = [ours[u] - val[u] for u in targets]
        diffs += d
        res[mine] = {"targets": len(targets),
                     "sapimouse": {"perUserAuc": boot(list(val.values())), "pooledEer": mean(lambda s: s["pooledEer"]),
                                   "q20": {k: mean(lambda s: s["q20"][k]) for k in ("far", "frr")},
                                   "q10": {k: mean(lambda s: s["q10"][k]) for k in ("far", "frr")}, "perSeed": per_seed},
                     "paper": {"perUserAuc": g2[mine]["measures"]["perUserAuc60"]["mean"],
                               "far": row60["far"], "frr": row60["frr"], "pooledEer": row60["pooledEer"]},
                     "aucPaperMinusSapimouse": boot(d)}
    res["bothGroups"] = {"aucPaperMinusSapimouse": boot(diffs)}
    return res


def main():
    stamp = RO.verify_frozen()["preregistrationR2Sha256"]
    out = os.path.join(REV, "orig_result")
    if os.path.exists(out + ".json"):
        raise SystemExit("analysed once already")
    t, m = typing(stamp), mouse(stamp)
    ci = lambda b: f"{b['mean']:.4f} [{b['ci95'][0]:.4f}, {b['ci95'][1]:.4f}]"  # noqa: E731
    L = ["REVIEW R1-C: the published methods under the paper's protocol", "",
         f"TYPING, 99 owners, 98 impostors each, 20-window decisions (check of the paper's scores: {t['checkMaxDiff']:.1e})"]
    for name in ("lu", "paper"):
        r = t[name]
        L.append(f"  {name:<5} design: per-user AUC {ci(r['perUserAuc'])} | pooled EER {r['pooledEer'] * 100:.1f}% | " + " | ".join(
            f"vote {k} ({VOTES[k]} of 20): FAR {v['far'] * 100:.1f}% FRR {v['frr'] * 100:.1f}%" for k, v in r["votes"].items())
            + f" | {r['genuineDecisions']} genuine, {r['impostorDecisions']} impostor decisions, {r['epochsMean']:.1f} epochs")
    L += [f"  AUC paper minus Lu: {ci(t['aucPaperMinusLu'])}", "", f"MOUSE, validation top-1 of the three networks {m['valTop1']}"]
    for name in ("paper19", "setAside"):
        r = m[name]
        s, p = r["sapimouse"], r["paper"]
        L.append(f"  {name} ({r['targets']}): SapiMouse per-user AUC {ci(s['perUserAuc'])}, EER {s['pooledEer'] * 100:.1f}%, q20 FAR "
                 f"{s['q20']['far'] * 100:.1f}% FRR {s['q20']['frr'] * 100:.1f}%, q10 FAR {s['q10']['far'] * 100:.1f}% FRR "
                 f"{s['q10']['frr'] * 100:.1f}% | paper AUC {p['perUserAuc']:.4f}, EER {p['pooledEer'] * 100:.1f}%, FAR {p['far'] * 100:.1f}% "
                 f"FRR {p['frr'] * 100:.1f}% | AUC paper minus SapiMouse {ci(r['aucPaperMinusSapimouse'])}")
    L.append(f"  both groups: AUC paper minus SapiMouse {ci(m['bothGroups']['aucPaperMinusSapimouse'])}")
    KC.write_json(out + ".json", {"preregistrationR2Sha256": stamp, "typing": t, "mouse": m}, indent=1)
    open(out + ".txt", "w", encoding="utf-8").write("\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
