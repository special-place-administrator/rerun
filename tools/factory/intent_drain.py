import json
import os
import re

import pools
import store as ledger_store

TERMINAL = ("done", "error", "cancelled")
AUDIT_TAG = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:@-]{0,95}")


def jobs(store):
    return [j for j in store.jobs() if j.get("sending")]


def blockers(store):
    rows = {r["id"]: {"job": r["job"], "fire_id": r["id"], "stage": r["stage"]} for r in store.pending()}
    extra = []
    for j in jobs(store):
        fid, job = j.get("fire_id"), str(j["issue"])
        found = rows.get(fid) if type(fid) is int else None
        if not found or found["job"] != job or found["stage"] != j["sending"]:
            extra.append({"job": job, "fire_id": fid if type(fid) is int else None, "stage": j["sending"]})
    return list(rows.values()) + extra


def status(stores, missing=()):
    intents = [dict(i, repo=repo) for repo, store in sorted(stores.items()) for i in blockers(store)]
    if not intents and not missing:
        return None
    return {"state": "blocked", "reason": "unresolved_intent" if intents else "ledger_unavailable",
            "count": len(intents), "intents": intents[:10], "unavailable": sorted(missing)[:10]}


def receipt(store, job, cfg, account=None):
    fid, agent, step, at = (job.get(k) for k in ("fire_id", "agent", "sending", "intent_at"))
    if type(fid) is not int or fid < 1 or job.get("run") is not None or not all(
            isinstance(v, str) and v and v == v.strip() for v in (agent, step, at)):
        return None
    row = store.db.execute(
        "SELECT f.run_id, f.coworker FROM fires f WHERE f.id=? AND f.job=? AND f.chunk='' AND f.stage=? "
        "AND f.intent_at=? AND f.status='running' AND f.run_id IS NOT NULL AND (f.agent_id IS NULL OR f.agent_id=?) "
        "AND NOT EXISTS (SELECT 1 FROM fires other WHERE other.run_id=f.run_id AND other.id<>f.id)",
        (fid, str(job["issue"]), step, at, agent)).fetchone()
    if not row:
        return None
    rid, coworker = row
    if not isinstance(coworker, str) or not coworker.strip() or not isinstance(rid, str) or not rid or rid != rid.strip():
        return None
    return rid if store.unique_claim(fid, rid, agent) and owns_fire(job, agent, coworker, cfg, account) else None


def owns_fire(job, agent, coworker, cfg, account=None):
    if "intent_owner" in job:
        return job["intent_owner"] == [agent, coworker]
    owners = {c.get("id") for c in pools.roster_rows(cfg) if coworker in (c.get("id"), c.get("name"))}
    if None in owners and account:
        try:
            agents = account("list_agents", {})["agents"]
            resolved = pools.resolved_id(agents, coworker)
        except Exception:
            return False
        owners.remove(None)
        owners.add(resolved)
    if coworker == agent:
        owners.add(agent)
    return owners == {agent}


def terminal(account, agent, rid):
    try:
        row = account("get_run", {"agentId": agent, "runId": rid})
    except Exception:
        return None, "read_unavailable"
    if not isinstance(row, dict) or row.get("runId") != rid or row.get("agentId", agent) != agent:
        return None, "identity_unverified"
    if row.get("status") not in TERMINAL:
        return None, "terminal_unverified"
    return row, None


def reconcile(store, account, decision, cfg):
    for k in ("by", "reference", "run_id"):
        if not isinstance(decision.get(k), str) or not AUDIT_TAG.fullmatch(decision[k]):
            raise ValueError("invalid " + k)
    if not all(type(decision.get(k)) is int and decision[k] > 0 for k in ("issue", "fire_id")):
        raise ValueError("issue and fire must be positive integers")
    if not decision.get("repo") or store.get_all("-").get("project_of") != decision["repo"]:
        raise ValueError("ledger/project mismatch")
    result = dict(decision, action="settle_terminal", uid=os.geteuid())
    at = ledger_store.now()
    job_id = str(decision["issue"])
    with store._tx():
        job = store.get_job(job_id)
        old = None if not job else {"state": job["state"], "sending": job.get("sending"), "agent": job.get("agent")}
        if not job or job.get("issue") != decision["issue"] or not job.get("sending") or job.get("fire_id") != decision["fire_id"]:
            result["outcome"] = "target_mismatch"
        elif (rid := receipt(store, job, cfg, account)) is None or rid != decision["run_id"]:
            result["outcome"] = "receipt_unverified"
        else:
            row, why = terminal(account, job["agent"], rid)
            if why:
                result["outcome"] = why
            else:
                status = row["status"]
                changed = store.db.execute("UPDATE fires SET status=?, ended_at=? WHERE id=? AND run_id=? AND status='running'",
                                           (status, at, decision["fire_id"], rid)).rowcount
                if changed != 1:
                    raise RuntimeError("intent changed during settlement")
                reason = "operator reconciled verified terminal dispatch intent"
                job.update(state="cancelled", sending=None, run=rid, ended_at=at, reason=reason)
                store._write_job(job_id, "cancelled", job, reason, rid, at)
                result.update(outcome="settled", terminal_status=status)
        store.db.execute("INSERT INTO events(at,key,old,new) VALUES (?,?,?,?)",
                         (at, "intent_reconciliation", json.dumps(old), json.dumps(result)))
    return result
