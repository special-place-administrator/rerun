import json
import os
import tempfile
import unittest
from unittest.mock import Mock

import acceptance
import store


class Recovery(unittest.TestCase):
    def exercise(self, after, verdict='ACCEPTED: verified'):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        path = os.path.join(directory, 'ledger.db')
        rpc = Mock(side_effect=[dict(runId='run-a'), dict(runId='run-a', agentId='a', status='done', output=verdict, inputTokens=13, outputTokens=4)])
        comments, closes, attempts = [], [], []
        unreadable = [True]
        def gh(args):
            if args[0] == 'api':
                self.assertEqual(args[1:], ['--paginate', '--slurp', 'repos/fixture/repo/issues/5/events?per_page=100'])
                return json.dumps([[{'event':'closed'}, {'event':'reopened'}]] if after == 'reopen' else [[]])
            if args[:2] == ['issue', 'view']:
                if after == 'deleted':
                    comments.clear()
                if after == 'edited' and comments:
                    comments[0]['body'] = 'edited by owner'
                if after == 'partial' and unreadable:
                    unreadable.pop()
                    return json.dumps(dict(number=5, comments=[dict(author=dict(login='fixture'))], state='OPEN'))
                if after in ('redacted', 'unknown-author') and unreadable:
                    unreadable.pop()
                    item = dict(comments[0], body='') if after == 'redacted' else dict(comments[0], author={'login':'unknown'})
                    return json.dumps(dict(number=5, comments=[item], state='OPEN'))
                if after == 'read' and unreadable:
                    unreadable.pop()
                    return 'null'
                return json.dumps(dict(number=int(args[2]), comments=comments, state='CLOSED' if closes and after != 'reopen' else 'OPEN', body=''))
            attempts.append(args)
            if len(attempts) == 1 and after == 'before':
                raise TimeoutError()
            for flag in ('--comment', '--body'):
                if flag in args:
                    comments.append(dict(author=dict(login='moldwright-factory[bot]'), body=args[args.index(flag) + 1]))
            if len(attempts) == 1 and after in ('comment', 'partial', 'redacted', 'unknown-author', 'edited', 'deleted'):
                raise TimeoutError()
            if args[1] == 'close':
                closes.append(args[2])
            if len(attempts) == 1:
                raise TimeoutError()
            return ''
        def station(st):
            s = acceptance.Station(dict(repo='fixture/repo'), st, rpc, gh, lambda: 0, lambda *_: None)
            s.open_children = lambda n: []
            return s
        st = store.Store(path)
        try:
            s = station(st)
            s.send(5, dict(number=5, title='fixture'), [], ('a', 1), {})
            with self.assertRaises(TimeoutError):
                s.once(2, [])
            first = tuple(st.db.execute('SELECT status,tokens_in,tokens_out,ended_at FROM fires').fetchone())
            self.assertEqual(first[:3], ('done', 13, 4))
        finally:
            st.close()
        st = store.Store(path)
        try:
            s = station(st)
            s.once(3, [])
            if after in ('before', 'edited', 'deleted'):
                s.once(4, [])
                self.assertEqual(st.get_all('accept:5')['state'], 'running')
                self.assertEqual((len(attempts), closes), (1, []))
                self.assertEqual([c['body'] for c in comments], ['edited by owner'] if after == 'edited' else [])
                self.assertEqual(first, tuple(st.db.execute('SELECT status,tokens_in,tokens_out,ended_at FROM fires').fetchone()))
                return
            if after == 'reopen':
                s.once(4, [])
                self.assertEqual((len(comments), len(closes), len(attempts)), (1, 1, 1))
                self.assertEqual(st.get_all('accept:5')['state'], 'running')
                self.assertEqual(first, tuple(st.db.execute('SELECT status,tokens_in,tokens_out,ended_at FROM fires').fetchone()))
                self.assertEqual(rpc.call_count, 2)
                return
            if after in ('read', 'partial', 'redacted', 'unknown-author'):
                self.assertEqual(st.get_all('accept:5')['state'], 'running')
                self.assertEqual(len(attempts), 1)
            s.once(4, [])
            gaps = verdict.startswith('GAPS:')
            self.assertEqual(st.get_all('accept:5')['state'], 'gaps' if gaps else 'accepted')
            self.assertEqual(closes, [] if gaps else ['5'])
            self.assertEqual(len(comments), 1)
            self.assertEqual(first, tuple(st.db.execute('SELECT status,tokens_in,tokens_out,ended_at FROM fires').fetchone()))
            self.assertEqual([c.args[0] for c in rpc.call_args_list], ['send_message', 'get_run'])
        finally:
            st.close()

    def test_close_failure_before_or_after_remote_commit(self):
        for window in ('before', 'comment', 'after', 'read', 'partial', 'redacted', 'unknown-author', 'reopen'):
            with self.subTest(window=window):
                self.exercise(window)

    def test_gap_comment_ack_lost(self):
        self.exercise('after', 'GAPS: #6')

    def test_owner_edit_or_deletion_is_not_undone(self):
        for action in ('edited', 'deleted'):
            for verdict in ('ACCEPTED: verified', 'GAPS: #6'):
                with self.subTest(action=action, verdict=verdict):
                    self.exercise(action, verdict)

    def test_unacknowledged_acceptance_keeps_one_seat(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        path = os.path.join(directory, 'ledger.db')
        rpc = Mock(side_effect=TimeoutError())
        gh = Mock()
        for first in (True, False):
            st = store.Store(path)
            try:
                s = acceptance.Station(dict(repo='fixture/repo'), st, rpc, gh, lambda: 999999, lambda *_: None)
                if first:
                    s.send(5, dict(number=5, title='fixture'), [], ('a', 1), {})
                s.once(2, [])
                s.owner_stop(lambda *_: None)
                self.assertEqual(s.running(), [('a', 1)])
                self.assertEqual(len(st.pending()), 1)
            finally:
                st.close()
        gh.assert_not_called()
        self.assertEqual(rpc.call_count, 1)
