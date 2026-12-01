from unittest.mock import patch
from publication_fixture import Effects

import runner_loop as R
from test_batch_run import Batch
from test_runner_loop import T0


class ChunkProof(Batch):
    def configured(self, expire, stale=False):
        st = self.r.st
        st.set_many('j', dict(repo_url='https://github.com/fixture/repo', title='fixture', base='a'*40, base_branch='dev').items())
        for chunk in 'AB':
            st.add_ready('j', chunk, paths=[chunk + '.py'])
            st.set('j', 'test:' + chunk, 'python ' + chunk + '.py')
            st.set('j', 'patch:' + chunk, 'old' if stale else 'fixture')
        rid = self.r.fire_batch(st.ready_list())
        effects = Effects('fixture/repo', 'a'*40, 'b'*40, 'c'*40)
        self.r.issues = effects
        self.eng.runs[rid].update(status='done', inputTokens=17, outputTokens=2, finalOutput=effects.report(st, 'A'))
        def read(path):
            if path.endswith('chunk/j-B'):
                return []
            if '/git/matching-refs/' in path:
                return [{'ref': 'refs/heads/chunk/j-A', 'object': {'sha': 'b'*40}}]
            self.assertTrue(path.endswith('/compare/' + 'a'*40 + '...' + 'b'*40))
            return dict(base_commit={'sha':'a'*40}, merge_base_commit={'sha':'a'*40}, commits=[{'sha':'b'*40, 'commit': {'committer': {'date': '2099-01-01T00:00:00Z'}}}], files=[{'filename': 'A.py'}])
        gh = R.GH.Client('https://api.invalid', 'fixture/repo')
        prefix = 'https://api.invalid/repos/fixture/repo/'
        def response(method, url, body=None, **kw):
            self.assertEqual(method, 'GET')
            self.assertTrue(url.startswith(prefix), url)
            if kw.get('raw'):
                self.assertEqual(url, prefix + 'compare/' + 'a'*40 + '...' + 'b'*40)
                return 'fixture', None
            return read('/' + url[len(prefix):]), None
        self.enterContext(patch.object(gh, '_open', side_effect=response))
        self.r.evidence = lambda f: R.stage_evidence(gh, st, f)
        self.r.pr_by_head = lambda _: None
        gate = self.enterContext(patch.object(self.r, 'run_gate', return_value='success'))
        checkout = self.enterContext(patch.object(R.CO, 'Checkout'))
        checkout.return_value.tree.return_value = effects.tree
        apply = self.enterContext(patch.object(R.AP, 'apply', return_value='applied'))
        self.enterContext(patch.object(R.TR, 'run', return_value={'verdict': 'ok'}))
        if expire:
            self.r.clock = lambda: T0 + 5000
            self.r.sweep_leases()
        else:
            self.r.tick()
        rows = st.db.execute('SELECT chunk,status,tokens_in,tokens_out FROM fires ORDER BY id')
        if stale:
            self.assertEqual(list(map(tuple, rows)), [(c, 'running', 0, 0) for c in 'AB'])
            apply.assert_not_called()
            self.assertEqual(effects.writes, [])
            gate.assert_not_called()
            self.assertNotIn('receipt:A', st.get_all('j'))
            return
        self.assertEqual(list(map(tuple, rows)), [('A', 'done', 17, 2), ('B', 'running', 0, 0)])
        self.assertIn('receipt:A', st.get_all('j'))
        self.assertNotIn('receipt:B', st.get_all('j'))
        self.assertNotIn('published:B', st.get_all('j'))
        self.assertEqual(effects.writes, ['/git/refs', '/pulls', '/statuses/' + effects.sha])
        self.assertEqual([c.args[-1] for c in apply.call_args_list], [['A.py']])
        self.assertEqual(gate.call_count, 2)
        self.assertEqual(st.queued(), [])
        self.assertEqual(st.get_ready('j', 'B')['attempts'], 0)
        self.assertIn('B', [l['chunk'] for l in st.open_leases()])
        self.assertEqual(len(self.eng.fires), 1)

    def test_stale_patch_on_tick(self):
        self.configured(False, stale=True)

    def test_stale_patch_on_expiry(self):
        self.configured(True, stale=True)

    def test_normal_tick_checks_the_chunk_before_effects(self):
        self.configured(False)

    def test_expiry_checks_the_chunk_before_effects(self):
        self.configured(True)

    def test_unreadable_evidence_or_a_different_repo_holds_the_chunk(self):
        st = self.r.st
        st.set_many('j', dict(repo_url='https://github.com/fixture/repo', title='fixture', base='base', base_branch='dev',
                              **{'test:A': 'python A.py'}).items())
        st.add_ready('j', 'A', paths=['A.py'])
        fire = dict(stage='build', job='j', chunk='A', intent_at=R.iso(T0))
        client = R.GH.Client('https://api.invalid', 'fixture/repo')
        with patch.object(client, '_open', return_value=(None, None)) as read:
            self.assertEqual(R.stage_evidence(client, st, fire)[0], 'NONE')
            read.assert_called_once()
            read.reset_mock()
            st.set('j', 'repo_url', 'https://github.com/fixture/other')
            self.assertEqual(R.stage_evidence(client, st, fire)[0], 'NONE')
            read.assert_not_called()

    def test_missing_metadata_or_unknown_usage_is_not_success(self):
        st = self.r.st
        st.add_ready('j', 'A', paths=['A.py'])
        rid = self.r.fire_batch(st.ready_list())
        self.eng.runs[rid].update(status='done', inputTokens=0, outputTokens=0)
        with patch.object(self.r, 'finish_build') as publish:
            self.r.tick()
            self.assertEqual(len(st.running()), 1)
            publish.assert_not_called()
            self.r.evidence = lambda f: ('OK', f['chunk'])
            for unknown in (None, False, -1):
                self.eng.runs[rid]['outputTokens'] = unknown
                self.r.tick()
                self.assertEqual(len(st.running()), 1)
                publish.assert_not_called()
            self.eng.runs[rid]['outputTokens'] = 0
            self.r.tick()
            self.assertFalse(st.running())
            publish.assert_called_once()
