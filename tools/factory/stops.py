import json

import intent_drain

WHY = "stopped by the owner"
CANCELLED = "cancelled"


class Refused(Exception):
    pass


def send(account, args):
    try:
        reply = account('send_message', args)
    except Refused:
        raise
    except Exception:
        return None
    return send_id(reply, args['agentId'])


def send_id(reply, agent):
    if not isinstance(reply, dict) or reply.get('agentId', agent) != agent:
        return None
    run = reply.get('runId')
    return run if isinstance(run, str) and run and run == run.strip() else None


def owned(store, job, row, stage, cfg):
    fire = store.station_fire(job, row, stage)
    return owned_fire_id(fire, row, cfg)


def owned_fire_id(fire, row, cfg):
    agent = row.get('agent')
    if not fire or not isinstance(agent, str) or not agent or agent != agent.strip():
        return None
    coworker = fire['coworker']
    if row.get('name') and coworker not in (agent, row['name']):
        return None
    if fire['agent_id'] is not None:
        return fire['id'] if fire['agent_id'] == agent else None
    if not coworker:
        return None
    return fire['id'] if intent_drain.owns_fire({}, agent, coworker, cfg) else None


def interrupted(store, job, row, stage, cfg):
    fire = store.db.execute("SELECT * FROM fires WHERE id=? AND job=? AND stage=? AND chunk='' AND slug='' "
                            "AND status IN ('intent','running')", (row.get('fire'), job, stage)).fetchone()
    return fire if owned_fire_id(fire, row, cfg) is not None else None


def matched(reply, row):
    return (isinstance(reply, dict) and reply.get('runId') == row['run']
            and reply.get('agentId', row['agent']) == row['agent'])


def saved_terminal(fire, row):
    if not fire or not fire['terminal_reply']:
        return None
    try:
        reply = json.loads(fire['terminal_reply'])
    except ValueError:
        return None
    if isinstance(reply, dict) and set(reply) == {'dispatcherFollowOnV2'}:
        reply = reply['dispatcherFollowOnV2']
    return reply if matched(reply, row) and reply.get('status') in intent_drain.TERMINAL else None


def terminal(account, store, job, row, stage, cfg, expired=None):
    """Return (fire ID, exact terminal reply), or (None, None) without releasing the reservation."""
    fid = owned(store, job, row, stage, cfg)
    if fid is None:
        return None, None
    args = {'agentId': row['agent'], 'runId': row['run']}
    reply = account('get_run', args)
    if matched(reply, row) and reply.get('status') == 'running' and expired and expired():
        running = reply
        reply = account('cancel_run', args)
        if matched(reply, row) and reply.get('status') in intent_drain.TERMINAL:
            reply = dict({k: running[k] for k in ('inputTokens', 'outputTokens', 'cachedInputTokens', 'handoverPath') if k in running}, **reply)
    if not matched(reply, row) or reply.get('status') not in intent_drain.TERMINAL:
        return None, None
    return fid, reply


def cancel(account, store, job, row, log, stage, cfg):
    fid = owned(store, job, row, stage, cfg)
    if fid is None:
        return False
    run = row['run']
    try:
        reply = account("cancel_run", {"agentId": row['agent'], "runId": run})
    except Exception as e:
        log(run, "stop: run %s not cancelled yet, tried again next beat: %s" % (run, str(e)[:200]))
        return False
    if not matched(reply, row) or reply.get('status') not in intent_drain.TERMINAL:
        return False
    return store.close_fire(fid, run, reply['status'], error=WHY, **counts(reply))


def counts(reply):
    return {field: value for field, key in (('tokens_in', 'inputTokens'), ('tokens_out', 'outputTokens'),
                                            ('cache_read', 'cachedInputTokens'))
            if type(value := reply.get(key)) is int and value >= 0}
