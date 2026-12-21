"""Experiment SM: the thesis mouse system, settings unchanged, on SapiMouse's own user split (owner, 2026-12-06).

Pre-registration: artifacts/sm_split/PREREGISTRATION_SM.md. Its sha256, the sha256 of this file, train_sm.py and
score_sm.py, and the sha256 of every existing file these scripts import or read (DEPENDENCIES) are stored in
artifacts/sm_split/PREREGISTRATION_SM.sha256. The frozen runs refuse to start if any of them differs.

SapiMouse (Antal et al. 2021, section V.A): users 1-72 train the network, users 73-120 are the evaluation people.
Everything else is experiment FS's system, the one the thesis reports (phase7/train_fs.py, score_fs.py,
fs_paper_numbers.py): A5 windows of 50 steps, stride 10, the deployed step filter; the FCN (arm B6), seed 101,
SapiMouse's recipe; each training user's 3-minute session split 80/20 by steps; the scaler fitted on the training
windows; the F2 path of l_common.score_targets (frozen GAP embedding, a cohort of the training users with 40 windows
each, a logistic head per target on 440 enrolment windows, threshold = 20th percentile of the leave-one-sample-out
scores); decisions of 33 low windows of 60.

Two configurations run the same lines:
  orig  the thesis configuration (step 1, the sanity check): the stored network artifacts/phase7/fs/fcn_sapimouse_j80,
        the base-80 scaler and cohort (SPLIT_J baseTraining), the 19 development targets and the 20 development users
        as impostors. It must reproduce the thesis numbers (artifacts/phase7/fs_paper_numbers.json, FS rows).
  sm    SapiMouse's split: the network train_sm.py trains on users 1-72, its own scaler, the cohort of users 1-72, the
        eligible users of 73-120 as targets and every user of 73-120 as an impostor.
"""
import glob
import hashlib
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
MA = os.path.normpath(os.path.join(HERE, "..", ".."))                 # services/model-api
ROOT = os.path.normpath(os.path.join(MA, "..", ".."))                 # the repository (/app in the containers)
for _p in (os.path.join(MA, "analysis", "phase7"), os.path.join(MA, "analysis", "phase6"),
           os.path.join(MA, "analysis", "phase1"), os.path.join(MA, "analysis", "phase2"), MA):
    if _p not in sys.path:
        sys.path.insert(0, _p)

DATA = os.path.join(ROOT, "data", "sapimouse")
OUT = os.path.join(ROOT, "artifacts", "sm_split")
SMOKE = os.path.join(OUT, "smoke")
SANITY = os.path.join(OUT, "sanity")
SM_NET = os.path.join(OUT, "fcn_sapimouse_sm72")
SMOKE_NET = os.path.join(SMOKE, "smoke_net")
SPLIT_J = os.path.join(ROOT, "artifacts", "repr_arch_study", "SPLIT_J.json")
SPLIT_K3 = os.path.join(ROOT, "artifacts", "repr_arch_study", "SPLIT_K3.json")
SPLIT_L = os.path.join(ROOT, "artifacts", "repr_arch_study", "SPLIT_L.json")
HOLDOUT_J40 = os.path.join(ROOT, "artifacts", "protocol_j", "exclude_j40.json")
ORIG_NET = os.path.join(ROOT, "artifacts", "phase7", "fs", "fcn_sapimouse_j80")
ORIG_SCALER = os.path.join(ROOT, "artifacts", "mouse-fcn-a5-j80", "scaler.json")      # = l_common.SCALER
FS_SCORES = os.path.join(ROOT, "artifacts", "phase7", "fs", "scores_FS.json")
THESIS_NUMBERS = os.path.join(ROOT, "artifacts", "phase7", "fs_paper_numbers.json")
SANITY_SCORE = os.path.join(SANITY, "sanity_result.json")
SANITY_TRAIN = os.path.join(SANITY, "train_data_check.json")

TRAIN_USERS = [f"user{i}" for i in range(1, 73)]                     # SapiMouse section V.A: the network
EVAL_USERS = [f"user{i}" for i in range(73, 121)]                    # SapiMouse section V.A: the evaluation people
REP = "A5"

FROZEN = ["artifacts/sm_split/PREREGISTRATION_SM.md",
          "services/model-api/analysis/sm_split/sm_common.py",
          "services/model-api/analysis/sm_split/train_sm.py",
          "services/model-api/analysis/sm_split/score_sm.py"]
