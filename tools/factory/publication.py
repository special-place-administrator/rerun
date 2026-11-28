import json
import re
import urllib.parse

import authors
from ghclient import GhError


KEY = 'publication:v2'


def owner(f):
    return {k: f[k] for k in ('id', 'job', 'chunk', 'agent_id', 'slug', 'dispatch_key', 'run_id')}


def oid(value):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{40}', value) is not None


def commit_matches(gh, sha, tree):
    if not oid(sha) or not oid(tree):
        return False
    commit = gh.get('/git/commits/' + sha)
    return commit['sha'] == sha and commit['tree']['sha'] == tree


def ref_head(gh, branch):
    ref = 'refs/heads/' + branch
    try:
        row = gh.get('/git/ref/heads/' + urllib.parse.quote(branch, safe='/'))
    except GhError as e:
        if e.status == 404:
            return None
        raise
    if row['ref'] != ref or row['object']['type'] != 'commit' or not oid(row['object']['sha']):
        raise ValueError('unexpected ref readback')
    return row['object']['sha']


def pr_matches(p, op):
    return (type(p.get('number')) is int and p['number'] > 0 and type(p.get('id')) is int and p['id'] > 0
            and (p['number'], p['id']) == (op.get('number', p['number']), op.get('pr_id', p['id']))
            and p['base']['repo']['full_name'] == p['head']['repo']['full_name'] == op['repo']
            and p['base']['ref'] == op['target'] and p['head']['ref'] == op['branch'] and p['head']['sha'] == op['sha']
            and authors.trusted_author(p) and p.get('body') == op['body'])


def gate_description(op):
    return 'Factory gate %s/%s' % (op['fire']['dispatch_key'], op['fire']['id'])


def gate_result(gh, op):
    rows = gh.get('/commits/%s/statuses?per_page=100' % op['sha'])
    for row in rows:
        if row.get('context') == 'factory/review':
            if (authors.trusted_author({'user': row.get('creator')}) and row.get('description') == gate_description(op)
                    and row.get('state') in ('success', 'failure')):
                return row['state']
            return None
    return None


def resume(st, gh, op, gate):
    def save(phase, **fields):
        op.update(phase=phase, **fields)
        st.set(op['fire']['job'], KEY, json.dumps(op))

    if gh.repo != op['repo'] or not commit_matches(gh, op['sha'], op['tree']):
        return False
    branch, sha = op['branch'], op['sha']
    if op['phase'] in ('prepared', 'ref_attempted', 'ref_seen', 'pr_attempted'):
        ref = ref_head(gh, branch)
        if op['phase'] == 'prepared':
            if ref is not None or ref_head(gh, op['target']) != op['base']:
                return False
            save('ref_attempted')
            gh.req('POST', '/git/refs', {'ref': 'refs/heads/' + branch, 'sha': sha})
            ref = ref_head(gh, branch)
        if ref != sha:
            return False
        if op['phase'] == 'ref_attempted':
            save('ref_seen')
        query = '/pulls?state=all&head=' + urllib.parse.quote(op['repo'].split('/')[0] + ':' + branch, safe='')
        pulls = gh.get(query)
        if not isinstance(pulls, list):
            return False
        if op['phase'] == 'ref_seen':
            if pulls or ref_head(gh, op['target']) != op['base']:
                return False
            save('pr_attempted')
            gh.req('POST', '/pulls', {'title': op['title'], 'head': branch, 'base': op['target'], 'body': op['body']})
            pulls = gh.get(query)
        if len(pulls) != 1 or not pr_matches(pulls[0], op):
            return False
        p = pulls[0]
        with st._tx():
            save('published', number=p['number'], pr_id=p['id'])
            st.set(op['fire']['job'], 'receipt:' + op['fire']['chunk'], json.dumps(op['test']))
    p = gh.get('/pulls/%d' % op['number'])
    if not pr_matches(p, op):
        return False
    if op['phase'] == 'published':
        if p['state'] != 'open':
            return False
        result = gate(op)
        if result not in ('success', 'failure'):
            return False
        save('evaluated', gate=result)
    if op['phase'] == 'evaluated':
        p = gh.get('/pulls/%d' % op['number'])
        if (not pr_matches(p, op) or p['state'] != 'open' or ref_head(gh, branch) != sha
                or not commit_matches(gh, sha, op['tree'])):
            return False
        save('status_attempted')
        gh.req('POST', '/statuses/' + sha, {'context':'factory/review', 'state':op['gate'], 'description':gate_description(op)})
    if op['phase'] == 'status_attempted':
        if gate_result(gh, op) != op['gate']:
            return False
        save('gated')
    return op['phase'] == 'gated'


def merged(gh, op):
    if (gh.repo != op['repo'] or op['phase'] != 'gated' or op.get('gate') != 'success'
            or gate_result(gh, op) != 'success'):
        return False
    p = gh.get('/pulls/%d' % op['number'])
    if not pr_matches(p, op) or p['state'] != 'closed' or not p.get('merged_at'):
        return False
    sha = p['merge_commit_sha']
    if not commit_matches(gh, sha, op['tree']):
        return False
    tip = ref_head(gh, op['target'])
    if not tip or tip == sha:
        return tip == sha
    cmp = gh.get('/compare/%s...%s' % (sha, tip))
    return (cmp.get('status') == 'ahead' and cmp['base_commit']['sha'] == cmp['merge_base_commit']['sha'] == sha
            and cmp['commits'][-1]['sha'] == tip)
