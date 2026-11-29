from ghclient import GhError


def created_activity(ref, sha):
    return {'id': 31, 'ref': ref, 'before': '0' * 40, 'after': sha, 'activity_type': 'branch_creation',
            'actor': {'id': 21, 'login': 'moldwright-factory[bot]'}}


class Effects:
    def __init__(self, repo, base, sha, tree):
        self.repo, self.sha, self.tree = repo, sha, tree
        self.activity = []
        self.refs = {'refs/heads/dev':base}
        self.pr, self.statuses, self.writes = None, [], []

    def get(self, path):
        if path == '/git/commits/' + self.sha:
            return {'sha':self.sha, 'tree':{'sha':self.tree}}
        if path.startswith('/activity?'):
            return list(self.activity)
        if path.startswith('/git/matching-refs/heads/'):
            prefix = 'refs/' + path.removeprefix('/git/matching-refs/')
            return [{'ref':ref} for ref in self.refs if ref.startswith(prefix)]
        if path.startswith('/git/ref/heads/'):
            ref = 'refs/heads/' + path.removeprefix('/git/ref/heads/')
            if ref not in self.refs:
                raise GhError('absent fixture ref', 404)
            return {'ref':ref, 'object':{'type':'commit','sha':self.refs[ref]}}
        if path.startswith('/pulls?'):
            return [self.pr] if self.pr else []
        if path == '/pulls/7':
            return self.pr
        if path == '/commits/' + self.sha + '/statuses?per_page=100':
            return list(self.statuses)
        raise AssertionError(path)

    def req(self, method, path, body):
        assert method == 'POST'
        self.writes.append(path)
        if path == '/git/refs':
            self.activity.insert(0, created_activity(body['ref'], body['sha']))
            assert body['ref'] not in self.refs and body['sha'] == self.sha
            self.refs[body['ref']] = self.sha
        elif path == '/pulls':
            assert self.pr is None
            side = {'repo':{'full_name':self.repo}}
            self.pr = dict(number=7, id=55, user={'login':'moldwright-factory[bot]', 'id':21}, state='open', draft=False, body=body['body'], title=body['title'],
                           base=dict(side, ref=body['base'], sha=self.refs['refs/heads/' + body['base']]), head=dict(side, ref=body['head'], sha=self.refs['refs/heads/' + body['head']]))
        elif path == '/statuses/' + self.sha:
            self.statuses.insert(0, dict(body, id=41, creator={'login':'moldwright-factory[bot]', 'id':21}))
        else:
            raise AssertionError(path)

    def report(self, st, chunk):
        row, = st.db.execute('SELECT dispatch_key FROM fires WHERE chunk=?', (chunk,))
        return 'FACTORY-OUTPUT %s %s %s' % (row[0], chunk, self.sha)