DEPENDENCIES = ["services/model-api/analysis/phase7/train_fs.py",
                "services/model-api/analysis/phase7/score_fs.py",
                "services/model-api/analysis/phase7/fs_paper_numbers.py",
                "services/model-api/analysis/phase2/l_common.py",
                "services/model-api/analysis/phase2/analyze_l.py",
                "services/model-api/analysis/phase1/eval_decision_level.py",
                "services/model-api/analysis/phase1/p1lib.py",
                "services/model-api/analysis/phase6/mouse_decision_length.py",
                "services/model-api/analysis/phase6/mouse_live_decision_length.py",
                "services/model-api/repr_arch_study.py",
                "services/model-api/preprocess_mouse.py",
                "services/model-api/preprocessing.py",
                "services/model-api/keystroke_user_sweep.py",
                "artifacts/repr_arch_study/SPLIT_J.json",
                "artifacts/repr_arch_study/SPLIT_K3.json",
                "artifacts/repr_arch_study/SPLIT_L.json",
                "artifacts/protocol_j/exclude_j40.json",
                "artifacts/mouse-fcn-a5-j80/scaler.json",
                "artifacts/phase7/fs/scores_FS.json",
                "artifacts/phase7/fs_paper_numbers.json"]
SHA_FILE = os.path.join(OUT, "PREREGISTRATION_SM.sha256")


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def dir_sha(d):
    """One hash over every file of a saved model folder (relative path + content), in sorted order."""
    h = hashlib.sha256()
    for p in sorted(glob.glob(os.path.join(d, "**", "*"), recursive=True)):
        if os.path.isfile(p):
            h.update(os.path.relpath(p, d).replace(os.sep, "/").encode())
            h.update(sha(p).encode())
    return h.hexdigest()


def code_hashes():
    """The scripts and everything they import or read, as they are now (the pre-registration file excluded)."""
    return {p: sha(os.path.join(ROOT, p)) for p in FROZEN[1:] + DEPENDENCIES}


def verify_frozen():
    """train_fs.verify_frozen for this experiment: every frozen file and dependency equals PREREGISTRATION_SM.sha256."""
    if not os.path.exists(SHA_FILE):
        raise SystemExit(f"{SHA_FILE} missing: the pre-registration is not frozen yet")
    want = json.load(open(SHA_FILE))
    got = {p: sha(os.path.join(ROOT, p)) for p in FROZEN + DEPENDENCIES}
    bad = [p for p in FROZEN + DEPENDENCIES if want.get(p) != got[p]]
    if bad or sorted(want) != sorted(got):
        raise SystemExit(f"frozen files differ from {SHA_FILE}: {bad or sorted(set(want) ^ set(got))}")
    return {"preregistrationSmSha256": got[FROZEN[0]]}


def check_sanity(hashes_now):
    """The frozen runs need step 1 passed with exactly this code: both sanity records exist, say PASS, and carry the
    same code hashes as the frozen files."""
    for path in (SANITY_TRAIN, SANITY_SCORE):
        if not os.path.exists(path):
            raise SystemExit(f"{path} missing: run step 1 (the sanity check) first")
        r = json.load(open(path))
        if not r.get("passed"):
            raise SystemExit(f"{path}: the sanity check did not pass")
        diff = sorted(k for k in set(hashes_now) | set(r.get("codeSha256", {}))
                      if hashes_now.get(k) != r.get("codeSha256", {}).get(k))
        if diff:
            raise SystemExit(f"{path} was produced by other code: {diff}")


def numeric(users):
    return sorted(users, key=lambda u: int(u[4:]))


# ------------------------------------------------------------------ the split and the groups ---
def groups():
    """The evaluation people and the three reported groups, from SPLIT_J's per-user window counts and its eligibility
    rule (enrolment session >= 440 windows and test session >= 150). Asserts the counts fixed in the pre-registration."""
    j, k3 = json.load(open(SPLIT_J)), json.load(open(SPLIT_K3))
    c, el = j["counts"], j["eligibility"]
    e_min, t_min = el["enrol3minWindowsAtLeast"], el["test1minWindowsAtLeast"]
    ok = lambda u: c[u]["enrol3min"] >= e_min and c[u]["test1min"] >= t_min  # noqa: E731
    dev, lock, base, lock2 = set(j["development"]), set(j["lockbox"]), set(j["baseTraining"]), set(k3["lockbox2"])
    eligible = [u for u in EVAL_USERS if ok(u)]
    info = {"eligibilityRule": {"enrol3minWindowsAtLeast": e_min, "test1minWindowsAtLeast": t_min},
            "eligible": eligible,
            "eligibleDevelopment": [u for u in eligible if u in dev],
            "eligibleLockbox1": [u for u in eligible if u in lock],
            "eligibleBaseTraining": [u for u in eligible if u in base],
            "eligibleBaseTrainingLockbox2": [u for u in eligible if u in base and u in lock2],
            "eligibleNeverTarget": [u for u in eligible if u in base and u not in lock2],
            "ineligible": [u for u in EVAL_USERS if not ok(u)],
            "ineligibleButEnrolOk": [u for u in EVAL_USERS if c[u]["enrol3min"] >= e_min and not ok(u)]}
    g = {"PRIMARY": [u for u in eligible if u not in dev],
         "SECONDARY": list(eligible),
         "DESCRIPTIVE": list(info["eligibleNeverTarget"])}
    want = {"eligible": 38, "eligibleDevelopment": 11, "eligibleLockbox1": 7, "eligibleBaseTraining": 20,
            "eligibleBaseTrainingLockbox2": 8, "eligibleNeverTarget": 12}
    got = {k: len(info[k]) for k in want}
    if got != want or len(g["PRIMARY"]) != 27:
        raise SystemExit(f"group counts differ from the pre-registration: {got}, primary {len(g['PRIMARY'])}")
    parts = info["eligibleDevelopment"] + info["eligibleLockbox1"] + info["eligibleBaseTraining"]
    if sorted(parts) != sorted(eligible) or len(set(parts)) != len(parts):
        raise SystemExit("development / lockbox / base training do not partition the eligible people")
    return g, info


