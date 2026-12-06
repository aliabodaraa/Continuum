"""shared_nets.py (MODEL_SHARED_NETS): keystroke per-user networks kept as weights and scored on shared instances.
Needs TensorFlow, so it runs inside the model image (skipped elsewhere):
    python -m unittest discover -s services/model-api/tests
Tiny networks of the deployed kind (model.build_1d_cnn_2rnn with 4 units) stand in for users. Each is made as
train_user_payload makes one: Conv1D frozen, compiled with Adam, fitted, saved with model.save (a SavedModel)."""
import os
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
try:
    import numpy as np
    import tensorflow as tf
except ImportError:                                    # the host without TensorFlow: test_model_store still runs
    tf = None

ROOT = tempfile.mkdtemp(prefix="shared-nets-") if tf is not None else None
STAMPS = iter(range(100000, 999999))


def save_user(uid, seed, units=4, functional=False):
    """A user's network, saved where the server keeps one: users/user-<uid>/final_model-<UTC>-<hex>."""
    import model as M
    from tensorflow.keras.optimizers import Adam

    tf.keras.utils.set_random_seed(seed)
    if functional:
        inp = tf.keras.Input((50, 6))
        net = tf.keras.Model(inp, tf.keras.layers.Dense(2, activation="softmax")(tf.keras.layers.GRU(units)(inp)))
    else:
        net = M.build_1d_cnn_2rnn((50, 6), num_classes=2, units=units)
        net.layers[0].trainable = False
    net.compile(optimizer=Adam(3e-4), loss="sparse_categorical_crossentropy", metrics=["accuracy"])
    rng = np.random.default_rng(seed)
    net.fit(rng.normal(size=(16, 50, 6)).astype(np.float32), rng.integers(0, 2, 16), epochs=1, batch_size=8, verbose=0)
    path = os.path.join(ROOT, "users", f"user-{uid}", f"final_model-20261206T{next(STAMPS)}Z-{seed % 0xffffff:06x}")
    net.save(path)
    return path


def windows(n, seed=0):
    return np.random.default_rng(seed).normal(size=(n, 50, 6)).astype(np.float32)


def same(a, b):
    return a.shape == b.shape and a.dtype == b.dtype and a.tobytes() == b.tobytes()


