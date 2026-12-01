import contextlib
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dispatch as D
from test_dispatch import Base


class Receipts(Base):
    def job(self, issue):
        job = self.d.store.get_job(str(issue))
        assert job is not None
        return job

    def start_uncertain(self):
        self.w.cut_off_next_send = True
        self.tick()
        return self.job(5)

    def recover_after_restart(self, issue):
        self.close()
        self.d = self.new()
        with contextlib.redirect_stdout(self.out):
            self.d.finished_run(self.job(issue))
        return self.job(issue)

    def test_aged_ordinary_receipt_is_checked_again_without_a_restart(self):
        self.d = self.new()
        st = self.d.store
        fid = st.intent('9', '', 'build', coworker='B1', agent_id='b1', at=D.iso(self.w.clock - D.STALE_RUN_S - 1))
        st.fired(fid, 'retiring')
        self.w.runs['retiring'] = {'status': 'running'}
        self.d.close_stale()
        self.assertEqual([row['id'] for row in st.running()], [fid])
        self.w.runs['retiring'] = {'status': 'done', 'inputTokens': 12, 'outputTokens': 3}
        self.d.close_stale()
        self.assertEqual(self.w.rows('SELECT status,tokens_in,tokens_out FROM fires WHERE id=?', fid), [('done', 12, 3)])

    def test_a_lone_scheduled_run_never_resolves_the_factory_send(self):
        original = self.w.account
        lookups = []

        def account(tool, args, **kw):
            if tool == "send_message":
                self.w.sends.append(args)
                raise D.Error("synthetic unknown send outcome")
            if tool in ("list_runs", "get_run"):
                lookups.append(tool)
            return original(tool, args, **kw)

        self.w.account = account
        self.tick()
        self.w.order.append(("scheduled", "b1"))
        self.w.sent_at["scheduled"] = self.w.clock + 1
        self.w.runs["scheduled"] = {"status": "done", "totalTokens": 321}
        for _ in range(D.LOST_BEATS + 2):
            self.w.clock += 3600
            self.tick(fresh=True)
        job = self.job(5)
        self.assertEqual((job["run"], job["sending"]), (None, "build"))
        self.assertIn("b1", self.d.unresolved())
        self.assertEqual(self.w.rows("SELECT status, run_id, tokens_in, tokens_out FROM fires"), [("intent", None, 0, 0)])
        self.assertEqual((len(self.w.sends), self.w.cancels), (1, []))
        self.assertEqual(lookups, [])

    def test_withdraw_and_restore_cannot_release_an_unacknowledged_delivery(self):
        job = self.start_uncertain()
        self.w.unlabelled.add(5)
        self.tick(10)
        self.w.unlabelled.clear()
        self.tick(3, fresh=True)
        self.assertEqual((len(self.w.sends), self.w.cancels), (1, []))
        self.assertEqual(self.d.unresolved(), {'b1'})
        self.assertEqual(self.job(5)['fire_id'], job['fire_id'])
        self.d.store.fired(job['fire_id'], 'run1')
        self.tick(fresh=True)
        self.assertEqual((self.job(5)['run'], self.job(5)['sending']), ('run1', None))
        self.assertEqual((len(self.w.sends), self.w.cancels), (1, []))

    def test_queue_clear_cannot_turn_a_foreign_fire_into_a_receipt(self):
        self.tick()
        owner = self.job(5)
        other = dict(owner, issue=8, run=None, sending="build")
        self.d.store.put_job("8", "queued", other)
        self.assertEqual(self.d.clear_pending([8]), ([], [8]))
        before = self.w.rows("SELECT * FROM fires WHERE job='5'")
        transitions = self.w.rows("SELECT * FROM transitions WHERE job='5'")
        job = self.recover_after_restart(8)
        self.assertEqual((job["run"], job["sending"]), (None, "build"))
        self.assertIn("b1", self.d.unresolved())
        self.assertEqual(self.job(5), owner)
        self.assertEqual(self.w.rows("SELECT * FROM fires WHERE job='5'"), before)
        self.assertEqual(self.w.rows("SELECT * FROM transitions WHERE job='5'"), transitions)
        self.assertEqual(self.w.rows("SELECT * FROM fires WHERE job='8'"), [])
        self.assertEqual((len(self.w.sends), self.w.cancels), (1, []))

    def test_only_an_exact_owned_durable_receipt_resolves_after_restart(self):
        job = self.start_uncertain()
        fid = job["fire_id"]
        self.d.store.fired(fid, "run1")
        foreign = self.d.store.intent("8", "", "build", coworker="B2", at=job["intent_at"])
        for key, value in (("chunk", "other"), ("stage", "fix"), ("coworker", "B2"),
                           ("intent_at", "1999-01-01T00:00:00Z"), ("status", "lost"), ("run_id", " ")):
            with self.subTest(key=key):
                original = self.d.store.db.execute(f"SELECT {key} FROM fires WHERE id=?", (fid,)).fetchone()[0]
                self.d.store.db.execute(f"UPDATE fires SET {key}=? WHERE id=?", (value, fid))
                held = self.recover_after_restart(5)
                self.d.store.db.execute(f"UPDATE fires SET {key}=? WHERE id=?", (original, fid))
                self.assertEqual((held["run"], held["sending"]), (None, "build"))
        self.d.store.fired(foreign, "run1")
        held = self.recover_after_restart(5)
        self.assertEqual((held["run"], held["sending"]), (None, "build"))
        self.d.store.db.execute("UPDATE fires SET run_id='independent' WHERE id=?", (foreign,))
        before = self.w.rows("SELECT * FROM fires WHERE id=?", foreign)
        resolved = self.recover_after_restart(5)
        self.assertEqual((resolved["run"], resolved["sending"]), ("run1", None))
        self.assertNotIn("b1", self.d.unresolved())
        self.assertEqual(self.w.rows("SELECT * FROM fires WHERE id=?", foreign), before)
        self.assertEqual((len(self.w.sends), self.w.cancels), (1, []))

    def test_stale_sweep_does_not_record_outcomes_for_an_unvalidated_receipt(self):
        job = self.start_uncertain()
        self.d.store.fired(job["fire_id"], "run1")
        self.d.store.db.execute("UPDATE fires SET stage='fix' WHERE id=?", (job["fire_id"],))
        self.w.finish("b1", "PR: https://github.com/o/r/pull/42")
        self.w.runs["run1"]["totalTokens"] = 321
        self.w.clock += D.STALE_RUN_S + 1
        before = self.w.rows("SELECT * FROM fires WHERE id=?", job["fire_id"])
        self.tick(fresh=True)
        self.assertEqual(self.w.rows("SELECT * FROM fires WHERE id=?", job["fire_id"]), before)
        held = self.job(5)
        self.assertEqual((held["run"], held["sending"]), (None, "build"))
        self.assertIn("b1", self.d.unresolved())
        self.d.store.db.execute("UPDATE fires SET stage='build' WHERE id=?", (job["fire_id"],))
        self.tick(fresh=True)
        recovered = self.job(5)
        self.assertEqual((recovered["run"], recovered["sending"]), ("run1", None))
