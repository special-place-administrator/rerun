import contextlib
import io
import json
import os
import sqlite3
from unittest import mock

import dispatch as D
import intent_drain
from test_lines import Pair


class BlockedIntentDrain(Pair):
    def setUp(self):
        super().setUp()
        self.enterContext(mock.patch.dict(os.environ, {"FACTORY_DATA_DIR": self.dir.name}))
        self.start()

    def block(self, repo="o/r", issue=5, agent="b1", stage="build", linked=True):
        store = self.d.lines[repo].store
        at = D.iso(self.w.clock - 86400)
        fid = store.intent(str(issue), "", stage, coworker=agent, at=at)
        if linked:
            store.put_job(str(issue), "blocked", dict(issue=issue, agent=agent, copy=1, sending=stage, fire_id=fid,
                                                       intent_at=at, relabelled=True))
        return fid

    def mark_update(self):
        mark = os.path.join(self.dir.name, "drain")
        open(mark, "w").close()
        os.utime(mark, (self.w.clock, self.w.clock))

    def drain(self):
        self.d.learn_control({"state": "DRAINING", "by": "operator", "at": D.iso(self.w.clock)})
        self.d.apply_controls()

    def test_old_intent_reports_blocked_and_never_acknowledges_zero(self):
        fid = self.block(linked=False)
        self.drain()
        self.mark_update()
        self.tick()
        self.assertEqual(self.w.reports[-1]["holds"][0]["kind"], "drain blocked: unresolved intent")
        report = self.w.reports[-1].get("intent_drain", {})
        self.assertEqual(report.get("state"), "blocked")
        self.assertEqual(report.get("reason"), "unresolved_intent")
        self.assertEqual(report.get("count"), 1)
        self.assertEqual(report.get("intents", [])[0]["fire_id"], fid)
        with open(os.path.join(self.dir.name, "drain-left")) as f:
            self.assertEqual(f.read().strip(), "1")
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertEqual(self.w.sends, [])

    def test_terminal_reservation_on_an_inactive_line_survives_restart(self):
        self.d.open("p/q")
        fid = self.block("p/q")
        self.drain()
        self.mark_update()
        self.tick()
        with open(os.path.join(self.dir.name, "drain-left")) as f:
            self.assertEqual(f.read().strip(), "1")
        self.assertIn("p/q", self.d.lines)
        self.assertIn("p/q", json.loads(self.d.kv.get_all("-")["finishing"]))
        self.tick(fresh=True)
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertEqual(self.w.reports[-1]["intent_drain"]["intents"][0]["fire_id"], fid)
        self.assertEqual(self.d.lines["p/q"].unresolved(), {"b1"})
        self.assertEqual(self.p.sends, [])

    def decision(self, fid, run="synthetic-run"):
        return {"repo": "o/r", "issue": 5, "fire_id": fid, "run_id": run, "by": "operator", "reference": "INC-123"}

    def decide(self, fid, response, side_effect=None):
        store = self.d.lines["o/r"].store
        account = mock.Mock(return_value=response, side_effect=side_effect)
        result = intent_drain.reconcile(store, account, self.decision(fid))
        return result, account

    def test_verified_operator_settlement_is_atomic_and_preserves_other_intents(self):
        fid, other = self.block(), self.block(issue=6, agent="b2")
        self.drain()
        store = self.d.lines["o/r"].store
        store.fired(fid, "synthetic-run")
        response = {"runId": "synthetic-run", "status": "done"}
        store.db.execute("CREATE TRIGGER refuse_operator_audit BEFORE INSERT ON events WHEN NEW.key='intent_reconciliation' "
                         "BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "synthetic audit failure"):
            self.decide(fid, response)
        self.assertEqual(store.get_job("5")["sending"], "build")
        self.assertEqual([r["id"] for r in store.running()], [fid])
        store.db.execute("DROP TRIGGER refuse_operator_audit")
        result, account = self.decide(fid, response)
        self.assertEqual(result["outcome"], "settled")
        account.assert_called_once_with("get_run", {"agentId": "b1", "runId": "synthetic-run"})
        self.assertEqual(store.get_job("5")["state"], "cancelled")
        self.assertIsNone(store.get_job("5")["sending"])
        self.assertEqual([r["id"] for r in store.pending()], [other])
        self.assertEqual(store.events()[-1]["to"], result)
        self.assertEqual(self.decide(fid, response)[0]["outcome"], "target_mismatch")
        self.tick(fresh=True)
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertEqual(self.d.lines["o/r"].unresolved(), {"b2"})

    def test_operator_refuses_unbound_wrong_running_empty_and_unavailable_reads(self):
        fid = self.block()
        self.drain()
        store = self.d.lines["o/r"].store
        result, account = self.decide(fid, {"runId": "synthetic-run", "status": "done"})
        self.assertEqual(result["outcome"], "receipt_unverified")
        account.assert_not_called()
        store.fired(fid, "synthetic-run")
        for response, fault in (({}, None), ({"runId": "wrong", "status": "done"}, None),
                                ({"runId": "synthetic-run", "status": "running"}, None), (None, D.Error("unavailable"))):
            with self.subTest(response=response, fault=fault):
                result, _ = self.decide(fid, response, fault)
                self.assertNotEqual(result["outcome"], "settled")
                self.assertEqual(store.get_job("5")["sending"], "build")
                self.assertEqual(store.events()[-1]["to"], result)

    def test_drain_does_not_adopt_an_unrelated_discovered_run(self):
        fid = self.block()
        line = self.d.lines["o/r"]
        store = line.store
        j = store.get_job("5")
        store.put_job("5", "building", j)
        self.drain()
        inner = line.account
        calls = []

        def account(tool, args, **kw):
            if tool == "list_runs":
                calls.append(args)
                return {"runs": [{"runId": "unrelated", "startedAt": D.iso(self.w.clock)}]}
            return inner(tool, args, **kw)

        line.account = account
        self.tick()
        self.assertEqual(calls, [])
        self.assertEqual(store.get_job("5")["sending"], "build")
        self.assertEqual([r["id"] for r in store.pending()], [fid])

    def test_cli_refuses_live_writer_then_reconciles_under_persisted_stop(self):
        fid = self.block()
        self.d.learn_control({"state": "STOPPED", "by": "operator", "at": D.iso(self.w.clock)})
        self.d.lines["o/r"].store.fired(fid, "synthetic-run")
        self.cfg["proof"] = True
        argv = ["reconcile-intent", "o/r", "5", str(fid), "synthetic-run", "INC-123", "--by", "operator"]
        account = mock.Mock(return_value={"runId": "synthetic-run", "status": "cancelled"})
        out = io.StringIO()
        with (mock.patch.object(D, "settings", return_value=self.cfg),
              mock.patch.object(D, "read_secret", return_value="fixture-only"),
              mock.patch.object(D, "make_account", return_value=account),
              mock.patch.dict(os.environ, {"DISPATCH_ACCOUNT_URL": "http://synthetic.invalid"}),
              contextlib.redirect_stdout(out), contextlib.redirect_stderr(out)):
            self.assertEqual(D.main(argv), 1)
            self.assertIn("locked", out.getvalue())
            account.assert_not_called()
            self.close()
            out.seek(0)
            out.truncate()
            self.assertEqual(D.main(["intent-status", "o/r"]), 0)
            self.assertEqual(json.loads(out.getvalue())["state"], "blocked")
            out.seek(0)
            out.truncate()
            self.assertEqual(D.main(argv), 0)
            self.assertEqual(json.loads(out.getvalue())["outcome"], "settled")
        self.d = self.new()
        self.assertEqual(self.d.control(), "STOPPED")
        self.assertEqual(self.d.lines["o/r"].store.get_job("5")["state"], "cancelled")
        self.assertEqual(self.d.lines["o/r"].unresolved(), set())

    def test_missing_finishing_ledger_cannot_be_replaced_by_an_empty_ledger(self):
        self.d.kv.set("-", "finishing", json.dumps(["p/q"]))
        self.drain()
        self.mark_update()
        left = os.path.join(self.dir.name, "drain-left")
        with open(left, "w") as f:
            f.write("0")
        self.tick(fresh=True)
        self.assertEqual(self.w.reports[-1].get("intent_drain", {}).get("reason"), "ledger_unavailable")
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertFalse(os.path.exists(self.p.ledger))
        self.assertEqual(json.loads(self.d.kv.get_all("-")["finishing"]), ["p/q"])
        with open(left) as f:
            self.assertEqual(f.read().strip(), "?")

    def test_drain_reuses_exact_receipt_only_after_terminal_read(self):
        fid = self.block()
        line = self.d.lines["o/r"]
        store = line.store
        j = store.get_job("5")
        store.put_job("5", "building", j)
        store.fired(fid, "synthetic-run")
        self.drain()
        response = {"runId": "other-run", "status": "done"}
        inner = line.account

        def account(tool, args, **kw):
            if tool == "get_run" and args == {"agentId": "b1", "runId": "synthetic-run"}:
                return dict(response)
            return inner(tool, args, **kw)

        line.account = account
        self.tick()
        self.assertEqual(store.get_job("5")["sending"], "build")
        self.assertEqual(self.d.control(), "DRAINING")
        response.update(runId="synthetic-run", output="PR: https://github.com/o/r/pull/9")
        self.tick()
        self.assertIsNone(store.get_job("5")["sending"])
        self.assertEqual(self.d.control(), "DRAINING")
        self.tick()
        self.assertEqual(self.d.control(), "STOPPED")
        self.assertEqual(self.w.sends, [])
