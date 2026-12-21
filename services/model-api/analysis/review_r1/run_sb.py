"""Review round 1, part C (artifacts/review_r1/PREREGISTRATION_R3.md): the three trainings of part A under the limits of
the paper's personal typing model (at most 30 epochs, patience 6). Accuracy only: several processes run at once, so no
time is an outcome.

    python services/model-api/analysis/review_r1/run_sb.py --part 0 --of 5 --threads 4 --stop-after 10
    python services/model-api/analysis/review_r1/run_sb.py --smoke --limit 2
One JSON per size, arm and owner under artifacts/review_r1/sb/parts/<size>/<arm>/; a finished owner is never trained again.
"""
import argparse
import hashlib
import json
import os
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
for _p in ("phase3", "phase7"):
    sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", _p)))
sys.path.insert(0, HERE)
import ks_common as KC  # noqa: E402
import run_ec as R  # noqa: E402
import run_ft as F  # noqa: E402     build(): the three models of part A, unchanged
import time_sc as TS  # noqa: E402

ROOT = KC.ROOT
OUT = os.path.join(ROOT, "artifacts", "review_r1", "sb")
EC_PARTS = os.path.join(ROOT, "artifacts", "phase7", "ec", "parts")          # experiment EC's personal models, stored
SHA_FILE = os.path.join(ROOT, "artifacts", "review_r1", "PREREGISTRATION_R3.sha256")
FROZEN = ["artifacts/review_r1/PREREGISTRATION_R3.md"] + \
         ["services/model-api/analysis/review_r1/" + f for f in ("run_sb.py", "analyze_sb.py", "run_ft.py")]
SIZES, ARMS = F.SIZES, F.ARMS
EPOCHS, PATIENCE = 30, 6


def verify_frozen():
    want = json.load(open(SHA_FILE))
    got = {p: hashlib.sha256(open(os.path.join(ROOT, p), "rb").read()).hexdigest() for p in FROZEN}
    bad = [p for p in FROZEN if want.get(p) != got[p]]
    if bad:
        raise SystemExit(f"frozen files differ: {bad}")
    return {"preregistrationR3Sha256": got[FROZEN[0]]}


def fit(arm, tid, data, shape, epochs):
    """run_ft.fit with the short limits."""
    import tensorflow as tf
    from tensorflow.keras.callbacks import EarlyStopping
    X_tr, y_tr, X_va, y_va = data
    tf.keras.utils.set_random_seed(1000 + int(tid))          # every arm of an owner starts from the same random state
    model = F.build(arm, shape)
    hist = model.fit(X_tr, y_tr, validation_data=(X_va, y_va), epochs=epochs, batch_size=16, verbose=0,
                     callbacks=[EarlyStopping(patience=PATIENCE, restore_best_weights=True, monitor="val_loss")])
    n = len(hist.history["loss"])
    trainable = int(sum(np.prod(w.shape) for w in model.trainable_weights))
    return model, {"epochsRun": n, "bestEpoch": int(np.argmin(hist.history["val_loss"])) + 1,
                   "trainableWeights": trainable, "stoppedAtCap": n >= epochs}


