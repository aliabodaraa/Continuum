"""One network in memory per architecture for the keystroke per-user models (MODEL_SHARED_NETS, 2026-12-06).

Why. Every keystroke profile was a whole Keras network loaded with load_model: about 86 MiB of memory each (measured
6 Dec 2026), for a SavedModel of 1.2 MB whose weights are 4,482 numbers (18 KB). A scoring copy (3 Gi) held 25-30 users.

What. The per-user networks of one architecture differ only in their weights: train_user_payload fine-tunes the
keystroke base (or builds build_1d_cnn_2rnn) and saves it, nothing else. So, per architecture (its "signature", read
from keras_metadata.pb without loading the network), a few instances are loaded with load_model exactly as before, and a
user keeps only his weights, read from the SavedModel's own checkpoint. A check takes a free instance, puts the user's
weights into it (set_weights) and makes the same predict call as before, so the scores are bit for bit those of the
user's own network (checked on all 85 live keystroke profiles on 6 Dec 2026: every answer, score and weight identical,
also with users interleaved on one instance and with 16 threads at once). api.get_user_model keeps the result
(SharedNet) in its model cache, where every eviction (retrain, rollback, discard, superseded) drops it as before.
Measured then: about 16 KB per user instead of about 94 MiB, about 2 ms more per check (set_weights), and a user's
first check about 0.15 s instead of about 2.1 s; each instance costs what one whole network cost.

Weights. The checkpoint (variables/variables) holds the network's weights under the node "variables" of its object graph,
in the network's own weight order (Keras writes model.variables there); weight i is read from variables/<i>. Every
instance is checked when it is made: the weights read that way from the folder it was loaded from must equal, byte for
byte, the ones load_model gave it, or its architecture is served whole from then on. Every user's weights must have the
instance's count, shapes and dtypes, and each must belong to the same layer as in the instance's folder.

Safety. A model that does not fit (no signature, not a Sequential network, an unreadable checkpoint, other weights) is
loaded whole as before, with one log line. Training, saving, the model store and the decisions do not change.
MODEL_SHARED_NETS=off loads every network whole again; MODEL_SHARED_POOL (default 4) caps the instances per architecture.
They are made as needed: the first when the architecture is first needed, another only while every instance is busy
(and only while a model of that architecture is still on disk to load it from).

Imports nothing heavy at module level; TensorFlow is imported when a network is first read.
"""
import hashlib
import json
import os
import threading
import time

ENABLED = os.getenv("MODEL_SHARED_NETS", "on").strip().lower() not in ("off", "0", "false", "no")
POOL_SIZE = max(1, int(os.getenv("MODEL_SHARED_POOL", "4")))

# Root fields of keras_metadata.pb that do not shape the computation: names, bookkeeping ids, the training settings
# (the optimizer is not used to predict), a second copy of the config, and the input specs that carry the input's name
# (its shape and dtype are in input_spec and build_input_shape, which stay).
_NOT_STRUCTURE = ("name", "shared_object_id", "model_config", "training_config", "save_spec", "full_save_spec")

_pools = {}                 # signature -> _Pool, or None once the architecture is served whole
_pools_guard = threading.Lock()
_signature_locks = {}


class Unfit(Exception):
    """This model is loaded whole (the reason is logged)."""


def _without_ids(value):
    if isinstance(value, dict):
        return {k: _without_ids(v) for k, v in value.items() if k != "shared_object_id"}
    if isinstance(value, list):
        return [_without_ids(v) for v in value]
    return value


def signature(path):
    """The architecture of the SavedModel at `path`, from its keras_metadata.pb: the root's class and config with every
    layer's name removed (a network built in another process may be named conv1d_3 instead of conv1d), every field that
    shapes the computation kept, the training settings left out. Raises Unfit for anything but a Sequential network."""
    from keras.protobuf import saved_metadata_pb2      # the module Keras 2.15 reads it with

    meta = saved_metadata_pb2.SavedMetadata()
    with open(os.path.join(path, "keras_metadata.pb"), "rb") as f:
        meta.ParseFromString(f.read())
    roots = [n for n in meta.nodes if n.node_path == "root"]
    if len(roots) != 1:
        raise Unfit("keras_metadata.pb has no single root")
    root = json.loads(roots[0].metadata)
    config = root.get("config")
    if root.get("class_name") != "Sequential" or not isinstance(config, dict) or not isinstance(config.get("layers"), list):
        raise Unfit(f"not a Sequential network ({root.get('class_name')})")
    layers = []
    for layer in _without_ids(config["layers"]):
        if not isinstance(layer, dict) or not isinstance(layer.get("config"), dict):
            raise Unfit("a layer without a config")
        layers.append({**layer, "config": {k: v for k, v in layer["config"].items() if k != "name"}})
    body = {k: _without_ids(v) for k, v in root.items() if k not in _NOT_STRUCTURE + ("config",)}
    body["config"] = {**{k: _without_ids(v) for k, v in config.items() if k not in ("name", "layers")}, "layers": layers}
    return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()