def assert_no_eval(users, what):
    """No user of 73-120 may be in network training, validation, the scaler fit or the cohort."""
    bad = sorted(set(users) & set(EVAL_USERS), key=lambda u: int(u[4:]))
    if bad:
        raise AssertionError(f"{what}: evaluation users {bad[:5]} must not be here")
    return True


# ------------------------------------------------------------------ windows ---
def sessions(u):
    """The first 3min and 1min CSV in sorted order (train_fs.load_data, l_common.Windows)."""
    cs = sorted(glob.glob(os.path.join(DATA, u, "*.csv")))
    lo = [x for x in cs if "3min" in os.path.basename(x)]
    sh = [x for x in cs if "1min" in os.path.basename(x)]
    return (lo[0] if lo else None), (sh[0] if sh else None)


class Windows:
    """l_common.Windows line for line (A5 windows of 50 steps, stride 10, the deployed step filter), without protocol
    L's guard_users: that guard refuses SPLIT_J lockbox-1 users, and seven of them are evaluation people here by the
    owner's decision. Every session read is logged in self.read."""

    def __init__(self, purpose):
        self.purpose, self._c, self.read = purpose, {}, set()

    def get(self, u, which):
        key = (u, which)
        if key not in self._c:
            from repr_arch_study import raw_steps, windows, _read_events
            lo, sh = sessions(u)
            path = lo if which == "long" else sh
            self._c[key] = (windows(raw_steps(_read_events(path)), 1.0, "A5") if path
                            else np.zeros((0, 50, 2), np.float32))
            self.read.add(key)
        return self._c[key]


def load_scaler(path):
    """l_common.load_scaler with the scaler file as an argument."""
    d = json.load(open(path))
    mu, sd = np.asarray(d["mean"], np.float64), np.asarray(d["std"], np.float64)
    sd[sd == 0] = 1.0
    return lambda X: ((np.asarray(X, np.float64) - mu) / sd).astype(np.float32)


def embedder(net_dir, scaler_path):
    """score_fs.py's embedding: the saved network's GAP output ('embedding' layer) on scaled windows."""
    import tensorflow as tf
    import l_common as LC
    m = tf.keras.models.load_model(os.path.join(net_dir, "final_model"), compile=False)
    return LC.embedder_from(tf.keras.Model(m.input, m.get_layer("embedding").output), load_scaler(scaler_path))


# ------------------------------------------------------------------ training data ---
def load_data(base_users):
    """train_fs.load_data line for line, with the training users as an argument (train_fs takes every user that is not
    in exclude_j40.json): each user's 3-minute session, the first 80% of steps -> training windows, the rest ->
    validation windows; the 1-minute session -> identification test windows."""
    from repr_arch_study import raw_steps, windows, _read_events
    Xtr, ytr, Xva, yva, Xte, yte = [], [], [], [], [], []
    used = []
    for ci, u in enumerate(base_users):
        lo, sh = sessions(u)
        if not lo or not sh:
            continue
        used.append(u)
        R = raw_steps(_read_events(lo))
        cut = int(len(R) * 0.8)
        a, b = windows(R, 1.0, REP, 0, cut), windows(R, 1.0, REP, cut, None)
        Xtr.append(a); ytr += [ci] * len(a); Xva.append(b); yva += [ci] * len(b)
        c = windows(raw_steps(_read_events(sh)), 1.0, REP)
        Xte.append(c); yte += [ci] * len(c)
    Xtr, Xva, Xte = np.concatenate(Xtr), np.concatenate(Xva), np.concatenate(Xte)
    remap = {c: i for i, c in enumerate(sorted(set(ytr)))}
    ytr = np.asarray([remap[c] for c in ytr]); yva = np.asarray([remap[c] for c in yva])
    yte = np.asarray([remap.get(c, -1) for c in yte])
    return used, Xtr, ytr, Xva, yva, Xte, yte, remap


def base80_users_for_training():
    """train_fs.load_data's user list: every data folder not in exclude_j40.json, in numeric order."""
    holdout = json.load(open(HOLDOUT_J40))["holdout_users"]
    uids = sorted((os.path.basename(d) for d in glob.glob(os.path.join(DATA, "user*"))), key=lambda u: int(u[4:]))
    return [u for u in uids if u not in holdout]


def write_json(path, obj, **kw):
    """Write-then-rename, so a crash never leaves a truncated file under its final name."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, **kw)
    os.replace(tmp, path)


def write_text(path, text):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)
