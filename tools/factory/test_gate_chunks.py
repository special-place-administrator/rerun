import os, sys, tempfile, unittest
from unittest.mock import patch
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gate as G

ISSUE = {"body": "- [ ] A. x | max-lines: 10\n- [ ] B. y | max-lines: 5\n"}
COMMITS = [{"sha": "a1", "commit": {"message": "A: one\n\nbody"}}, {"sha": "b1", "commit": {"message": "B: two"}}]
FILES = {"a1": [{"additions": 6, "deletions": 3}], "b1": [{"additions": 4, "deletions": 3}]}


def fake(path, **k):
    if "/issues/" in path:
        return ISSUE
    if "/pulls/" in path:
        return COMMITS
    return {"files": FILES[path.rsplit("/", 1)[1]]}


class GateChunks(unittest.TestCase):
    def test_limits_judged_per_chunk_commit(self):
        old, G.gh_json = G.gh_json, fake
        try:
            self.assertEqual(G.chunk_limits("special-place-ai-heaven/rerun", 9, "special-place-ai-heaven/rerun", 71, ["A", "B"]), ["chunk B: 7 changed lines > max 5"])
            self.assertEqual(G.chunk_limits("special-place-ai-heaven/rerun", 9, "special-place-ai-heaven/rerun", 71, ["A"]), [])
            self.assertEqual(G.chunk_limits("special-place-ai-heaven/rerun", 9, "special-place-ai-heaven/rerun", 71, ["A", "Z"])[0][:13], "chunk Z: no c")
        finally:
            G.gh_json = old

    def test_job_pr_never_substitutes_receipt_text_or_ci_for_a_missing_ledger(self):
        body = 'Job: o/r#71, chunk A\nReceipt A: done-test ok (base exit 2, head exit 0)'
        with tempfile.TemporaryDirectory() as root:
            absent = os.path.join(root, 'absent.db')
            with patch.dict(os.environ, FACTORY_PUBLICATION_DB=absent):
                for ref in ('factory/job-71', 'factory/job-71-' + 'f' * 32, 'factory/job-71-wrong'):
                    pr = {'head': {'ref': ref}, 'body': body}
                    with self.subTest(ref=ref), patch.object(G, 'gh_json', return_value=pr) as api:
                        with self.assertRaisesRegex(G.NoAnswer, 'publication receipt'):
                            G.gate('rerun', '9')
                        api.assert_called_once()
            self.assertFalse(os.path.exists(absent))


if __name__ == "__main__":
    unittest.main()
