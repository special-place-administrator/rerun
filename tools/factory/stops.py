WHY = "stopped by the owner"
CANCELLED = "cancelled"


def cancel(account, store, job, row, log):
    fid = store.station_fire(job, row)
    if fid is None:
        return False
    run = row['run']
    try:
        reply = account("cancel_run", {"agentId": row['agent'], "runId": run})
    except Exception as e:
        log(run, "stop: run %s not cancelled yet, tried again next beat: %s" % (run, str(e)[:200]))
        return False
    if not isinstance(reply, dict) or reply.get('runId') != run or reply.get('status') not in ('done', 'error', 'cancelled'):
        return False
    store.close_fire(fid, run, reply['status'], error=WHY)
    return True
