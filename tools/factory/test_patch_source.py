import os, sys, tempfile, unittest
from types import SimpleNamespace as NS
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import runner_loop as R
from test_ready_start import Eng, T0
from publication_fixture import Effects



class PatchSource(unittest.TestCase):
    def run_build(self, kv, gh, proved=True):
        seen = {}
        class CK:
            def __init__(s, path, url, base): pass
            def ensure(s): return "p"
            def proves_patch(s, head, data): return proved
            def matches(s, sha): return True
            def tree(s, sha): return effects.tree
        effects = Effects('o/r', 'a'*40, 'b'*40, 'c'*40)
        saved = (R.CO, R.AP, R.TR, R.EV)
        R.EV = NS(stage_check=lambda get, f, kv, ready: ("OK", dict(repo="o/r", base=kv["base"], sha="b"*40, job=f["job"], chunk=f["chunk"])))
        R.CO = NS(Checkout=CK)
        R.AP = NS(apply=lambda w, p, a: seen.update(patch=p) or "applied")
        R.TR = NS(run=lambda b, h, c: {"verdict": "ok"})
        with tempfile.TemporaryDirectory() as d:
            cfg = {"poll_s": 30, "run_limit_s": 600, "stall_s": 0, "token_file": os.path.join(d, "t.json"),
                   "store_file": os.path.join(d, "l.db"),
                   "triggers": [{"stage": "build", "coworker": "CODE", "agent": "ag1", "slug": "factory-build"}]}
            eng = Eng(); eng.now = T0
            r = R.build(cfg, eng, clock=lambda: T0, gh=gh)
            try:
                r.st.add_ready("j", "A", paths=["a.py"])
                for k, v in dict(repo_url="https://github.com/o/r", base="a"*40, base_branch="dev", title="t", **{"test:A": "t a"}, **kv).items():
                    r.st.set("j", k, v)
                r.tick()
                r.issues = effects
                r.run_gate = lambda op: 'success'
                eng.runs["run1"].update(status="done", inputTokens=7, outputTokens=2, finalOutput=effects.report(r.st, "A"))
                r.tick()
                seen["kv"] = r.st.get_all("j")
            finally:
                R.CO, R.AP, R.TR, R.EV = saved
                r.st.close()
        return seen

    def test_patch_taken_from_pushed_branch(self):
        asked = []
        gh = NS(repo="o/r", open_pr=lambda *a: None, pr_by_head=lambda b: None, create_issue=lambda *a: None, get=lambda p: None,
                compare_diff=lambda b, br: asked.append((b, br)) or "DIFF")
        seen = self.run_build({}, gh)
        self.assertEqual(asked, [("a"*40, "b"*40)])
        self.assertEqual(seen["patch"], "DIFF")
        self.assertIn("receipt:A", seen["kv"])

    def test_inconsistent_immutable_diff_never_reaches_apply(self):
        gh = NS(repo='o/r', open_pr=lambda *a: None, pr_by_head=lambda b: None,
                get=lambda p: None, compare_diff=lambda *a: 'wrong content')
        seen = self.run_build({}, gh, proved=False)
        self.assertNotIn('patch', seen)
        self.assertNotIn('receipt:A', seen['kv'])

    def test_unverified_patch_is_not_used(self):
        gh = NS(repo="o/r", open_pr=lambda *a: None, pr_by_head=lambda b: None, create_issue=lambda *a: None, get=lambda p: None,
                compare_diff=lambda b, br: "verified")
        self.assertNotIn("patch", self.run_build({"patch:A": "GIVEN"}, gh))


if __name__ == "__main__":
    unittest.main()
