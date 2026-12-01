import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import evidence as E
import review_fixture as RF
import test_evidence as T

FULL = T.FULL
HEAD, OLD = "b" * 40, "a" * 40
PR = "repos/%s/pulls/7" % FULL
CM = "repos/%s/issues/7/comments?per_page=100" % FULL


def data(*bodies):
    rows = [T.cm(i + 1, "09:%02d" % i, b) for i, b in enumerate(bodies)]
    return {PR: {"head": {"sha": HEAD}}, CM: [dict(row, **RF.author('LINUS', row['created_at'])) for row in rows]}


class EvidenceVerdict(unittest.TestCase):
    def test_old_commit_refused(self):
        self.enterContext(RF.assignments())
        old = "Review ACCEPT @%s: LINUS ACCEPT @%s: ok" % (OLD, OLD)
        v, d = E.verdict(T.fake(data(old)), FULL, 7, "linus", "2026-11-12T08:00:00Z")
        self.assertEqual(v, "NONE")
        self.assertIn(OLD[:8], d)
        self.assertIn(HEAD[:8], d)
        new = "Review ACCEPT @%s: LINUS ACCEPT @%s: ok" % (HEAD, HEAD)
        self.assertEqual(E.verdict(T.fake(data(old, new)), FULL, 7, "linus", "2026-11-12T08:00:00Z")[0], "ACCEPT")


if __name__ == "__main__":
    unittest.main()
