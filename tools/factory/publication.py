import json
import re
import urllib.parse

import authors
from ghclient import GhError


KEY = 'publication:v2'


def store(st, op):
    st.set(op['fire']['job'], KEY, json.dumps({'publicationV3': op}))


def load(raw):
    return json.loads(raw)['publicationV3']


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
            and authors.is_factory({'user': p['user']}) and p['user']['id'] == op['actor_id']
            and p.get('body') == op['body'] and p.get('title') == op['title'])


def gate_description(op):
    return 'Factory gate %s/%s' % (op['fire']['dispatch_key'], op['fire']['id'])


def branch_activity(gh, branch):
    ref = urllib.parse.quote('refs/heads/' + branch, safe='')
    rows = gh.get('/activity?direction=desc&per_page=2&ref=' + ref)
    if not isinstance(rows, list):
        raise ValueError('unreadable branch activity')
    return rows


def creation(gh, op):
    rows = branch_activity(gh, op['branch'])
    if len(rows) != 1:
        return None
    event = rows[0]
    actor = event['actor']
    if (event['activity_type'] == 'branch_creation' and event['ref'] == 'refs/heads/' + op['branch']
            and event['after'] == op['sha'] and event['before'] == '0' * 40 and authors.is_factory({'user': actor})
            and type(event['id']) is int and event['id'] > 0 and type(actor['id']) is int and actor['id'] > 0):
        return event['id'], actor['id']
    return None


def job_refs(gh, op):
    prefix = 'factory/job-' + op['fire']['job']
    rows = gh.get('/git/matching-refs/heads/' + urllib.parse.quote(prefix, safe='/'))
    if not isinstance(rows, list):
        raise ValueError('unreadable job refs')
    names = [row['ref'] for row in rows]
    name = 'refs/heads/' + prefix
    return [ref for ref in names if ref == name or ref.startswith((name + '-', name + '/'))]


def current_branch(gh, op):
    return (job_refs(gh, op) == ['refs/heads/' + op['branch']] and ref_head(gh, op['target']) == op['base']
            and ref_head(gh, op['branch']) == op['sha']
            and creation(gh, op) == (op['creation_id'], op['actor_id']))


def open_pr(gh, p, op):
    return (pr_matches(p, op) and p['state'] == 'open' and p['draft'] is False and not p.get('merged_at')
            and p['base']['sha'] == op['base'] and current_branch(gh, op))


def latest_status(gh, op):
    rows = gh.get('/commits/%s/statuses?per_page=100' % op['sha'])
    if not isinstance(rows, list):
        raise ValueError('unreadable statuses')
    matching = [s for s in rows if s['context'] == 'factory/review']
    if len(rows) >= 100 and not matching:
        raise ValueError('incomplete status history')
    return matching[0] if matching else None


def status_id(gh, op):
    row = latest_status(gh, op)
    if (row and authors.is_factory({'user': row['creator']}) and row['creator']['id'] == op['actor_id']
            and row['description'] == gate_description(op) and row['state'] == 'success'
            and type(row['id']) is int and row['id'] > 0):
        return row['id']
    return None


def resume(st, gh, op, gate):
    def save(phase, **fields):
        op.update(phase=phase, **fields)
        store(st, op)

    if gh.repo != op['repo'] or not commit_matches(gh, op['sha'], op['tree']):
        return False
    branch, sha = op['branch'], op['sha']
    if op['phase'] == 'prepared':
        if (job_refs(gh, op) or ref_head(gh, branch) is not None or branch_activity(gh, branch)
                or ref_head(gh, op['target']) != op['base']):
            return False
        save('ref_attempted')
        gh.req('POST', '/git/refs', {'ref': 'refs/heads/' + branch, 'sha': sha})
    if op['phase'] == 'ref_attempted':
        event = creation(gh, op)
        if not event or ref_head(gh, branch) != sha:
            return False
        save('ref_seen', creation_id=event[0], actor_id=event[1])
    if op['phase'] in ('ref_seen', 'pr_attempted'):
        if not current_branch(gh, op):
            return False
        query = '/pulls?state=all&head=' + urllib.parse.quote(op['repo'].split('/')[0] + ':' + branch, safe='')
        pulls = gh.get(query)
        if op['phase'] == 'ref_seen':
            if pulls != []:
                return False
            save('pr_attempted')
            gh.req('POST', '/pulls', {'title': op['title'], 'head': branch, 'base': op['target'], 'body': op['body']})
            pulls = gh.get(query)
        if not isinstance(pulls, list) or len(pulls) != 1 or not open_pr(gh, pulls[0], op):
            return False
        p = pulls[0]
        with st._tx():
            save('published', number=p['number'], pr_id=p['id'])
            st.set(op['fire']['job'], 'receipt:' + op['fire']['chunk'], json.dumps(op['test']))
    path = '/pulls/%d' % op['number']
    if op['phase'] == 'published':
        if not open_pr(gh, gh.get(path), op) or gate(op) != 'success':
            return False
        if (not open_pr(gh, gh.get(path), op) or not commit_matches(gh, sha, op['tree'])
                or latest_status(gh, op) is not None):
            return False
        save('status_attempted')
        gh.req('POST', '/statuses/' + sha, {'context': 'factory/review', 'state': 'success', 'description': gate_description(op)})
    if op['phase'] == 'status_attempted':
        seen = status_id(gh, op)
        if seen is None:
            return False
        save('gated', status_id=seen)
    if op['phase'] != 'gated' or status_id(gh, op) != op['status_id']:
        return False
    p = gh.get(path)
    if p['state'] == 'closed':
        return merged(gh, op)
    if not open_pr(gh, p, op) or gate(op) != 'success':
        return False
    return open_pr(gh, gh.get(path), op) and status_id(gh, op) == op['status_id']


def merged(gh, op):
    if (gh.repo != op['repo'] or op['phase'] != 'gated' or status_id(gh, op) != op['status_id']):
        return False
    p = gh.get('/pulls/%d' % op['number'])
    if not pr_matches(p, op) or p['state'] != 'closed' or p.get('merged') is not True or not p.get('merged_at'):
        return False
    sha = p['merge_commit_sha']
    if not commit_matches(gh, sha, op['tree']):
        return False
    if sha != op['sha'] and gh.get('/git/commits/' + sha)['parents'][0]['sha'] != op['base']:
        return False
    tip = ref_head(gh, op['target'])
    if not tip:
        return False
    if tip != sha:
        cmp = gh.get('/compare/%s...%s' % (sha, tip))
        if not (cmp.get('status') == 'ahead' and cmp['base_commit']['sha'] == cmp['merge_base_commit']['sha'] == sha
                and cmp['commits'][-1]['sha'] == tip):
            return False
    return ref_head(gh, op['target']) == tip and status_id(gh, op) == op['status_id']
