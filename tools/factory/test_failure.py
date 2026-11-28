import os, tempfile, unittest
from contextlib import closing

import limits, store


class Failure(unittest.TestCase):
    def test_retry_then_escalate_count_survives_restart(self):
        p = os.path.join(self.enterContext(tempfile.TemporaryDirectory()), "s.db")
        with closing(store.Store(p)) as s:
            self.assertEqual(limits.failure(s.attempts("j", "A"), {"retries": 1})[0], "RETRY")
            s.bump_attempt("j", "A")
        with closing(store.Store(p)) as s:
            act, why = limits.failure(s.attempts("j", "A"), {"retries": 1}, "boom")
        self.assertEqual(act, "NEEDS_BOSS")
        self.assertIn("boom", why)
        self.assertEqual(limits.failure(1, {"retries": 2})[0], "RETRY")
        self.assertEqual(limits.failure(1, {})[0], "NEEDS_BOSS")

    def test_retries_that_is_not_a_whole_number_falls_back_to_the_default(self):
        self.assertEqual(limits.failure(1, {"retries": "3"})[0], "NEEDS_BOSS")
        self.assertEqual(limits.failure(0, {"retries": -1})[0], "RETRY")
        self.assertEqual(limits.failure(1, {"retries": 2.5})[0], "NEEDS_BOSS")
        self.assertEqual(limits.failure(1, {"retries": True})[0], "NEEDS_BOSS")
        self.assertEqual(limits.failure(0, {"retries": 0})[0], "NEEDS_BOSS")
