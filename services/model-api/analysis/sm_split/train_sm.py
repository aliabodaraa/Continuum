"""Experiment SM, step 3: the FCN trained on SapiMouse's training users 1-72, exactly as train_fs.py trains the base-80
network (artifacts/sm_split/PREREGISTRATION_SM.md).

    python analysis/sm_split/train_sm.py --check-orig                # step 1: this script's data path vs train_fs.py
    python analysis/sm_split/train_sm.py --smoke --epochs 1          # SMOKE TEST ONLY: artifacts/sm_split/smoke/smoke_net
    python analysis/sm_split/train_sm.py --threads 8 --inter 2       # step 3: the frozen run, once

The lines are train_fs.py's: each user's 3-minute session split 80/20 by steps into training and validation windows
(A5, 50 steps, stride 10), FeatureScaler fitted on the training windows, the FCN (arm B6) built and trained by
train_fs.train_sapimouse, imported and not copied (Adam 1e-4, batch 16, 100 epochs, ReduceLROnPlateau(val_loss, 0.5,
50, min 1e-6), the weights with the lowest validation loss, seed 101), and identification top-1 on the same users'
1-minute sessions. Only the user list differs: SapiMouse's users 1-72 instead of every user outside exclude_j40.json.
No user of 73-120 enters training, validation or the scaler fit (asserted).
"""
import argparse
import json
import os
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sm_common as S  # noqa: E402
import train_fs as T  # noqa: E402