def read_weights(path):
    """The network's weights from its checkpoint, in the network's weight order, and their layout: for weight i, the
    layer with weights (k) and the position in that layer's own variables (j) it belongs to."""
    import numpy as np
    import tensorflow as tf
    from tensorflow.core.protobuf import trackable_object_graph_pb2

    reader = tf.train.load_checkpoint(os.path.join(path, "variables", "variables"))
    graph = trackable_object_graph_pb2.TrackableObjectGraph()
    graph.ParseFromString(reader.get_tensor("_CHECKPOINTABLE_OBJECT_GRAPH"))

    def children(node):
        return {c.local_name: c.node_id for c in graph.nodes[node].children}

    top = children(0)
    if "variables" not in top:
        raise Unfit("the checkpoint has no variables list")
    listed = children(top["variables"])
    if not listed or set(listed) != {str(i) for i in range(len(listed))}:
        raise Unfit("the checkpoint's variables list is not numbered 0..n-1")
    owner = {}                                          # variable node -> (k of layer_with_weights-k, j in its variables)
    for name, node in top.items():
        own = children(node).get("variables") if name.startswith("layer_with_weights-") else None
        if own is not None:
            for j, var in children(own).items():
                owner.setdefault(var, (int(name.rsplit("-", 1)[1]), int(j)))
    weights, layout = [], []
    for i in range(len(listed)):
        node = listed[str(i)]
        keys = [a.checkpoint_key for a in graph.nodes[node].attributes if a.name == "VARIABLE_VALUE"]
        if len(keys) != 1 or node not in owner:
            raise Unfit(f"weight {i} has no single value or no layer in the checkpoint")
        weights.append(np.array(reader.get_tensor(keys[0])))
        layout.append(owner[node])
    return weights, tuple(layout)


def _specs(weights):
    return tuple((tuple(w.shape), str(w.dtype)) for w in weights)


def _same(a, b):
    return len(a) == len(b) and all(x.shape == y.shape and x.dtype == y.dtype and x.tobytes() == y.tobytes()
                                    for x, y in zip(a, b))


class _Mismatch(Exception):
    """The checkpoint did not give the weights load_model gave: this architecture is served whole."""


def _instance(load, path):
    """A network loaded whole from `path` (exactly as before: load_model(path)), with the weights read back from its
    checkpoint. Raises _Mismatch when they cannot be read that way or differ in any byte."""
    net = load(path)                                    # a model that cannot be loaded raises here, as it would before
    try:
        weights, layout = read_weights(path)
    except Unfit as exc:
        raise _Mismatch(f"{path}: {exc}")
    if not _same(net.get_weights(), weights):
        raise _Mismatch(f"the checkpoint of {path} does not give the weights load_model gives")
    return net, _specs(weights), layout


