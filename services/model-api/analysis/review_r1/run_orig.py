"""Review round 1, part C (artifacts/review_r1/PREREGISTRATION_R2.md): the two published methods under the paper's own
protocol, on the same people and the same recordings as the paper's channels (reviewer comment 2).

    python services/model-api/analysis/review_r1/run_orig.py --typing --threads 4 --part 0 --of 4    # then parts 1, 2, 3
    python services/model-api/analysis/review_r1/run_orig.py --mouse --seed 0 --threads 6        # then 1, 2
    add --smoke for a short run under artifacts/review_r1/orig/smoke/

Typing: run_ks.run_target line for line (the paper's data, split, negatives and seeds), with Lu et al.'s design in place
of the fine-tuned base: the same architecture with fresh weights, every layer trainable, at most 1,000 epochs (their number), patience 10.
Mouse: SapiMouse's method (128-event blocks, the FCN trained with its recipe, a one-class SVM per user on the whole
three-minute session), the network trained on the paper's 80 people, scored on the paper's 20 people and on the 20 set
aside.
"""
import argparse
import glob
import hashlib
import json
import os
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MA = os.path.normpath(os.path.join(HERE, "..", ".."))
for _p in (os.path.join(MA, "analysis", "phase6"), os.path.join(MA, "analysis", "phase7"),
           os.path.join(MA, "analysis", "phase3"), MA):
    if _p not in sys.path:
        sys.path.insert(0, _p)
ROOT = os.path.normpath(os.path.join(MA, "..", ".."))
OUT = os.path.join(ROOT, "artifacts", "review_r1", "orig")
SHA_FILE = os.path.join(ROOT, "artifacts", "review_r1", "PREREGISTRATION_R2.sha256")
FROZEN = ["artifacts/review_r1/PREREGISTRATION_R2.md"] + \
         ["services/model-api/analysis/review_r1/" + f for f in ("run_orig.py", "analyze_orig.py")]
LU_EPOCHS, LU_PATIENCE = 1000, 10      # 1,000 epochs as in their Section 5.2; they name no stopping rule
SEEDS = (101, 102, 103)
PARTS = 8                      # contiguous parts of the enrolment for out-of-sample scores, as in sapimouse_channel.py


def verify_frozen():
    want = json.load(open(SHA_FILE))
    got = {p: hashlib.sha256(open(os.path.join(ROOT, p), "rb").read()).hexdigest() for p in FROZEN}
    bad = [p for p in FROZEN if want.get(p) != got[p]]
    if bad:
        raise SystemExit(f"frozen files differ: {bad}")
    return {"preregistrationR2Sha256": got[FROZEN[0]]}


