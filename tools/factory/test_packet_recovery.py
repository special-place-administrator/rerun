import os
import tempfile
import unittest
from contextlib import closing
from unittest.mock import patch

import repo_events
import runner_loop as R
import store
from test_runner_loop import FakeEngine, T0


class PacketRecovery(unittest.TestCase):
    def exercise(self, custom, number: float=1):
        path = os.path.join(self.enterContext(tempfile.TemporaryDirectory()), 'ledger.db')
        eng = FakeEngine()
        entry = dict(stage='wake-jez', slug='factory-wake', agent='a')
        def runner(st):
            return R.Runner(eng, st, dict(triggers=[entry]), {'a/factory-wake': 'fixture'}, clock=lambda: T0)
        self.enterContext(patch.object(store, 'now', return_value=R.iso(T0)))
        with closing(store.Store(path)) as st:
            event, = repo_events.wakes(st, None, [dict(branch='dev', ci='RED', sha='original')], [], [])
            packet = {'custom': ['request', number]} if custom else event['payload']
            st.enqueue(event['job'], event['stage'], '', packet)
            send = eng.fire_trigger
            def lose(*args):
                send(*args)
                raise R.E.EngineError('ack unavailable')
            with patch.object(eng, 'fire_trigger', side_effect=lose):
                runner(st).start_queued()
            self.assertEqual(len(st.pending()), 1)
        with closing(store.Store(path)) as st:
            r = runner(st)
            original = eng.fires[0]
            eng.runs['run1'].update(status='done', inputTokens=7, outputTokens=3)
            eng.fires[0] = (original[0], dict(original[1], sha='different'))
            r.resolve_pending()
            self.assertEqual(len(st.pending()), 1)
            eng.fires[0] = ((original[0], dict(original[1], custom=['request', int(number)])) if custom else original)
            r.resolve_pending()
            for row in st.running():
                r.check(row)
            self.assertEqual(list(map(tuple, st.db.execute('SELECT run_id,status,tokens_in,tokens_out FROM fires'))),
                             [('run1', 'done', 7, 3)])
            self.assertEqual(len(eng.fires), 1)

    def test_exact_producer_packet_survives_reopen(self):
        self.exercise(False)

    def test_exact_custom_packet_survives_reopen(self):
        self.exercise(True, 1.0)
