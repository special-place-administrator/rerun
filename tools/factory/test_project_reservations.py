import os
from pathlib import Path
from unittest.mock import Mock, patch

import classify
import dispatch as D
from test_lines import Pair


class LostAcknowledgement(Pair):
    def test_project_switch_restart_and_stop_keep_the_three_original_seats(self):
        self.w.issues.clear()
        self.p.issues.clear()
        self.enterContext(patch.dict(os.environ, {'FACTORY_DATA_DIR': self.dir.name}))
        original = self.w.account
        def account(tool, args, **kw):
            result = original(tool, args, **kw)
            if tool == 'send_message':
                raise TimeoutError('ack unavailable')
            return result
        self.w.account = account
        self.start()
        line = self.d.lines['o/r']
        line.resolver.brief = lambda *_: 'fixture'
        line.resolver.send(line, 'problem', {'issue': 91}, ('worker', 1))
        line.acceptance.send(92, dict(number=92, title='fixture'), [], ('acceptor', 1), {})
        line.classifier.send(dict(number=93, title='fixture', body=''), classify.load(), dict(agent='classifier'))
        self.assertEqual(len(self.w.runs), 3)
        self.w.clock += 9000
        self.select('p/q')
        self.tick(2)
        self.assertEqual(self.d.active, 'p/q')
        self.close()
        self.cfg['classify'] = dict(on=True, agent='replacement')
        self.d = self.new()
        marker = Path(self.dir.name) / 'drain'
        marker.touch()
        os.utime(marker, (self.w.clock, self.w.clock))
        self.enterContext(patch.dict(self.answer, control=dict(state='STOPPED', by='tester', at=D.iso(self.w.clock))))
        self.tick(2)
        self.assertEqual(marker.with_name('drain-left').read_text().strip(), '3')
        self.assertCountEqual(self.d.lines['o/r'].ghosts(), [('classifier', None), ('acceptor', '1'), ('worker', 1)])
        self.assertEqual(self.w.rows('SELECT status, run_id FROM fires ORDER BY id'), [('intent', None)] * 3)
        self.assertEqual((len(self.w.sends), len(self.p.sends), self.w.cancels), (3, 0, []))
        self.assertFalse(any(a[0] == 'issue' and a[1] in ('close', 'comment', 'edit') for a in self.w.gh_calls))

    def test_one_receipt_in_two_reopened_projects_stays_reserved(self):
        self.w.issues.clear()
        self.p.issues.clear()
        self.start()
        self.select('p/q')
        self.tick(2)
        for line in self.d.lines.values():
            st = line.store
            fid = st.intent('classify:9', '', 'classify', coworker='A', agent_id='a')
            st.fired(fid, 'r')
            st.set_many('classify:9', [('fire', fid), ('run', 'r')])
        self.close()
        self.d = self.new()
        self.assertEqual(set(self.d.lines), {'o/r', 'p/q'})
        rpc = Mock(return_value=dict(runId='r', agentId='a', status='done'))
        for line in self.d.lines.values():
            with patch.object(line.classifier, 'account', rpc):
                line.classifier.once(False)
                line.classifier.owner_stop(lambda *_: None)
            self.assertEqual(line.drain_left(), 1)
            self.assertEqual(tuple(line.store.db.execute('SELECT status,tokens_in,tokens_out FROM fires').fetchone()), ('running', 0, 0))
        rpc.assert_not_called()
