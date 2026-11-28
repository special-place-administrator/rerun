import os, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import runner_loop as R
from test_runner_loop import FakeEngine, T0


class Eng(FakeEngine):
    def list_triggers(self, agent):
        return [{"slug": "factory-build", "token": "tok"}]


class Batch(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        cfg = {"poll_s": 30, "run_limit_s": 600, "stall_s": 0, "token_file": os.path.join(self.d.name, "t.json"),
               "store_file": os.path.join(self.d.name, "l.db"),
               "triggers": [{"stage": "build", "coworker": "CODE", "agent": "ag1", "slug": "factory-build"}]}
        self.eng = Eng()
        self.eng.now = T0
        self.r = R.build(cfg, self.eng, clock=lambda: T0)

    def tearDown(self):
        self.r.st.close()
        self.d.cleanup()

    def queued(self):
        return [x[0] for x in self.r.st.db.execute("SELECT stage FROM queue")]


class BatchRun(Batch):
    def test_each_chunk_own_lease_shared_expiry(self):
        for c in "AB":
            self.r.st.add_ready("j", c, paths=[c + ".py"])
        self.assertEqual(self.r.fire_batch(self.r.st.ready_list()), "run1")
        ls = self.r.st.open_leases()
        self.assertEqual(sorted(l["chunk"] for l in ls), ["A", "B"])
        self.assertEqual(len({l["expires_at"] for l in ls}), 1)
        self.assertEqual(len(self.eng.fires), 1)
        rows = self.r.st.db.execute("SELECT chunk, run_id, status FROM fires ORDER BY chunk").fetchall()
        self.assertEqual([tuple(x) for x in rows], [("A", "run1", "running"), ("B", "run1", "running")])

    def test_shared_batch_accounts_for_both_chunks_but_not_an_unrelated_fire(self):
        st = self.r.st
        for c in 'AB':
            st.add_ready('j', c, paths=[c + '.py'])
        run = self.r.fire_batch(st.ready_list())
        other = st.intent('5', '', 'replan', coworker='planner', agent_id='p1')
        st.fired(other, run)
        self.r.finish_build = lambda f, proof: True
        self.r.evidence = lambda f: ('OK', f['chunk'])
        self.eng.runs[run].update(status='done', inputTokens=17, outputTokens=2)
        self.r.tick()
        rows = st.db.execute('SELECT stage, chunk, status, tokens_in, tokens_out FROM fires ORDER BY id')
        self.assertEqual([tuple(row) for row in rows], [('build', 'A', 'done', 17, 2), ('build', 'B', 'done', 17, 2),
                                                       ('replan', '', 'running', 0, 0)])
        self.assertEqual(len(self.eng.fires), 1)

    def test_unacknowledged_dispatch_replan_is_not_an_abandoned_trigger(self):
        st = self.r.st
        fid = st.intent('5', '', 'replan', coworker='planner', agent_id='p1')
        self.r.tick()
        self.assertEqual([r['id'] for r in st.pending()], [fid])
        self.assertEqual(self.eng.fires, [])

    def test_batch_receipt_survives_lost_ack_and_reopen(self):
        from unittest.mock import patch
        st = self.r.st
        for chunk in 'AB':
            st.add_ready('j', chunk, paths=[chunk + '.py'])
        send = self.eng.fire_trigger

        def interrupted(*args):
            send(*args)
            raise R.E.EngineError('response unavailable')

        with patch.object(self.eng, 'fire_trigger', interrupted):
            self.r.fire_batch(st.ready_list())
        cfg = self.r.cfg
        st.close()
        self.r = R.build(cfg, self.eng, clock=lambda: T0)
        self.eng.fire_trigger('ag1', 'factory-build', 'fixture', {'job': 'j', 'stage': 'build', 'chunks': ['A', 'B']})
        original = self.eng.runs.pop('run1')
        self.r.tick()
        self.assertEqual(len(self.r.st.pending()), 2)
        self.r.finish_build = lambda f, proof: True
        self.r.evidence = lambda f: ('OK', f['chunk'])
        self.eng.runs['run1'] = dict(original, status='done', inputTokens=17, outputTokens=2)
        self.r.tick()
        rows = self.r.st.db.execute('SELECT chunk,status,tokens_in,tokens_out FROM fires ORDER BY chunk')
        self.assertEqual(list(map(tuple, rows)), [(c, 'done', 17, 2) for c in 'AB'])
        self.assertEqual(sum('factoryReceipt' in payload for _, payload in self.eng.fires), 1)
        self.assertEqual(len(self.eng.fires), 2)

    def test_expired_batch_waits_for_build_evidence(self):
        for chunk in 'AB':
            self.r.st.add_ready('j', chunk, paths=[chunk + '.py'])
        rid = self.r.fire_batch(self.r.st.ready_list())
        self.eng.runs[rid].update(status='done', inputTokens=17, outputTokens=2)
        self.r.clock = lambda: T0 + 5000
        self.r.evidence = lambda _: ('NONE', '')
        self.r.sweep_leases()
        self.assertEqual(len(self.r.st.open_leases()), 2)
        self.assertEqual(len(self.r.st.running()), 2)
        self.r.finish_build = lambda f, proof: True
        self.r.evidence = lambda _: ('OK', '')
        self.r.sweep_leases()
        rows = self.r.st.db.execute('SELECT chunk,status,tokens_in,tokens_out FROM fires ORDER BY chunk')
        self.assertEqual(list(map(tuple, rows)), [(c, 'done', 17, 2) for c in 'AB'])
        self.assertFalse(self.r.st.open_leases())

    def test_expired_lease_rechecks_only_the_original_agent_after_reassignment(self):
        from unittest.mock import Mock
        self.r.st.add_ready('j', 'A', paths=['a.py'])
        rid = self.r.fire_batch(self.r.st.ready_list())
        self.r.clock = lambda: T0 + 5000
        self.r.finish_build = lambda f, proof: True
        self.r.evidence = lambda f: ('OK', f['chunk'])
        self.r.by_slug['factory-build'] = {'agent': 'replacement'}
        self.eng.cancel = Mock(return_value=True)
        self.eng.get_run = Mock(return_value=dict(id=rid, status='done', inputTokens=99))
        self.r.sweep_leases()
        self.assertEqual(len(self.r.st.open_leases()), 1)
        self.assertEqual(len(self.r.st.running()), 1)
        self.eng.get_run.return_value = dict(id=rid, agentId='replacement', status='running')
        self.r.sweep_leases()
        self.eng.cancel.assert_not_called()
        self.eng.get_run.return_value = dict(id=rid, agentId='ag1', status='done', inputTokens=17, outputTokens=2)
        self.r.sweep_leases()
        self.assertEqual({call.args for call in self.eng.get_run.call_args_list}, {('ag1', rid)})
        self.assertFalse(self.r.st.open_leases())
        self.assertEqual(tuple(self.r.st.db.execute('SELECT status,tokens_in,tokens_out FROM fires').fetchone()),
                         ('done', 17, 2))

    def test_trigger_error_is_caught(self):
        import trigger as T
        for c in "AB":
            self.r.st.add_ready("j", c, paths=[c + ".py"])
        def boom(*a, **k):
            raise T.TriggerError("down")
        old, R.T.fire = R.T.fire, boom
        try:
            self.assertIsNone(self.r.fire_batch(self.r.st.ready_list()))
        finally:
            R.T.fire = old
        self.assertEqual(self.r.st.db.execute("SELECT COUNT(*) FROM fires WHERE status='intent'").fetchone()[0], 2)


if __name__ == "__main__":
    unittest.main()
