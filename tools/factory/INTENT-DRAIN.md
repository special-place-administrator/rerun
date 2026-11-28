# Blocked dispatch drain

`DRAINING` still finishes confirmed work; `STOPPED` still stops confirmed work. Neither command releases an unresolved dispatch intent. A Factory status hold, dispatcher log, and status digest distinguish `drain blocked: unresolved intent` from an ordinary drain. An unavailable saved project ledger also blocks drain completion. An update count of `?` is not a drain acknowledgement.

A dispatcher can recover an interrupted acknowledgement from an exact durable fire receipt once the existing agent-scoped account `get_run` returns that run ID in a terminal state. An empty or ambiguous list, a missing or mismatched reply, and an old intent are not evidence of absence. A fire without an authoritative receipt can remain blocked indefinitely; this tool has no force-release or retry option.

## Running stations and trigger batches

Removing or replacing the classifier changes who may receive new work, not who owns a running fire. Drain counts each running classifier fire, including one whose migrated row has no proven agent. An unproven row stays reserved; Factory does not use the replacement agent to read or stop it.

For account stations, settlement requires the ledger job, stage, run and original agent. A supplied fire pointer must identify that row; an absent legacy pointer requires an unambiguous receipt. Only `done`, `error` and `cancelled` from the exact agent-scoped run are terminal. For example, a timed-out `get_run(A, R)` followed by `cancel_run(A, R)` returning `{runId: S, status: 'cancelled'}` leaves the fire, costs and station unchanged. A later exact terminal reply for `R` can still complete it. Missing data is not a retry instruction.

Trigger sends now persist the original agent and a `factoryReceipt` value before contacting the engine. All chunks in one send share that value. Following a lost acknowledgement, Factory looks for the original agent, trigger, matching receipt and membership in the trigger session; it records the recovered run for the entire batch in one transaction. No match, multiple matches or a legacy intent without proof stays pending. Expiry does not replace build evidence: each chunk and lease remains open until settlement can be proved. An engine cancel acknowledgement alone is not terminal evidence.

## Authorized local operator procedure

Normal restart, automatic drain, `intent-status`, and operator reconciliation use the same receipt check. A new send records `[agent ID, fire coworker label]` on its job before contacting the account. Both values must match; a later rename does not invalidate the original pair. Older jobs without this field require an exact ID or a configured label that identifies only that agent. The offline status command omits the run ID if a legacy name-only roster entry cannot be resolved locally; online reconciliation can resolve that entry against the account inventory. Missing, ambiguous or contradictory evidence keeps the reservation. No recovery path infers ownership from the newest run or an elapsed timeout.

Use only the existing privileged dispatcher/ledger operations. Do not run a concurrent updater. Leave the persisted Factory control in `DRAINING` or `STOPPED`, then stop the dispatcher process to free the ledger writer lock. Run the following with the dispatcher code, configured state volume and, for reconciliation only, its existing account URL and mounted account key. Do not pass credentials on the command line. A live writer or missing/wrong-project ledger is refused.

```sh
python3 -B dispatch.py intent-status OWNER/REPO
python3 -B dispatch.py reconcile-intent OWNER/REPO ISSUE FIRE_ID RUN_ID INCIDENT_REF --by OPERATOR
```

`intent-status` lists the blocking job/fire keys and any exact stored run ID. `no_unresolved_intent` describes only that project ledger and is **not** a drain acknowledgement. `reconcile-intent` explicitly settles one dispatch job only if the repo, issue, fire, stage and recorded intent timestamp match, the run ID is already durably bound to that fire, and the account returns the same run ID with `done`, `error`, or `cancelled`. It closes that fire as observed and cancels the job locally without resending, cancelling remotely, crediting success or changing persisted Factory control. Other fires are left as-is. Read failures and refusals of a well-formed scoped decision are recorded in the same project ledger; a successful change and its `intent_reconciliation` audit event commit together. The audit records process UID, declared operator, incident reference, target and result; use the incident record for the operator's authenticated identity.

Restart the dispatcher and check the next Factory report. Only the normal controller can complete a drain, and other unresolved intents still block it. If there is no exact receipt, keep the reservation and investigate the authoritative account/engine evidence rather than inventing a run association or editing the ledger.
