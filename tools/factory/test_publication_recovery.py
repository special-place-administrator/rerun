import subprocess
from pathlib import Path
from unittest.mock import patch

import runner_loop as R
from test_batch_run import Batch
from test_runner_loop import T0


class Repository:
    repo = 'fixture/repo'
    branch = 'factory/job-71'

    def __init__(self, root):
        self.root = root
        self.writes, self.statuses, self.pulls = [], [], []
        self.lose = None
        self.git('init', '-q', '-b', 'dev')
        self.git('commit', '--allow-empty', '-qm', 'fixture base')
        self.base = self.git('rev-parse', 'HEAD')
        self.heads = {}
        for chunk in 'AB':
            self.git('checkout', '-qb', 'chunk/71-' + chunk, self.base)
            (root / (chunk + '.py')).write_text('print("fixture")\n')
            self.git('add', chunk + '.py')
            self.git('commit', '-qm', chunk)
            self.heads[chunk] = self.git('rev-parse', 'HEAD')

    def git(self, *args):
        return subprocess.check_output(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', *args], cwd=self.root, text=True).strip()

    def compare_diff(self, base, head):
        return self.git('diff', base, head) + '\n'

    def get(self, path):
        path = path.removeprefix('repos/' + self.repo)
        if path.startswith('/git/matching-refs/heads/'):
            branch = path.removeprefix('/git/matching-refs/heads/')
            return [{'ref':'refs/heads/' + branch, 'object':{'type':'commit', 'sha':self.git('rev-parse', branch)}}]
        if path.startswith('/compare/'):
            head = path.split('...')[1]
            chunk = next(c for c, h in self.heads.items() if h == head)
            return dict(base_commit={'sha':self.base}, merge_base_commit={'sha':self.base}, commits=[{'sha':head, 'commit':{'committer':{'date':'2099-01-01T00:00:00Z'}}}], files=[{'filename':chunk + '.py'}])
        if path.startswith('/git/commits/'):
            sha = path.split('/')[-1]
            return {'sha':sha, 'tree':{'sha':self.git('rev-parse', sha + '^{tree}')}}
        if path.startswith('/git/ref/heads/'):
            ref = 'refs/heads/' + path.removeprefix('/git/ref/heads/')
            if ref not in self.git('for-each-ref', '--format=%(refname)').splitlines():
                raise R.GH.GhError('no fixture ref', 404)
            return {'ref':ref, 'object':{'type':'commit','sha':self.git('rev-parse', ref)}}
        if path.startswith('/pulls?'):
            return self.pulls[:]
        if path == '/pulls/7':
            return self.pulls[0]
        if path == '/commits/' + self.heads['A'] + '/statuses?per_page=100':
            return self.statuses[:]
        raise AssertionError(path)

    def req(self, method, path, body):
        assert method == 'POST'
        self.writes.append(path)
        if path == '/git/refs':
            self.git('update-ref', body['ref'], body['sha'], '0' * 40)
        elif path == '/pulls':
            side = {'repo':{'full_name':self.repo}}
            self.pulls.append(dict(id=15, number=7, user={'login':'moldwright-factory[bot]'}, state='open', body=body['body'],
                                   head=dict(side, ref=body['head'], sha=self.git('rev-parse', body['head'])), base=dict(side, ref=body['base'])))
        elif path == '/statuses/' + self.heads['A']:
            self.statuses.insert(0, dict(body, creator={'login':'moldwright-factory[bot]'}))
        else:
            raise AssertionError(path)
        if self.lose == path:
            self.lose = None
            raise TimeoutError('lost fixture acknowledgement')


class Publication(Batch):
    def setUp(self):
        super().setUp()
        root = Path(self.d.name) / 'fixture'
        root.mkdir()
        self.repo = Repository(root)
        self.gates = []
        self.configure()
        st = self.r.st
        st.set_many('71', dict(base=self.repo.base, repo_url='https://github.com/fixture/repo', title='fixture', base_branch='dev').items())
        for c in 'AB':
            st.set('71', 'test:' + c, 'python3 ' + c + '.py')
            st.add_ready('71', c, paths=[c + '.py'])
        self.rid = self.r.fire_batch(st.ready_list())
        self.key = st.running()[0]['dispatch_key']
        self.terminal = self.eng.runs[self.rid]
        self.terminal.update(status='done', inputTokens=17, outputTokens=2, output='\n'.join(self.line(c) for c in 'AB'))
        checkout = R.CO.Checkout
        self.enterContext(patch.object(R.CO, 'Checkout', side_effect=lambda path, url, base: checkout(path, str(root), base) if url == 'https://github.com/fixture/repo' else self.fail(url)))
        self.test_command = self.enterContext(patch.object(R.TR, 'run', return_value=dict(verdict='ok', base=1, head=0)))

    def configure(self):
        self.r.issues = self.repo
        self.r.evidence = lambda f: R.stage_evidence(self.repo, self.r.st, f)
        self.r.run_gate = lambda op: self.gates.append(op['sha']) or 'success'

    def reopen(self):
        cfg = self.r.cfg
        self.r.st.close()
        self.r = R.build(cfg, self.eng, clock=lambda:T0)
        self.configure()

    def line(self, c):
        return 'FACTORY-OUTPUT %s %s %s' % (self.key, c, self.repo.heads[c])

    def states(self):
        return list(map(tuple, self.r.st.db.execute('SELECT chunk,status,tokens_in,tokens_out FROM fires ORDER BY id')))

    def settled(self):
        sha = self.repo.heads['A']
        self.assertEqual(self.repo.writes, ['/git/refs', '/pulls', '/statuses/' + sha])
        self.assertEqual(self.gates, [sha])
        self.assertEqual(self.repo.git('rev-parse', self.repo.branch), sha)
        self.assertEqual(self.repo.git('rev-parse', self.repo.branch + '^{tree}'), self.repo.git('rev-parse', sha + '^{tree}'))
        self.assertEqual(len(self.eng.fires), 1)
        self.assertEqual(self.states(), [('A','done',17,2), ('B','running',0,0)])
        self.assertEqual(self.test_command.call_count, 1)

    def cut(self, path):
        self.repo.lose = path
        self.r.tick()
        self.assertEqual(self.states(), [(c,'running',0,0) for c in 'AB'])
        self.reopen()
        self.r.tick()
        self.r.tick()
        self.settled()

    def test_lost_ref_ack(self):
        self.cut('/git/refs')

    def test_unavailable_test_is_a_hold_not_a_build_failure(self):
        self.test_command.side_effect = R.Unavailable('offline sandbox unavailable')
        self.r.tick()
        self.reopen()
        self.r.tick()
        self.assertEqual(self.repo.writes, [])
        self.assertEqual(self.states(), [(c,'running',0,0) for c in 'AB'])
        self.assertEqual(len(self.eng.fires), 1)

    def test_lost_pr_ack(self):
        self.cut('/pulls')

    def test_lost_gate_status_ack(self):
        self.cut('/statuses/' + self.repo.heads['A'])

    def test_final_tree_mismatch_holds_before_any_ref_update(self):
        get = self.repo.get
        def read(path):
            row = get(path)
            if path.startswith('/git/commits/'):
                row['tree']['sha'] = '0' * 40
            return row
        with patch.object(self.repo, 'get', side_effect=read):
            self.r.tick()
            self.reopen()
            self.r.tick()
        self.assertEqual(self.states(), [(c,'running',0,0) for c in 'AB'])
        self.assertEqual(self.repo.writes, [])
        self.assertEqual(len(self.eng.fires), 1)

    def test_ambiguous_missing_pr_after_attempt_is_not_a_retry(self):
        self.repo.lose = '/pulls'
        self.r.tick()
        self.repo.pulls.clear()
        self.reopen()
        self.r.tick()
        self.r.tick()
        self.assertEqual(self.repo.writes, ['/git/refs', '/pulls'])
        self.assertEqual(self.states(), [(c,'running',0,0) for c in 'AB'])
        self.assertEqual(len(self.eng.fires), 1)

    def test_cut_after_publication_before_gate(self):
        with patch.object(self.r, 'run_gate', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.r.tick()
        self.reopen()
        self.r.tick()
        self.settled()

    def test_missing_and_later_revision_hold_on_tick_and_expiry(self):
        for output in ['', self.line('A').replace(self.key, 'different'), self.line('A').replace(self.repo.heads['A'], self.repo.heads['B'])]:
            self.terminal['output'] = output
            self.r.clock = lambda:T0 + 5000
            self.r.tick()
            self.r.sweep_leases()
            self.assertEqual(self.repo.writes, [])
            self.assertEqual(self.states(), [(c,'running',0,0) for c in 'AB'])
        self.terminal['output'] = self.line('A')
        self.r.sweep_leases()
        self.settled()

    def test_merge_requires_the_recorded_target_tree_and_pr(self):
        self.r.tick()
        self.settled()
        p = self.repo.pulls[0]
        p.update(state='closed', merged_at='2099-01-01T00:00:00Z', merge_commit_sha=self.repo.heads['A'])
        self.repo.git('update-ref', 'refs/heads/dev', self.repo.heads['A'])
        for box, key, wrong in [(p['base'],'ref','other'), (p,'id',16), (p['head'],'sha',self.repo.heads['B']), (p,'merge_commit_sha',self.repo.heads['B'])]:
            old, box[key] = box[key], wrong
            self.r.see_merges()
            self.assertEqual(self.r.st.get_ready('71','A')['state'], 'running')
            box[key] = old
        self.r.see_merges()
        self.assertEqual(self.r.st.get_ready('71','A')['state'], 'merged')
        self.assertEqual(self.r.st.get_ready('71','B')['state'], 'running')
