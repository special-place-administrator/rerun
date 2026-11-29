import os, sys, tempfile, unittest
from types import SimpleNamespace as NS
from unittest import mock
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import runner_loop as R
from test_ready_start import Eng, T0
from publication_fixture import Effects
import json



class RunGate(unittest.TestCase):
    def finish(self, run):
        effects = Effects('o/r', 'a'*40, 'b'*40, 'c'*40)
        saved = (R.CO, R.AP, R.TR, R.EV)
        R.EV = NS(stage_check=lambda get, f, kv, ready: ("OK", dict(repo="o/r", base=kv["base"], sha="b"*40, job=f["job"], chunk=f["chunk"])))
        R.CO = NS(Checkout=lambda p, u, b: NS(ensure=lambda: "p", tree=lambda sha:effects.tree, matches=lambda sha: True, proves_patch=lambda head, data: True))
        R.AP = NS(apply=lambda w, p, a: "applied")
        R.TR = NS(run=lambda b, h, c: {"verdict": "ok"})
        gh = NS(repo="o/r", compare_diff=lambda *args:"x", open_pr=lambda *a: None, pr_by_head=lambda b: {"number": 7, "merged": False}, create_issue=lambda *a: None, get=lambda p: None)
        with tempfile.TemporaryDirectory() as d, mock.patch.object(R.subprocess, "run", run):
            cfg = {"poll_s": 30, "run_limit_s": 600, "stall_s": 0, "token_file": os.path.join(d, "t.json"),
                   "store_file": os.path.join(d, "l.db"),
                   "triggers": [{"stage": "build", "coworker": "CODE", "agent": "ag1", "slug": "factory-build"}]}
            eng = Eng(); eng.now = T0
            r = R.build(cfg, eng, clock=lambda: T0, gh=gh)
            try:
                r.st.add_ready("j", "A", paths=["a.py"])
                for k, v in dict(repo_url="https://github.com/o/r", base="a"*40, base_branch="dev", title="t", **{"patch:A": "x", "test:A": "t a"}).items():
                    r.st.set("j", k, v)
                r.tick()
                r.issues = effects
                eng.runs["run1"].update(status="done", inputTokens=7, outputTokens=2, finalOutput=effects.report(r.st, "A"))
                r.tick()
                return r.st.get_all("j")
            finally:
                R.CO, R.AP, R.TR, R.EV = saved
                r.st.close()

    def test_gate_child_only_evaluates_the_recorded_publication(self):
        seen = {}
        def run(cmd, **kw):
            seen.update(cmd=cmd, env=kw["env"])
            return NS(returncode=0)
        kv = self.finish(run)
        self.assertEqual(seen["cmd"][-2:], ["o/r", "7"])
        self.assertTrue(seen["cmd"][-3].endswith("gate.py"))
        self.assertEqual((seen["env"]["GATE_POST_STATUS"], seen["env"]["FACTORY_GH"]), ("0", "gh"))
        self.assertTrue(seen["env"]["FACTORY_WORK"].startswith(os.environ.get("FACTORY_DATA_DIR", "/state") + "/"))
        self.assertEqual(R.PUB.load(kv[R.PUB.KEY])['phase'], 'gated')

    def test_gate_crash_keeps_chunk_published(self):
        def run(cmd, **kw): raise OSError("boom")
        self.assertEqual(R.PUB.load(self.finish(run)[R.PUB.KEY])['phase'], 'published')


if __name__ == "__main__":
    unittest.main()
