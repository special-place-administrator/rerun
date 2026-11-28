from ghclient import GhError


class Effects:
    def __init__(self, repo, base, sha, tree):
        self.repo, self.sha, self.tree = repo, sha, tree
        self.refs = {'refs/heads/dev':base}
        self.pr, self.statuses, self.writes = None, [], []

    def get(self, path):
        if path == '/git/commits/' + self.sha:
            return {'sha':self.sha, 'tree':{'sha':self.tree}}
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
            assert body['ref'] not in self.refs and body['sha'] == self.sha
            self.refs[body['ref']] = self.sha
        elif path == '/pulls':
            assert self.pr is None
            side = {'repo':{'full_name':self.repo}}
            self.pr = dict(number=7, id=55, user={'login':'moldwright-factory[bot]'}, state='open', body=body['body'],
                           base=dict(side, ref=body['base']), head=dict(side, ref=body['head'], sha=self.refs['refs/heads/' + body['head']]))
        elif path == '/statuses/' + self.sha:
            self.statuses.insert(0, dict(body, creator={'login':'moldwright-factory[bot]'}))
        else:
            raise AssertionError(path)

    def report(self, st, chunk):
        row, = st.db.execute('SELECT dispatch_key FROM fires WHERE chunk=?', (chunk,))
        return 'FACTORY-OUTPUT %s %s %s' % (row[0], chunk, self.sha)