class _Pool:
    """The instances of one architecture. acquire() returns a free one; while all are busy and fewer than POOL_SIZE
    exist, one more is loaded in the background, and the caller waits for the first to come free."""

    def __init__(self, sig, load, net, specs, layout, source):
        self.signature, self.specs, self.layout = sig, specs, layout
        self.load = load
        self._free = [net]
        self.made = 1
        self.disabled = False                           # set if a later instance disagrees: its users are loaded whole
        self._growing = False
        self._stop_growing = False
        self._sources = [source]
        self._cond = threading.Condition()

    def note_source(self, path):
        with self._cond:
            if path in self._sources:
                self._sources.remove(path)
            self._sources = (self._sources + [path])[-4:]

    def acquire(self):
        with self._cond:
            while not self._free:
                if not self._growing and not self._stop_growing and self.made < POOL_SIZE:
                    self._growing = True
                    threading.Thread(target=self._grow, daemon=True).start()
                self._cond.wait()
            return self._free.pop()

    def release(self, net):
        with self._cond:
            self._free.append(net)
            self._cond.notify()

    def _grow(self):
        """One more instance, from the newest model of this architecture still on disk. None left on disk, or a load
        that fails, stops the growing (the pool keeps what it has: without the stop, acquire() would start one more
        _grow after another while every instance is busy); a checkpoint that disagrees with its own network, or other
        weights than the first instance's, disables the pool: its users are loaded whole."""
        net, stop, t0 = None, False, time.time()
        with self._cond:
            sources = list(reversed(self._sources))
        source = next((p for p in sources if os.path.isdir(p)), None)
        if source is None:
            stop = True
            print(f"[shared-nets] network {self.signature[:12]}: no more instances (no model of it left on disk)")
        else:
            try:
                net, specs, layout = _instance(self.load, source)
                if (specs, layout) != (self.specs, self.layout):
                    raise _Mismatch(f"{source} has other weights than the first instance")
                print(f"[shared-nets] network {self.signature[:12]}: instance {self.made + 1} of up to {POOL_SIZE} "
                      f"loaded ({time.time() - t0:.1f} s)")
            except _Mismatch as exc:
                net, stop, self.disabled = None, True, True
                _pools[self.signature] = None
                print(f"[shared-nets] network {self.signature[:12]}: served whole from now on ({exc})")
            except Exception as exc:
                net, stop = None, True
                print(f"[shared-nets] network {self.signature[:12]}: no more instances ({type(exc).__name__}: {exc})")
        with self._cond:
            self._growing = False
            self._stop_growing = self._stop_growing or stop
            if net is not None:
                self.made += 1
                self._free.append(net)
            self._cond.notify_all()


def _pool(sig, path, load):
    """The pool of this architecture, made with its first instance (loaded from `path`) if there is none yet; None when
    the architecture is served whole. A model that cannot be loaded raises (it is then loaded whole, and fails, as
    before), without deciding anything about its architecture."""
    if sig in _pools:
        return _pools[sig]
    with _pools_guard:
        lock = _signature_locks.setdefault(sig, threading.Lock())
    with lock:
        if sig not in _pools:
            t0 = time.time()
            try:
                net, specs, layout = _instance(load, path)
            except _Mismatch as exc:
                print(f"[shared-nets] network {sig[:12]}: served whole from now on ({exc})")
                _pools[sig] = None
                return None
            _pools[sig] = _Pool(sig, load, net, specs, layout, path)
            print(f"[shared-nets] network {sig[:12]} ({len(specs)} weight arrays): instance 1 of up to {POOL_SIZE} "
                  f"loaded from {path} ({time.time() - t0:.1f} s)")
        return _pools[sig]


class SharedNet:
    """A keystroke per-user network as the model cache keeps it: the user's weights and the instances of its
    architecture. predict() is the network's predict, on a free instance that holds these weights."""

    def __init__(self, path, pool, weights):
        self.path, self.pool, self.weights = path, pool, weights
        self.nbytes = sum(w.nbytes for w in weights)
        self._whole = None
        self._whole_lock = threading.Lock()

    def predict(self, x, *args, **kwargs):
        if self.pool.disabled:                          # its architecture is served whole now: so is this user
            with self._whole_lock:
                if self._whole is None:
                    self._whole = self.pool.load(self.path)
            return self._whole.predict(x, *args, **kwargs)
        net = self.pool.acquire()
        try:
            net.set_weights(self.weights)
            return net.predict(x, *args, **kwargs)
        finally:
            self.pool.release(net)


def user_model(path, load):
    """The SharedNet of the keystroke network at `path`, or None (one log line) when it is to be loaded whole."""
    try:
        sig = signature(path)
        pool = _pool(sig, path, load)
        if pool is None:
            raise Unfit(f"network {sig[:12]} is served whole")
        weights, layout = read_weights(path)
        if (_specs(weights), layout) != (pool.specs, pool.layout):
            raise Unfit(f"its weights do not match network {sig[:12]}")
        pool.note_source(path)
        return SharedNet(path, pool, weights)
    except Exception as exc:
        print(f"[shared-nets] {path}: loaded whole ({type(exc).__name__}: {exc})")
        return None


def stats():
    """{signature: instances made, or None when served whole} (tests, diagnostics)."""
    return {sig: (p.made if p is not None else None) for sig, p in list(_pools.items())}