# ---------------------------------------------------------------------------------------------- typing ---
def typing_target(tid, K, kpid, NEG, npid, neg_pool, imp_pool, scaler, design, epochs):
    """run_ks.run_target, with the model and its limits chosen by `design`: 'lu' or 'paper' (the check)."""
    import run_sc as RS
    import tensorflow as tf
    from population_sweep import ENROL_FRAC, PACKET_RUN_LEN, VAL_FRAC, build_model, scale, split_with_gap
    from tensorflow.keras.callbacks import EarlyStopping
    rng = np.random.default_rng(1000 + int(tid))
    tf.keras.utils.set_random_seed(1000 + int(tid))
    own = K[kpid == tid]
    enrol_idx, test_idx = split_with_gap(len(own), ENROL_FRAC)
    enrol, held_out = own[enrol_idx], own[test_idx]
    tr_idx, va_idx = split_with_gap(len(enrol), 1.0 - VAL_FRAC)
    pos_tr, pos_va = enrol[tr_idx], enrol[va_idx]
    neg_parts = np.array([p for p in neg_pool])
    n_va = max(4, len(neg_parts) // 5)
    va_parts, tr_parts = neg_parts[:n_va], neg_parts[n_va:]
    want = max(len(pos_tr) * 2, 60)
    neg_tr_all = NEG[np.isin(npid, tr_parts)]
    neg_va_all = NEG[np.isin(npid, va_parts)]
    neg_tr = neg_tr_all[rng.choice(len(neg_tr_all), min(want, len(neg_tr_all)), replace=False)]
    neg_va = neg_va_all[rng.choice(len(neg_va_all), min(max(len(pos_va) * 2, 30), len(neg_va_all)), replace=False)]
    X_tr = scale(np.concatenate([pos_tr, neg_tr]), scaler)
    y_tr = np.concatenate([np.ones(len(pos_tr)), np.zeros(len(neg_tr))]).astype(np.int64)
    X_va = scale(np.concatenate([pos_va, neg_va]), scaler)
    y_va = np.concatenate([np.ones(len(pos_va)), np.zeros(len(neg_va))]).astype(np.int64)
    sh = rng.permutation(len(X_tr))
    X_tr, y_tr = X_tr[sh], y_tr[sh]
    model = RS.build_scratch(K.shape[1:]) if design == "lu" else build_model(K.shape[1:])
    hist = model.fit(X_tr, y_tr, validation_data=(X_va, y_va), epochs=epochs, batch_size=16, verbose=0,
                     callbacks=[EarlyStopping(patience=LU_PATIENCE if design == "lu" else 6, restore_best_weights=True,
                                              monitor="val_loss")])
    g = model.predict(scale(held_out, scaler), batch_size=256, verbose=0)[:, 1]
    runs = {}
    for part in imp_pool:
        block = K[kpid == part][:PACKET_RUN_LEN]
        if part != tid and len(block) >= 8:
            runs[str(int(part))] = [float(v) for v in
                                    model.predict(scale(block, scaler), batch_size=256, verbose=0)[:, 1]]
    trainable = int(sum(np.prod(w.shape) for w in model.trainable_weights))
    tf.keras.backend.clear_session()
    if not (np.isfinite(g).all() and all(np.isfinite(v).all() for v in runs.values())):
        raise SystemExit(f"target {tid}: non-finite scores")
    return {"participant": int(tid), "design": design, "eligible": True, "nEnrol": int(len(pos_tr)),
            "nHeldOut": int(len(held_out)), "nNegTrain": int(len(neg_tr)), "epochsRun": len(hist.history["loss"]),
            "trainableWeights": trainable, "genuine": [float(v) for v in g], "runs": runs}


def typing(a, stamp):
    import ks_common as KC
    import tensorflow as tf
    tf.config.threading.set_intra_op_parallelism_threads(a.threads)
    tf.config.experimental.enable_op_determinism()
    K, kpid = KC.load_h5(KC.KEYRECS)
    ids = [int(t) for t in KC.keyrecs_pools(kpid)[0]]
    manifest = json.load(open(os.path.join(KC.STUDY, "aalto_pool_ks.json")))
    PW, PP = KC.load_h5(os.path.join(ROOT, manifest["poolH5"]))
    neg_pool = [int(x) for x in manifest["kept"]][:KC.POOL_SIZES["A200"]]
    sel = np.isin(PP, neg_pool)
    NEG, npid, scaler = PW[sel], PP[sel], KC.load_scaler()
    folder = os.path.join(OUT, "smoke" if a.smoke else "parts", "typing")
    os.makedirs(folder, exist_ok=True)

    # the check: with the paper's design these lines must give the paper's stored scores for the first owner
    chk = typing_target(ids[0], K, kpid, NEG, npid, neg_pool, ids, scaler, "paper", KC.EPOCHS)
    ref = json.load(open(os.path.join(ROOT, "artifacts", "phase7", "im", "parts", f"{ids[0]}.json")))
    diff = max([float(np.abs(np.asarray(chk["genuine"]) - np.asarray(ref["genuine"])).max())] +
               [float(np.abs(np.asarray(chk["runs"][p]) - np.asarray(v)).max()) for p, v in ref["runs"].items()])
    print(f"[R2] check on owner {ids[0]} with the paper's design: largest difference {diff:.2e}", flush=True)
    if diff > 1e-3 or chk["nEnrol"] != ref["nEnrol"] or chk["epochsRun"] != ref["epochsRun"]:
        raise SystemExit("the paper's stored scores were not reproduced")

    t0 = time.time()
    todo = ids[:2] if a.smoke else ids[a.part::a.of]      # each owner has its own seed, so the parts change no result
    for k, tid in enumerate(todo):
        path = os.path.join(folder, f"{tid}.json")
        if os.path.exists(path) and not a.smoke:
            continue
        r = typing_target(tid, K, kpid, NEG, npid, neg_pool, ids, scaler, "lu", 2 if a.smoke else LU_EPOCHS)
        KC.write_json(path, {**stamp, "smokeTest": a.smoke, "checkMaxDiff": diff, **r})
        print(f"  {tid:>3} ({k + 1}/{len(todo)}): {r['epochsRun']} epochs, {len(r['runs'])} impostors, "
              f"{(time.time() - t0) / 60:.1f} min", flush=True)
    print("DONE typing", flush=True)


# ----------------------------------------------------------------------------------------------- mouse ---
def mouse(a, stamp):
    import tensorflow as tf
    from e_native_blocks import SM_EPOCHS, train_base_sapimouse
    from repr_arch_segm import units
    from repr_arch_study import DATA_DIR, FeatureScaler, _read_events, raw_steps
    from sklearn.svm import OneClassSVM
    from tensorflow.keras import Model
    tf.config.threading.set_intra_op_parallelism_threads(a.threads)
    split = json.load(open(os.path.join(ROOT, "artifacts", "repr_arch_study", "SPLIT_J.json")))
    base_users = sorted(split["baseTraining"], key=lambda u: int(u[4:]))
    groups = {"paper20": list(split["development"]), "setAside": list(split["lockbox"])}
    if len(base_users) != 80 or any(set(v) & set(base_users) for v in groups.values()):
        raise SystemExit("the split is not the paper's")

    def steps(u, tag):
        f = [c for c in sorted(glob.glob(os.path.join(DATA_DIR, u, "*.csv"))) if tag in os.path.basename(c)]
        return raw_steps(_read_events(f[0]))

    Xtr, ytr, Xva, yva = [], [], [], []
    for ci, u in enumerate(base_users):
        R = steps(u, "3min")
        cut = int(len(R) * 0.8)
        x, v = units("K", R, 0, cut), units("K", R, cut, None)
        Xtr.append(x); ytr += [ci] * len(x); Xva.append(v); yva += [ci] * len(v)
    Xtr, Xva, ytr, yva = np.concatenate(Xtr), np.concatenate(Xva), np.asarray(ytr), np.asarray(yva)
    scaler = FeatureScaler.fit(Xtr)
    seed = SEEDS[a.seed]
    t0 = time.time()
    net, hist, best = train_base_sapimouse(scaler.transform(Xtr), ytr, scaler.transform(Xva), yva, 80, seed,
                                           2 if a.smoke else SM_EPOCHS)
    val_top1 = float((net.predict(scaler.transform(Xva), batch_size=1024, verbose=0).argmax(1) == yva).mean())
    folder = os.path.join(OUT, "smoke" if a.smoke else "parts", "mouse")
    os.makedirs(folder, exist_ok=True)
    net.save(os.path.join(folder, f"fcn_blocks_s{a.seed}.h5"))
    scaler.save(os.path.join(folder, f"scaler_s{a.seed}.json"))
    print(f"[R2] seed {seed}: {len(Xtr)} training blocks, best epoch {best}, validation top-1 {val_top1:.3f}, "
          f"{(time.time() - t0) / 60:.1f} min", flush=True)
    emb = Model(net.input, net.get_layer("embedding").output)
    E = lambda X: emb.predict(scaler.transform(X), batch_size=512, verbose=0)  # noqa: E731
    out = {}
    for name, people in groups.items():
        test = {u: units("K", steps(u, "1min")) for u in people}
        temb = {u: E(x) for u, x in test.items() if len(x)}
        rows = []
        for u in people:
            Ee = E(units("K", steps(u, "3min")))
            loo = np.empty(len(Ee))
            for p in np.array_split(np.arange(len(Ee)), PARTS):
                if len(p):
                    rest = np.setdiff1d(np.arange(len(Ee)), p)
                    loo[p] = OneClassSVM(gamma="scale").fit(Ee[rest]).decision_function(Ee[p])
            oc = OneClassSVM(gamma="scale").fit(Ee)
            rows.append({"participant": u, "enrolBlocks": int(len(Ee)), "enrolScores": loo.tolist(),
                         "genuine": oc.decision_function(temb[u]).tolist() if u in temb else [],
                         "runs": {o: oc.decision_function(x).tolist() for o, x in temb.items() if o != u}})
        out[name] = rows
    with open(os.path.join(folder, f"scores_s{a.seed}.json"), "w") as f:
        json.dump({**stamp, "smokeTest": a.smoke, "seed": seed, "trainBlocks": int(len(Xtr)), "bestEpoch": best,
                   "epochsRun": len(hist["loss"]), "valTop1": val_top1, "groups": out}, f)
    print(f"DONE mouse seed {seed} in {(time.time() - t0) / 60:.1f} min", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--typing", action="store_true")
    ap.add_argument("--mouse", action="store_true")
    ap.add_argument("--seed", type=int, choices=[0, 1, 2], default=0)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--part", type=int, default=0)
    ap.add_argument("--of", type=int, default=1)
    ap.add_argument("--smoke", action="store_true")
    a = ap.parse_args()
    stamp = {} if a.smoke else verify_frozen()
    if a.typing:
        typing(a, stamp)
    if a.mouse:
        mouse(a, stamp)


if __name__ == "__main__":
    main()
