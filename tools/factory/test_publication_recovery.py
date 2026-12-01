import json
import os
import subprocess
import sys
import unittest

import gate as G
import review_fixture as RF
from publication_fixture import created_activity
from testrun import run as isolated_done_test
from pathlib import Path
from unittest.mock import patch

import runner_loop as R
from test_batch_run import Batch
from test_runner_loop import T0


class Repository:
    repo = 'special-place-ai-heaven/example'
    @property
    def branch(self):
        return self.pulls[0]['head']['ref']

    def __init__(self, root):
        self.root = root
        self.writes, self.statuses, self.pulls = [], [], []
        self.activity = []
        self.lose: str | None = None
        self.git('init', '-q', '-b', 'dev')
        for c in 'AB':
            (root / (c + '.py')).write_text('raise SystemExit(1)\n')
        self.git('add', '.')
        self.git('commit', '-qm', 'fixture base')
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
            prefix = 'refs/' + path.removeprefix('/git/matching-refs/')
            return [{'ref':ref, 'object':{'type':'commit', 'sha':self.git('rev-parse', ref)}}
                    for ref in self.git('for-each-ref', '--format=%(refname)').splitlines() if ref.startswith(prefix)]
        if path.startswith('/compare/'):
            head = path.split('...')[1]
            base = path.removeprefix('/compare/').split('...')[0]
            if base != self.base or head not in self.heads.values():
                common = self.git('merge-base', base, head)
                return dict(status='ahead' if common == base else 'diverged', base_commit={'sha':base},
                            merge_base_commit={'sha':common}, commits=[{'sha':head}])
            chunk = next(c for c, h in self.heads.items() if h == head)
            return dict(base_commit={'sha':self.base}, merge_base_commit={'sha':self.base}, commits=[{'sha':head, 'commit':{'committer':{'date':'2099-01-01T00:00:00Z'}}}], files=[{'filename':chunk + '.py'}])
        if path.startswith('/git/commits/'):
            sha = path.split('/')[-1]
            return {'sha':sha, 'tree':{'sha':self.git('rev-parse', sha + '^{tree}')}}
        if path.startswith('/activity?'):
            return list(self.activity)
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
            self.activity.insert(0, created_activity(body['ref'], body['sha']))
            self.git('update-ref', body['ref'], body['sha'], '0' * 40)
        elif path == '/pulls':
            side = {'repo':{'full_name':self.repo}}
            self.pulls.append(dict(id=15, number=7, user={'login':'moldwright-factory[bot]', 'id':21}, state='open', draft=False, body=body['body'], title=body['title'],
                                   head=dict(side, ref=body['head'], sha=self.git('rev-parse', body['head'])), base=dict(side, ref=body['base'], sha=self.git('rev-parse', body['base']))))
        elif path == '/statuses/' + self.heads['A']:
            self.statuses.insert(0, dict(body, id=41, creator={'login':'moldwright-factory[bot]', 'id':21}))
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
        st.set_many('71', dict(base=self.repo.base, repo_url='https://github.com/' + self.repo.repo, title='fixture', base_branch='dev').items())
        for c in 'AB':
            st.set('71', 'test:' + c, 'python3 ' + c + '.py')
            st.add_ready('71', c, paths=[c + '.py'])
        self.rid = self.r.fire_batch(st.ready_list())
        self.key = st.running()[0]['dispatch_key']
        self.terminal = self.eng.runs[self.rid]
        self.terminal.update(status='done', inputTokens=17, outputTokens=2, finalOutput='\n'.join(self.line(c) for c in 'AB'))
        checkout = R.CO.Checkout
        self.enterContext(patch.object(R.CO, 'Checkout', side_effect=lambda path, url, base: checkout(path, str(root), base) if url == 'https://github.com/' + self.repo.repo else self.fail(url)))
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

    def settled(self, evaluations=2):
        sha = self.repo.heads['A']
        self.assertEqual(self.repo.writes, ['/git/refs', '/pulls', '/statuses/' + sha])
        self.assertEqual(self.gates, [sha] * evaluations)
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

    def gate_transport(self):
        head = self.repo.heads['A']
        check = dict(id=61, name='checks', status='in_progress', conclusion=None, html_url='fixture/actions/runs/6/job/61')
        comments = []
        issue = {'body': '## Chunks\n- [ ] A. fixture | builder: code | test: factory A.py | done-test: python3 A.py | paths: A.py | max-lines: 30 | depends on: -'}
        root = Path(self.d.name)
        gh = root / 'gh'
        gh.write_text(f'#!{sys.executable}\nimport json, pathlib, sys\n'
                      'responses = json.loads(pathlib.Path(__file__).with_suffix(".json").read_text())\n'
                      'print(responses[" ".join(sys.argv[1:])])\n')
        gh.chmod(0o755)
        self.enterContext(patch.dict(os.environ, dict(PATH=str(root) + os.pathsep + os.defpath, FACTORY_GH=str(gh),
            FACTORY_DATA_DIR=str(root), FACTORY_WORK=str(root / 'work'),
            FACTORY_REVIEWER_IDS=json.dumps(RF.IDS)), clear=True))

        def snapshot():
            repo = 'repos/' + self.repo.repo
            rows = {'/pulls/7/files': [dict(filename='A.py', status='modified', additions=1, deletions=1)],
                    '/pulls/7/commits': [{'sha': head}], '/issues/7/comments': comments}
            answers = {'api --paginate --jq .[] ' + repo + path + '?per_page=100': '\n'.join(map(json.dumps, data))
                       for path, data in rows.items()}
            answers.update({'api ' + repo + '/pulls/7': json.dumps(self.repo.pulls[0]),
                            'api ' + repo + '/issues/71': json.dumps(issue),
                            'api --paginate --jq .check_runs[] ' + repo + '/commits/' + head + '/check-runs?per_page=100': json.dumps(check),
                            'api ' + repo + ' --jq .default_branch': 'dev',
                            'run view 6 -R ' + self.repo.repo + ' --log --job 61': 'OK'})
            for ref in ('dev', self.repo.base):
                answers['api -i -H Accept: application/vnd.github.raw+json ' + repo + '/contents/tools/factory/roster.json?ref=' + ref] = 'HTTP/2 404\n\n'
            gh.with_suffix('.json').write_text(json.dumps(answers))

        def evaluate(op):
            snapshot()
            self.gates.append(op['sha'])
            return R.Runner.run_gate(self.r, op)

        return evaluate, check, comments

    def test_standalone_and_runner_require_the_same_journal_receipt(self):
        with patch.object(self.r, 'run_gate', return_value=None):
            self.r.tick()
        op = R.PUB.load(self.r.st.get_all('71')[R.PUB.KEY])
        evaluate, check, comments = self.gate_transport()
        check.update(status='completed', conclusion='success')
        comments.extend([RF.comment('LINUS', op['sha']), RF.comment('BRUCE', op['sha'], 1)])
        for label, receipt, expected in [('valid', op['test'], True), ('conflicting', dict(op['test'], base=0), False)]:
            with self.subTest(receipt=label):
                self.r.st.set('71', 'receipt:A', json.dumps(receipt))
                runner = evaluate(op)
                standalone = subprocess.run([sys.executable, '-I', G.__file__, op['repo'], str(op['number'])],
                                            env=dict(os.environ, FACTORY_PUBLICATION_DB=self.r.st.path),
                                            capture_output=True, text=True, check=False)
                print(f'{label}: Runner={runner!r} standalone={standalone.returncode}\n{standalone.stdout}', flush=True)
                self.assertEqual((runner == 'success', standalone.returncode == 0), (expected, expected), standalone.stdout)
                if expected:
                    self.assertIn('FAIL_BEFORE PASS', standalone.stdout)
                else:
                    self.assertIn('receipt', standalone.stdout)

    def test_isolated_publication_through_real_gate(self):
        self.test_command.side_effect = isolated_done_test
        self.publication_through_gate()

    @unittest.skipUnless(os.path.isfile('/usr/bin/bwrap'), 'requires Bubblewrap for a real read-only bind mount')
    def test_standalone_reader_on_ledger_only_mount(self):
        self.check_reader_boundary(mounted=True)

    @unittest.skipIf(os.geteuid() == 0, 'ordinary-user file permissions required')
    def test_standalone_reader_with_read_only_permissions(self):
        self.check_reader_boundary(mounted=False)

    def check_reader_boundary(self, mounted):
        root = Path(self.d.name)
        private, ledger = root / 'private', root / 'ledger'
        private.mkdir()
        ledger.mkdir()
        db = ledger / 'ledger.db'
        token = private / 'trigger-tokens.json'
        R.T.save_tokens(str(token), {'fixture':'synthetic'})
        self.assertEqual(R.T.load_tokens(token), {'fixture':'synthetic'})
        old = Path(self.r.st.path)
        self.r.st.close()
        old.rename(db)
        self.r.cfg['store_file'] = str(db)
        self.r.st = R.S.Store(str(db), lock_path=str(private / 'ledger.db.lock'))
        with patch.object(self.r, 'run_gate', return_value=None):
            self.r.tick()
        op = R.PUB.load(self.r.st.get_all('71')[R.PUB.KEY])
        evaluate, check, comments = self.gate_transport()
        check.update(status='completed', conclusion='success')
        comments.extend([RF.comment('LINUS', op['sha']), RF.comment('BRUCE', op['sha'], 1)])
        self.assertEqual(evaluate(op), 'success')
        self.r.st.db.execute("DELETE FROM kv WHERE job='71' AND k='receipt:A'")
        self.assertEqual(self.r.st.db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0], 0)
        self.assertEqual({p.name for p in ledger.iterdir()}, {'ledger.db', 'ledger.db-wal', 'ledger.db-shm'})
        gh = root / 'gh'
        if mounted:
            gh.write_text(gh.read_text().replace(sys.executable, '/usr/bin/python3', 1))
            prefix = ['/usr/bin/bwrap', '--unshare-all', '--uid', '10001', '--gid', '10001', '--die-with-parent', '--cap-drop', 'ALL']
            for system in ('/usr', '/bin', '/lib', '/lib64'):
                if os.path.isdir(system):
                    prefix += ['--ro-bind', system, system]
            prefix += ['--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--ro-bind', str(Path(G.__file__).parent), '/app',
                       '--ro-bind', str(ledger), '/state/ledger', '--ro-bind', str(gh), '/fixture/gh',
                       '--ro-bind', str(gh.with_suffix('.json')), '/fixture/gh.json', '--chdir', '/tmp', '--']
            python, script, path, secret, transport, uid = '/usr/bin/python3', '/app/gate.py', '/state/ledger/ledger.db', '/state/trigger-tokens.json', '/fixture/gh', 10001
        else:
            prefix = []
            python, script, path, secret, transport, uid = sys.executable, G.__file__, str(db), str(token), str(gh), os.geteuid()
            private.chmod(0)
            ledger.chmod(0o500)
            for member in ledger.iterdir():
                member.chmod(0o400)
        probe = '''import errno, os, sys
python, gate, db, token, uid, repo, number = sys.argv[1:]
assert os.geteuid() == int(uid)
for name, flags in [(token, os.O_RDONLY), (os.path.join(os.path.dirname(db), 'trigger-tokens.json'), os.O_RDONLY), (db, os.O_RDWR)]:
    try:
        fd = os.open(name, flags)
    except OSError as e:
        assert e.errno in ((errno.EACCES, errno.ENOENT) if flags == os.O_RDONLY else (errno.EACCES, errno.EROFS)), e
    else:
        os.close(fd)
        raise AssertionError('reader unexpectedly opened ' + name)
print('uid=' + uid + ' token opens denied; writable DB open denied', flush=True)
os.execv(python, [python, '-I', gate, repo, number])'''
        env = dict(PATH=os.defpath, HOME='/tmp', FACTORY_GH=transport, FACTORY_PUBLICATION_DB=path, FACTORY_REVIEWER_IDS=json.dumps(RF.IDS))
        env['FACTORY_WORK'] = '/tmp/gate-work' if mounted else str(root / 'gate-work')
        try:
            for label, receipt, expected in [('missing', None, 1), ('new WAL commit', op['test'], 0), ('conflict', dict(op['test'], base=0), 1)]:
                if receipt is not None:
                    self.r.st.set('71', 'receipt:A', json.dumps(receipt))
                    self.assertGreater((ledger / 'ledger.db-wal').stat().st_size, 0)
                run = subprocess.run([*prefix, python, '-I', '-c', probe, python, script, path, secret, str(uid), op['repo'], str(op['number'])],
                                     env=env, capture_output=True, text=True, timeout=60)
                print(f'mount={mounted} {label}: {run.stdout}', flush=True)
                self.assertEqual(run.returncode, expected, run.stdout + run.stderr)
                self.assertIn('token opens denied; writable DB open denied', run.stdout)
                self.assertIn('FAIL_BEFORE PASS' if expected == 0 else 'receipt', run.stdout)
        finally:
            if not mounted:
                private.chmod(0o700)
                ledger.chmod(0o700)
                for member in ledger.iterdir():
                    member.chmod(0o600)

    def test_recorded_publication_through_real_gate_with_fixture_test_result(self):
        self.publication_through_gate()

    def publication_through_gate(self):
        head = self.repo.heads['A']
        evaluate, check, comments = self.gate_transport()
        with patch.object(self.r, 'run_gate', evaluate):
            self.r.tick()
            self.assertEqual(self.repo.writes, ['/git/refs', '/pulls'])
            self.reopen()
            self.r.run_gate = evaluate
            check.update(status='completed', conclusion='success')
            self.r.tick()
            self.assertEqual(self.states(), [(c, 'running', 0, 0) for c in 'AB'])
            self.assertEqual(self.repo.writes, ['/git/refs', '/pulls'])
            comments.extend([RF.comment('LINUS', head), RF.comment('BRUCE', head, 1)])
            self.r.tick()
            self.r.tick()
            self.settled(evaluations=4)
            kv = self.r.st.get_all('71')
            self.assertEqual(json.loads(kv['receipt:A']), {'verdict':'ok', 'base':1, 'head':0})
            self.assertIn(self.repo.heads['B'], [v for k,v in kv.items() if k.startswith('publication-deferred:')])
            self.repo.pulls[0].update(state='closed', merged=True, merged_at='2099-01-01T00:00:00Z', merge_commit_sha=head)
            self.repo.git('checkout', '-q', 'dev')
            self.repo.git('merge', '--ff-only', head)
            self.repo.git('commit', '--allow-empty', '-qm', 'later change on target')
            self.r.see_merges()
            for chunk, expected in [('A', 'merged'), ('B', 'running')]:
                row = self.r.st.get_ready('71', chunk)
                assert row is not None
                self.assertEqual(row['state'], expected)

    def test_receipt_reader_checks_the_original_fire_and_current_pr(self):
        with patch.object(self.r, 'run_gate', return_value=None):
            self.r.tick()
        op = R.PUB.load(self.r.st.get_all('71')[R.PUB.KEY])
        p = self.repo.pulls[0]
        with patch.dict(os.environ, FACTORY_PUBLICATION_DB=self.r.st.path):
            self.assertEqual(G.publication_receipt(op['repo'], 7, p), op)
            for row, field, value in [(p, 'id', 55), (p, 'draft', True), (p, 'state', 'closed'), (p, 'title', 'other'),
                                      (p, 'body', p['body'] + '\n'), (p['base'], 'ref', 'other'), (p['base'], 'sha', op['sha']),
                                      (p['head'], 'sha', op['base']), (p['head']['repo'], 'full_name', 'other/repo'),
                                      (p['user'], 'id', 45)]:
                with self.subTest(field=field, value=value), patch.dict(row, {field: value}), self.assertRaises(G.NoAnswer):
                    G.publication_receipt(op['repo'], 7, p)
            changed = dict(op, fire=dict(op['fire'], run_id='other-run'))
            R.PUB.store(self.r.st, changed)
            with self.assertRaisesRegex(G.NoAnswer, 'fire'):
                G.publication_receipt(op['repo'], 7, p)

    def test_matching_records_still_need_isolated_exit_codes(self):
        with patch.object(self.r, 'run_gate', return_value=None):
            self.r.tick()
        op = R.PUB.load(self.r.st.get_all('71')[R.PUB.KEY])
        p = self.repo.pulls[0]
        for change in ({'base': 0}, {'base': 126}, {'base': -1}, {'head': False}, {'head': 1}, {'verdict': 'fails_on_head'}):
            with self.subTest(change=change), patch.dict(os.environ, FACTORY_PUBLICATION_DB=self.r.st.path):
                op['test'] = dict(verdict='ok', base=1, head=0) | change
                p['body'] = op['body'] = R.PB.handoff(op)
                R.PUB.store(self.r.st, op)
                self.r.st.set('71', 'receipt:A', json.dumps(op['test']))
                with self.assertRaisesRegex(G.NoAnswer, 'done-test'):
                    G.publication_receipt(op['repo'], 7, p)

    def test_settlement_requires_current_open_evidence(self):
        with patch.object(self.r.st, 'close_fire', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.r.tick()
        self.reopen()
        op = R.PUB.load(self.r.st.get_all('71')[R.PUB.KEY])
        self.assertEqual(op['phase'], 'gated')
        p = self.repo.pulls[0]
        status = self.repo.statuses[0]
        for row, field, value in [(p, 'state', 'closed'), (p, 'draft', True), (p['base'], 'sha', self.repo.heads['B']),
                                  (status, 'id', 42), (status, 'state', 'failure'), (self.repo.activity[0], 'id', 32)]:
            original = row[field]
            row[field] = value
            self.r.tick()
            self.assertEqual(self.states(), [(c, 'running', 0, 0) for c in 'AB'])
            row[field] = original
        for ref, original in [('dev', self.repo.base), (self.repo.branch, self.repo.heads['A'])]:
            self.repo.git('update-ref', 'refs/heads/' + ref, self.repo.heads['B'])
            self.r.tick()
            self.assertEqual(self.states(), [(c, 'running', 0, 0) for c in 'AB'])
            self.repo.git('update-ref', 'refs/heads/' + ref, original)
        self.r.tick()
        self.settled(evaluations=3)

    def test_changed_base_holds_before_status(self):
        with patch.object(self.r, 'run_gate', return_value=None):
            self.r.tick()
        self.reopen()
        self.repo.git('update-ref', 'refs/heads/dev', self.repo.heads['B'])
        self.repo.pulls[0]['base']['sha'] = self.repo.heads['B']
        self.r.tick()
        self.assertEqual(self.repo.writes, ['/git/refs', '/pulls'])
        self.assertEqual(self.states(), [(c, 'running', 0, 0) for c in 'AB'])
        self.assertEqual(len(self.eng.fires), 1)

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

    def test_reference_needs_attributable_creation(self):
        self.repo.lose = '/git/refs'
        self.r.tick()
        actor = self.repo.activity[0]['actor']
        self.repo.activity[0]['actor'] = RF.author('LINUS', 'now')['user']
        self.reopen()
        self.r.tick()
        self.assertEqual(self.repo.writes, ['/git/refs'])
        self.assertEqual(self.states(), [(c, 'running', 0, 0) for c in 'AB'])
        self.repo.activity[0]['actor'] = actor
        self.r.tick()
        self.settled()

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
        self.terminal['output'] = self.line('A')
        for output in [None, '', self.line('A') + '\n' + self.line('A'), self.line('A').replace(self.key, 'different'), self.line('A').replace(self.repo.heads['A'], self.repo.heads['B'])]:
            self.terminal['finalOutput'] = output
            self.r.clock = lambda:T0 + 5000
            self.r.tick()
            self.r.sweep_leases()
            self.assertEqual(self.repo.writes, [])
            self.assertEqual(self.states(), [(c,'running',0,0) for c in 'AB'])
        self.terminal['finalOutput'] = self.line('A')
        self.r.sweep_leases()
        self.settled()

    def test_merge_requires_the_recorded_target_tree_and_pr(self):
        self.r.tick()
        self.settled()
        p = self.repo.pulls[0]
        p.update(state='closed', merged=True, merged_at='2099-01-01T00:00:00Z', merge_commit_sha=self.repo.heads['A'])
        self.repo.git('update-ref', 'refs/heads/dev', self.repo.heads['A'])
        for box, key, wrong in [(p['base'],'ref','other'), (p,'id',16), (p['head'],'sha',self.repo.heads['B']), (p,'merge_commit_sha',self.repo.heads['B'])]:
            old, box[key] = box[key], wrong
            self.r.see_merges()
            self.assertEqual(self.r.st.get_ready('71','A')['state'], 'running')
            box[key] = old
        self.r.see_merges()
        self.assertEqual(self.r.st.get_ready('71','A')['state'], 'merged')
        self.assertEqual(self.r.st.get_ready('71','B')['state'], 'running')