def ec_check(size, tid, info, g):
    """The FROZEN arm is the design of the paper's personal model as experiment EC trained it: its epochs and the owner's
    scores are compared with the stored ones, and the difference is recorded."""
    p = os.path.join(EC_PARTS, size, f"{tid}.json")
    if not os.path.exists(p):
        return {"ecFound": False}
    e = json.load(open(p, encoding="utf-8"))
    ge = np.asarray(e.get("genuine", []), float)
    same_n = len(ge) == len(g)
    return {"ecFound": True, "ecEpochs": int(e["epochsRun"]), "ecSameEpochs": bool(int(e["epochsRun"]) == info["epochsRun"]),
            "ecMaxDiff": float(np.abs(ge - g).max()) if same_n else None, "ecSameLength": bool(same_n)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--part", type=int, default=0)
    ap.add_argument("--of", type=int, default=1)
    ap.add_argument("--stop-after", type=int, default=0, help="leave after this many owners, to be started again (memory)")
    ap.add_argument("--smoke", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--epochs", type=int, default=EPOCHS)
    a = ap.parse_args()
    if (a.limit or a.epochs != EPOCHS) and not a.smoke:
        raise SystemExit("--limit and --epochs are for smoke tests only")
    hashes = {} if a.smoke else verify_frozen()
    import tensorflow as tf
    tf.config.threading.set_intra_op_parallelism_threads(a.threads)
    tf.config.experimental.enable_op_determinism()
    sys.path.insert(0, KC.MODEL_API)
    from population_sweep import ENROL_FRAC, PACKET_RUN_LEN, scale, split_with_gap

    K, kpid = KC.load_h5(KC.KEYRECS)
    ids = [int(t) for t in KC.keyrecs_pools(kpid)[0]]
    if len(ids) != 99:
        raise SystemExit(f"{len(ids)} owners, 99 expected")
    manifest = json.load(open(os.path.join(KC.STUDY, "aalto_pool_ks.json")))
    PW, PP = KC.load_h5(os.path.join(ROOT, manifest["poolH5"]))
    neg_pool = [int(x) for x in manifest["kept"]][:R.ARM_SIZE]
    sel = np.isin(PP, neg_pool)
    NEG, npid = PW[sel], PP[sel]
    scaler = KC.load_scaler()
    shape = K.shape[1:]
    blocks = {p: scale(K[kpid == p][:PACKET_RUN_LEN], scaler) for p in ids}
    folder = os.path.join(OUT, "smoke" if a.smoke else "parts")

    t0, done = time.time(), 0
    for size in SIZES:
        for k, tid in enumerate(ids[:a.limit] if a.limit else ids):
            if k % a.of != a.part:
                continue
            paths = {arm: os.path.join(folder, size, arm, f"{tid}.json") for arm in ARMS}
            if all(os.path.exists(p) for p in paths.values()) and not a.smoke:
                continue
            if a.stop_after and done >= a.stop_after:
                print("PAUSE", flush=True)
                return
            data = TS.prepare(tid, size, K, kpid, NEG, npid, neg_pool)
            own = K[kpid == tid]
            held = scale(own[split_with_gap(len(own), ENROL_FRAC)[1]], scaler)
            msg = []
            for i in range(3):                                          # the order rotates with the owner, as in part A
                arm = ARMS[(k + i) % 3]
                model, info = fit(arm, tid, data, shape, a.epochs)
                g = model.predict(held, batch_size=256, verbose=0)[:, 1]
                others = [p for p in ids if p != tid and len(blocks[p]) >= 8]
                s = model.predict(np.concatenate([blocks[p] for p in others]), batch_size=1024, verbose=0)[:, 1]
                cuts = np.cumsum([len(blocks[p]) for p in others])[:-1]
                runs = {str(p): [float(v) for v in r] for p, r in zip(others, np.split(s, cuts))}
                tf.keras.backend.clear_session()
                if not (np.isfinite(g).all() and np.isfinite(s).all()):
                    raise SystemExit(f"owner {tid} {arm}: non-finite scores")
                check = ec_check(size, tid, info, g) if arm == "FROZEN" else {}
                os.makedirs(os.path.dirname(paths[arm]), exist_ok=True)
                KC.write_json(paths[arm], {**hashes, "smokeTest": a.smoke, "arm": arm, "size": size, "participant": tid,
                                           "eligible": True, "order": i, "threads": a.threads, "epochsCap": a.epochs,
                                           "patience": PATIENCE, "nTrainWindows": int(len(data[0])),
                                           "nValWindows": int(len(data[2])), **info, **check,
                                           "genuine": [float(v) for v in g], "runs": runs})
                msg.append(f"{arm} {info['epochsRun']} ep" + (f" (stored {check.get('ecEpochs')}, diff {check.get('ecMaxDiff')})"
                                                              if check.get("ecFound") else ""))
            done += 1
            print(f"  {size:>3} owner {tid:>3} ({k + 1}/99): " + " | ".join(msg) + f" | {(time.time() - t0) / 60:.1f} min", flush=True)
    print("DONE", flush=True)


if __name__ == "__main__":
    main()
