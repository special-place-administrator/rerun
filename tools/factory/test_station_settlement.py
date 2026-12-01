import os
import tempfile
import unittest
from unittest.mock import Mock

import acceptance
import stops
import store
from test_dispatch import Base


class StationEvidence(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.store = store.Store(os.path.join(directory, 'ledger.db'))
        self.addCleanup(self.store.close)
        self.cfg = {'types': {'acceptor': {'coworkers': [{'id': 'a', 'name': 'Acceptor'}]}}}
        self.fid = self.store.intent('accept:5', '', 'accept', coworker='Acceptor')
        self.store.fired(self.fid, 'run-a')
        self.row = dict(fire=str(self.fid), run='run-a', agent='a')

    def poll(self, row, *responses, stage='accept'):
        rpc = Mock(side_effect=responses)
        result = stops.terminal(rpc, self.store, 'accept:5', row, stage, self.cfg, lambda: True)
        return result, rpc

    def test_matching_historical_stage_and_coworker_are_required_before_rpc(self):
        terminal = dict(runId='run-a', status='done')
        for row, stage in [(dict(self.row, agent='b'), 'accept'), (self.row, 'instructions'),
                           (dict(self.row, fire=''), 'accept'), (dict(self.row, name='Other'), 'accept')]:
            with self.subTest(row=row, stage=stage):
                result, rpc = self.poll(row, terminal, stage=stage)
                self.assertEqual(result, (None, None))
                rpc.assert_not_called()
        self.assertEqual(self.poll(self.row, terminal)[0], (self.fid, terminal))

    def test_same_owner_duplicate_in_a_migrated_ledger_does_not_settle_either_row(self):
        duplicate = self.store.intent('accept:6', '', 'accept', coworker='Acceptor')
        self.store.fired(duplicate, 'run-a')
        result, rpc = self.poll(self.row, dict(runId='run-a', status='done'))
        self.assertEqual(result, (None, None))
        rpc.assert_not_called()
        self.assertEqual(len(self.store.running()), 2)

    def test_terminal_result_is_bound_to_the_poll_or_cancel_receipt(self):
        running = dict(runId='run-a', status='running', inputTokens=8, outputTokens=2)
        for reply in [None, {}, dict(status='done'), dict(runId='run-b', status='done'),
                      dict(runId='run-a', status='done', agentId='b'), dict(runId='run-a', status='pending')]:
            with self.subTest(reply=reply):
                self.assertEqual(self.poll(self.row, reply)[0], (None, None))
                self.assertEqual(self.poll(self.row, running, reply)[0], (None, None))
        self.assertEqual(self.poll(self.row, running, running)[0], (None, None))
        fid, done = self.poll(self.row, running, dict(runId='run-a', status='cancelled'))[0]
        assert done is not None
        self.assertEqual((fid, done['status'], done['inputTokens'], done['outputTokens']), (self.fid, 'cancelled', 8, 2))

    def test_foreign_timeout_receipt_leaves_ledger_and_station_unchanged(self):
        job = 'accept:5'
        self.store.set_many(job, dict(self.row, started=0, state='running', sends=1).items())
        row = self.store.get_all(job)
        rpc = Mock(side_effect=[dict(runId='run-a', status='running'),
                                dict(runId='run-b', status='cancelled', inputTokens=11)])
        gh = Mock()
        station = acceptance.Station(dict(self.cfg, repo='o/r'), self.store, rpc, gh,
                                     lambda: acceptance.RUN_LIMIT + 1, lambda *_: None)
        snapshot = lambda: tuple(self.store.db.execute('SELECT * FROM fires WHERE id=?', (self.fid,)).fetchone())
        before = snapshot()
        station.poll(5, row)
        self.assertEqual([call.args[0] for call in rpc.call_args_list], ['get_run', 'cancel_run'])
        self.assertEqual((snapshot(), self.store.get_all(job)), (before, row))
        gh.assert_not_called()


class AcknowledgedJob(Base):
    def test_watchdog_requires_the_full_ordinary_fire(self):
        self.tick()
        assert self.d is not None
        job = self.d.store.get_job('5')
        assert job is not None
        self.assertIsNotNone(self.d.job_fire(job))
        for invalid in [dict(job, intent_stage='fix'), dict(job, intent_at='unrelated'), dict(job, agent='other')]:
            with self.subTest(stage=invalid['intent_stage'], at=invalid['intent_at'], agent=invalid['agent']):
                self.assertIsNone(self.d.job_fire(invalid))
        legacy = dict(job)
        del legacy['intent_stage']
        self.assertIsNotNone(self.d.job_fire(legacy))
        st = self.d.store
        other = st.intent('5', '', 'replan', agent_id='p1', at=job['intent_at'])
        st.fired(other, job['run'])
        invalid = dict(job, fire_id=other)
        before = self.w.rows('SELECT * FROM fires ORDER BY id')
        self.d.clock_check(invalid, dict(runId=job['run'], status='running', steps=4, startedAt=job['intent_at']))
        self.assertEqual(self.w.rows('SELECT * FROM fires ORDER BY id'), before)
        self.assertFalse(self.w.cancels)