def check_orig():
    """Step 1 for this script: on the base-80 users its data must equal train_fs.load_data array for array, and the
    scaler fitted on the training windows must equal the reference base-80 scaler (train_fs's own check), with
    experiment FS's window counts."""
    t0 = time.time()
    code = S.code_hashes()
    users = S.base80_users_for_training()
    mine = S.load_data(users)
    theirs = T.load_data()
    arrays_equal = (mine[0] == list(theirs[0]) and mine[7] == theirs[7] and
                    all(np.array_equal(a, b) for a, b in zip(mine[1:7], theirs[1:7])))
    sc = T.FeatureScaler.fit(mine[1])
    ref = json.load(open(S.ORIG_SCALER))
    scaler_equal = all(np.allclose(np.asarray(getattr(sc, k), float), np.asarray(ref[k], float), rtol=0, atol=1e-9)
                       for k in ("mean", "std"))
    fs = json.load(open(os.path.join(S.ORIG_NET, "results.json")))
    counts_equal = (len(mine[1]) == fs["trainWindows"] and len(mine[3]) == fs["valWindows"] and
                    len(mine[7]) == fs["classes"] == 80)
    passed = bool(arrays_equal and scaler_equal and counts_equal)
    res = {"step": "1 (sanity): train_sm.load_data on the base-80 users vs train_fs.load_data", "passed": passed,
           "codeSha256": code, "users": len(mine[0]), "trainWindows": int(len(mine[1])), "valWindows": int(len(mine[3])),
           "testWindows": int(len(mine[5])), "fsTrainWindows": fs["trainWindows"], "fsValWindows": fs["valWindows"],
           "arraysEqualTrainFs": bool(arrays_equal), "scalerEqualsReferenceBase80": bool(scaler_equal),
           "countsEqualFsResults": bool(counts_equal), "seconds": round(time.time() - t0, 1)}
    os.makedirs(S.SANITY, exist_ok=True)
    S.write_json(S.SANITY_TRAIN, res, indent=1)
    print(f"[SM check-orig] base-80 users {len(mine[0])}: train {mine[1].shape} val {mine[3].shape} test {mine[5].shape} | "
          f"arrays = train_fs {arrays_equal} | scaler = reference {scaler_equal} | counts = FS {counts_equal} | "
          f"{'PASS' if passed else 'FAIL'}", flush=True)
    if not passed:
        raise SystemExit("the training-data path does not reproduce train_fs.py")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--threads", type=int, default=8, help="TensorFlow intra-op threads")
    ap.add_argument("--inter", type=int, default=2, help="TensorFlow inter-op threads")
    ap.add_argument("--smoke", action="store_true", help="SMOKE TEST ONLY")
    ap.add_argument("--epochs", type=int, default=T.SM_EPOCHS)
    ap.add_argument("--check-orig", action="store_true", help="step 1: the data path against train_fs.py, no training")
    a = ap.parse_args()
    if a.check_orig:
        return check_orig()
    if a.epochs != T.SM_EPOCHS and not a.smoke:
        raise SystemExit("--epochs is for smoke tests only")
    code = S.code_hashes()
    hashes = {} if a.smoke else S.verify_frozen()
    if not a.smoke:
        S.check_sanity(code)
    import tensorflow as tf
    tf.config.threading.set_intra_op_parallelism_threads(a.threads)
    tf.config.threading.set_inter_op_parallelism_threads(a.inter)
    net = S.SMOKE_NET if a.smoke else S.SM_NET
    if os.path.exists(os.path.join(net, "results.json")) and not a.smoke:
        raise SystemExit(f"{net} exists already; SM trains once")
    os.makedirs(net, exist_ok=True)

    users = list(S.TRAIN_USERS)
    S.assert_no_eval(users, "network training users")
    used, Xtr, ytr, Xva, yva, Xte, yte, remap = S.load_data(users)
    if used != users or len(remap) != len(users):
        raise SystemExit(f"expected all {len(users)} users 1-72 with both sessions, got {len(used)}")
    S.assert_no_eval(used, "training windows, validation windows and the scaler fit")
    scaler = T.FeatureScaler.fit(Xtr)                      # the training windows of users 1-72 only
    scaler.save(os.path.join(net, "scaler.json"))
    print(f"SM training users {len(used)} (user1-user72) | train {Xtr.shape} val {Xva.shape} test {Xte.shape} | "
          f"scaler fitted on the training windows | threads intra {a.threads} inter {a.inter}", flush=True)

    t0 = time.time()
    model, hist, best_epoch, best_val = T.train_sapimouse(scaler.transform(Xtr), ytr, scaler.transform(Xva), yva,
                                                          len(remap), a.epochs)
    minutes = (time.time() - t0) / 60
    ok = yte >= 0
    top1 = float((model.predict(scaler.transform(Xte[ok]), batch_size=1024, verbose=0).argmax(1) == yte[ok]).mean())
    model.save(os.path.join(net, "final_model"))
    S.write_json(os.path.join(net, "arch.json"),
                 {"arch": "fcn", "study_arm": T.ARCH, "representation": T.REP,
                  "representation_desc": T.REPRESENTATIONS[T.REP][0], "window": T.WS, "stride": T.STRIDE,
                  "freeze": T.FREEZE, "embedding_layer": "embedding"}, indent=1)
    S.write_json(os.path.join(net, "results.json"),
                 {**hashes, "codeSha256": code, "smokeTest": a.smoke, "identificationTop1": top1,
                  "identificationChance": 1.0 / len(remap), "classes": len(remap), "seed": T.SEED,
                  "epochsRun": len(hist.get("loss", [])), "bestEpoch": best_epoch, "bestValLoss": best_val,
                  "trainWindows": int(len(Xtr)), "valWindows": int(len(Xva)), "testWindows": int(ok.sum()),
                  "minutes": minutes, "threads": {"intraOp": a.threads, "interOp": a.inter},
                  "recipe": {"optimizer": "Adam", "learningRate": T.SM_LR, "batch": T.SM_BATCH, "epochs": a.epochs,
                             "plateau": T.SM_PLATEAU, "weights": "lowest validation loss"},
                  "trainUsers": used, "scalerFitOn": "training windows (first 80% of steps) of trainUsers",
                  "scalerSha256": S.sha(os.path.join(net, "scaler.json")),
                  "finalModelSha256": S.dir_sha(os.path.join(net, "final_model")),
                  "history": hist}, indent=1)
    print(f"trained {len(hist.get('loss', []))} epochs (best {best_epoch}) in {minutes:.1f} min | identification top-1 "
          f"{top1:.4f} on users 1-72's 1-minute sessions (chance {1 / len(remap):.4f})", flush=True)


if __name__ == "__main__":
    main()