@unittest.skipIf(tf is None, "needs TensorFlow (run inside the model image)")
class SharedNets(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import api
        import shared_nets
        cls.api, cls.sn = api, shared_nets
        cls.a = save_user(1, 11)                       # A, B, D: one architecture (layer names differ in-process)
        cls.b = save_user(2, 22)
        cls.d = save_user(4, 44)
        cls.c = save_user(3, 33, units=6)               # C: another architecture
        cls.whole = {p: tf.keras.models.load_model(p) for p in (cls.a, cls.b, cls.c, cls.d)}

    @classmethod
    def tearDownClass(cls):
        import shutil
        shutil.rmtree(ROOT, ignore_errors=True)

    def setUp(self):
        self.saved = (self.api._track_use, self.sn.ENABLED, self.sn.POOL_SIZE, self.api.LAST_USED_FILE,
                      self.api.ARTIFACTS_DIR, self.sn.read_weights, self.sn.user_model)
        self.api._track_use = True                      # the scoring server's setting (warm_recent_user_models)
        self.api.LAST_USED_FILE = os.path.join(ROOT, "last_used.json")
        self.api.ARTIFACTS_DIR = ROOT
        self.sn.ENABLED = True
        self.sn._pools.clear()
        self.api._user_model_cache.clear()
        self.api._cache_used.clear()

    def tearDown(self):
        (self.api._track_use, self.sn.ENABLED, self.sn.POOL_SIZE, self.api.LAST_USED_FILE,
         self.api.ARTIFACTS_DIR, self.sn.read_weights, self.sn.user_model) = self.saved
        self.sn._pools.clear()
        self.api._user_model_cache.clear()

    def test_the_signature_follows_the_structure_not_the_layer_names(self):
        names = lambda p: [l.name for l in self.whole[p].layers]        # noqa: E731
        self.assertNotEqual(names(self.a), names(self.b), "built in one process, the layers got other names")
        self.assertEqual(self.sn.signature(self.a), self.sn.signature(self.b))
        self.assertEqual(self.sn.signature(self.a), self.sn.signature(self.d))
        self.assertNotEqual(self.sn.signature(self.a), self.sn.signature(self.c))
        functional = save_user(9, 99, functional=True)
        with self.assertRaises(self.sn.Unfit):
            self.sn.signature(functional)
        self.assertNotIsInstance(self.api.get_user_model(functional), self.sn.SharedNet, "loaded whole")

    def test_the_weights_read_from_the_checkpoint_are_load_models(self):
        for p in (self.a, self.b, self.c):
            weights, layout = self.sn.read_weights(p)
            want = self.whole[p].get_weights()
            self.assertEqual(len(weights), len(want))
            self.assertTrue(all(same(x, y) for x, y in zip(weights, want)), p)
            self.assertEqual(len(layout), len(weights))

    def test_scores_are_bit_identical_and_nothing_passes_between_users(self):
        self.sn.POOL_SIZE = 1                           # one instance: every user goes through the same one
        nets = {p: self.api.get_user_model(p) for p in (self.a, self.b, self.c, self.d)}
        self.assertTrue(all(isinstance(n, self.sn.SharedNet) for n in nets.values()))
        self.assertEqual(sorted(self.sn.stats().values()), [1, 1], "two architectures, one instance each")
        order = [self.a, self.b, self.a, self.c, self.d, self.b, self.a, self.c, self.a]
        for i, p in enumerate(order):
            for n in (1, 7, 33):
                W = windows(n, seed=i)
                self.assertTrue(same(nets[p].predict(W, verbose=0), self.whole[p].predict(W, verbose=0)), (i, p, n))

    def test_concurrent_checks_give_the_sequential_scores(self):
        self.sn.POOL_SIZE = 2
        users = [self.a, self.b, self.d, self.c]
        W = windows(20, seed=5)
        want = {p: self.whole[p].predict(W, verbose=0) for p in users}
        got, errors = [], []

        def worker(k):
            try:
                for i in range(12):
                    p = users[(k + i) % len(users)]
                    got.append((p, self.api.get_user_model(p).predict(W, verbose=0)))
            except Exception as exc:                    # pragma: no cover - reported below
                errors.append(exc)
        threads = [threading.Thread(target=worker, args=(k,)) for k in range(8)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(errors, [])
        self.assertEqual(len(got), 96)
        self.assertTrue(all(same(out, want[p]) for p, out in got))
        self.assertTrue(all(1 <= n <= 2 for n in self.sn.stats().values()), self.sn.stats())

    def test_the_server_answer_is_the_same_on_and_off(self):
        body = {"userId": "1", "modelPath": self.a, "windows": windows(9, seed=3).tolist(), "threshold": 0.5}
        key = self.api.confine_path(self.a)             # the cache key predict_user_payload uses
        on = self.api.predict_user_payload(body)
        self.assertIsInstance(self.api._user_model_cache[key], self.sn.SharedNet)
        self.api._user_model_cache.clear()
        self.sn.ENABLED = False
        off = self.api.predict_user_payload(body)
        self.assertNotIsInstance(self.api._user_model_cache[key], self.sn.SharedNet)
        self.assertEqual(on[1], 200)
        self.assertEqual(on, off)

    def test_switched_off_or_in_a_script_every_network_is_loaded_whole(self):
        def refuse(*_):
            raise AssertionError("shared_nets.user_model must not be called")
        self.sn.user_model = refuse
        self.sn.ENABLED = False
        self.assertIsInstance(self.api.get_user_model(self.a), tf.keras.Model)
        self.sn.ENABLED = True
        self.api._track_use = False                     # a script that imports api
        self.assertIsInstance(self.api.get_user_model(self.b), tf.keras.Model)

    def test_mouse_and_other_folders_are_never_shared(self):
        import shutil
        for name in ("mouse_model-20261206T000000Z-abcdef", "final_model-20261206T000000Z-abcdef_prev"):
            p = os.path.join(ROOT, "users", "user-5", name)
            shutil.copytree(self.a, p)
            self.assertIsNone(self.api.shared_user_model(p), name)
            self.assertIsInstance(self.api.get_user_model(p), tf.keras.Model, name)

    def test_weights_that_do_not_fit_are_loaded_whole(self):
        self.assertIsInstance(self.api.get_user_model(self.a), self.sn.SharedNet)      # the pool exists
        real = self.sn.read_weights

        def wrong(path):
            weights, layout = real(path)
            return [w[..., :1] if w.ndim > 1 else w for w in weights], layout
        self.sn.read_weights = wrong
        self.assertIsNone(self.sn.user_model(self.b, self.api.load_model))
        self.assertIsInstance(self.api.get_user_model(self.b), tf.keras.Model)
        self.sn.read_weights = real
        os.makedirs(os.path.join(ROOT, "users", "user-6"), exist_ok=True)
        broken = os.path.join(ROOT, "users", "user-6", "final_model-20261206T000000Z-0b0b0b")
        import shutil
        shutil.copytree(self.d, broken)
        os.remove(os.path.join(broken, "keras_metadata.pb"))
        self.assertIsNone(self.sn.user_model(broken, self.api.load_model))

    def test_an_architecture_whose_checkpoint_disagrees_is_served_whole(self):
        real = self.sn.read_weights

        def off_by_one_bit(path):
            weights, layout = real(path)
            first = weights[0].copy()
            first.view(np.uint32).flat[0] ^= 1
            return [first] + weights[1:], layout
        self.sn.read_weights = off_by_one_bit
        self.assertIsInstance(self.api.get_user_model(self.a), tf.keras.Model)
        self.assertEqual(list(self.sn.stats().values()), [None])
        self.sn.read_weights = real
        self.assertIsInstance(self.api.get_user_model(self.b), tf.keras.Model, "the whole architecture, from now on")

    def test_a_later_instance_that_disagrees_sends_its_users_back_to_whole_networks(self):
        self.sn.POOL_SIZE = 2
        shared = self.api.get_user_model(self.a)
        pool = shared.pool
        real = self.sn.read_weights

        def off_by_one_bit(path):
            weights, layout = real(path)
            first = weights[0].copy()
            first.view(np.uint32).flat[0] ^= 1
            return [first] + weights[1:], layout
        self.sn.read_weights = off_by_one_bit
        pool._grow()                                    # what acquire() starts while every instance is busy
        self.sn.read_weights = real
        self.assertTrue(pool.disabled)
        self.assertEqual(pool.made, 1)
        W = windows(5, seed=8)
        self.assertTrue(same(shared.predict(W, verbose=0), self.whole[self.a].predict(W, verbose=0)))
        self.assertIsInstance(shared._whole, tf.keras.Model, "scored by its whole network from now on")
        self.assertIsInstance(self.api.get_user_model(self.b), tf.keras.Model, "and so is every new user of it")

    def test_with_no_model_left_on_disk_the_pool_stops_growing(self):
        self.sn.POOL_SIZE = 2
        pool = self.api.get_user_model(self.a).pool
        pool._sources = [os.path.join(ROOT, "users", "user-404", "final_model-20261206T000000Z-000404")]   # not there
        pool._grow()                                    # what acquire() starts while every instance is busy
        self.assertTrue(pool._stop_growing, "no _grow after _grow while every instance stays busy")
        self.assertEqual(pool.made, 1)
        self.assertFalse(pool.disabled, "its users stay shared")
        net = pool.acquire()                            # the instance it has still serves
        pool.release(net)

    def test_evictions_drop_the_weights_as_they_dropped_the_network(self):
        first = self.api.get_user_model(self.a)
        self.api.invalidate_user_model_cache(self.a)    # retrain, rollback, discard
        self.assertNotIn(self.a, self.api._user_model_cache)
        self.assertIsNot(self.api.get_user_model(self.a), first, "read again")
        # superseded: two versions of one user's family, the older idle for longer than CACHE_IDLE_S
        import shutil
        newer = os.path.join(os.path.dirname(self.a), "final_model-20261206T235959Z-ffffff")
        shutil.copytree(self.b, newer)
        self.api.get_user_model(newer)
        self.api._cache_used[self.a] = time.time() - self.api.CACHE_IDLE_S - 5
        self.api.sweep_superseded()
        self.assertNotIn(self.a, self.api._user_model_cache)
        self.assertIsInstance(self.api._user_model_cache[newer], self.sn.SharedNet)


if __name__ == "__main__":
    unittest.main()
