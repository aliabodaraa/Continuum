"""Review round 1, part A (artifacts/review_r1/PREREGISTRATION_R1.md): the personal typing model trained from scratch,
fine-tuned with every layer trainable, and fine-tuned with the convolution frozen, with equal settings and data.

    python services/model-api/analysis/review_r1/run_ft.py --threads 4
    python services/model-api/analysis/review_r1/run_ft.py --smoke --limit 2 --epochs 2
One JSON per size, arm and owner under artifacts/review_r1/ft/parts/<size>/<arm>/; a finished one is never trained again.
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
import ks_common as KC  # noqa: E402
import run_ec as R  # noqa: E402
import run_sc as RS  # noqa: E402
import time_sc as TS  # noqa: E402

ROOT = KC.ROOT
OUT = os.path.join(ROOT, "artifacts", "review_r1", "ft")
SHA_FILE = os.path.join(ROOT, "artifacts", "review_r1", "PREREGISTRATION_R1.sha256")
FROZEN = ["artifacts/review_r1/PREREGISTRATION_R1.md"] + \
         ["services/model-api/analysis/review_r1/" + f for f in ("run_ft.py", "analyze_ft.py", "score_g2.py")]
SIZES, ARMS = ("130", "all"), ("SCRATCH", "FULL", "FROZEN")
EPOCHS, PATIENCE = 100, 10


def verify_frozen():
    want = json.load(open(SHA_FILE))
    got = {p: hashlib.sha256(open(os.path.join(ROOT, p), "rb").read()).hexdigest() for p in FROZEN}
    bad = [p for p in FROZEN if want.get(p) != got[p]]
    if bad:
        raise SystemExit(f"frozen files differ: {bad}")
    return {"preregistrationR1Sha256": got[FROZEN[0]]}


def build(arm, shape):
    from population_sweep import build_model
    from tensorflow.keras.optimizers import Adam
    if arm == "SCRATCH":
        return RS.build_scratch(shape)
    m = build_model(shape)                                   # the base, convolution frozen, Adam 3e-4
    if arm == "FULL":
        m.layers[0].trainable = True
        m.compile(optimizer=Adam(learning_rate=3e-4), loss="sparse_categorical_crossentropy", metrics=["accuracy"])
    return m


def fit(arm, tid, data, shape, epochs):
    import tensorflow as tf
    from tensorflow.keras.callbacks import EarlyStopping
    X_tr, y_tr, X_va, y_va = data
    tf.keras.utils.set_random_seed(1000 + int(tid))          # every arm of an owner starts from the same random state
    t0 = time.perf_counter()
    model = build(arm, shape)
    t1 = time.perf_counter()
    hist = model.fit(X_tr, y_tr, validation_data=(X_va, y_va), epochs=epochs, batch_size=16, verbose=0,
                     callbacks=[EarlyStopping(patience=PATIENCE, restore_best_weights=True, monitor="val_loss")])
    t2 = time.perf_counter()
    n = len(hist.history["loss"])
    trainable = int(sum(np.prod(w.shape) for w in model.trainable_weights))
    return model, {"epochsRun": n, "bestEpoch": int(np.argmin(hist.history["val_loss"])) + 1, "buildSeconds": t1 - t0,
                   "fitSeconds": t2 - t1, "trainSeconds": t2 - t0, "secondsPerEpoch": (t2 - t1) / n,
                   "trainableWeights": trainable, "stoppedAtCap": n >= epochs}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--threads", type=int, default=4)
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

    warm = TS.prepare(ids[0], "130", K, kpid, NEG, npid, neg_pool)      # one unrecorded training
    fit("FROZEN", ids[0], warm, shape, 3)
    tf.keras.backend.clear_session()

    t0 = time.time()
    for size in SIZES:
        for k, tid in enumerate(ids[:a.limit] if a.limit else ids):
            paths = {arm: os.path.join(folder, size, arm, f"{tid}.json") for arm in ARMS}
            if all(os.path.exists(p) for p in paths.values()) and not a.smoke:
                continue
            data = TS.prepare(tid, size, K, kpid, NEG, npid, neg_pool)
            own = K[kpid == tid]
            held = scale(own[split_with_gap(len(own), ENROL_FRAC)[1]], scaler)
            msg = []
            for i in range(3):                                          # the order rotates with the owner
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
                os.makedirs(os.path.dirname(paths[arm]), exist_ok=True)
                KC.write_json(paths[arm], {**hashes, "smokeTest": a.smoke, "arm": arm, "size": size, "participant": tid,
                                           "eligible": True, "order": i, "threads": a.threads,
                                           "nTrainWindows": int(len(data[0])), "nValWindows": int(len(data[2])), **info,
                                           "genuine": [float(v) for v in g], "runs": runs})
                msg.append(f"{arm} {info['epochsRun']} ep {info['trainSeconds']:.1f} s")
            print(f"  {size:>3} owner {tid:>3} ({k + 1}/99): " + " | ".join(msg) + f" | {(time.time() - t0) / 60:.1f} min", flush=True)
    print("DONE", flush=True)


if __name__ == "__main__":
    main()
