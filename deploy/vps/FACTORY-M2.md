# M2 proof on the dev engine

The exact lines the owner runs, in order, from the clone on the server (rerun#60). Every `sudo` line is its own block.
The dev engine key is never printed. Status shows one PASS/FAIL row per test with names and ids only.
Step 6 (`setup`) creates the dev engine's two stage coworkers, `challenge` (model `stub-fast`) and `challenge-hold` (model `stub-hold`), and keeps their ids in the runner volume; `tools/factory/runner.json` stays a template with no ids.

## 1. Update the clone

```sh
git pull
```

## 2. Dev engine key (once; skipped if the file exists)

```sh
[ -e deploy/vps/.env ] || (umask 077; printf 'RERUN_DEV_ENGINE_KEY=%s\n' "$(openssl rand -hex 32)" > deploy/vps/.env)
```

## 3. Start the dev engine

```sh
sudo docker compose -f deploy/vps/dev-engine.yml up -d
```

## 4. Start the stub model

```sh
sudo docker compose -f deploy/vps/stub-model.yml up -d
```

## 5. Start the runner

The runner needs to be up for step 6, since the key reaches only that container.

If you enable a build trigger, set `FACTORY_REVIEWER_IDS` in the operator-owned `deploy/vps/.env` read by Compose. Use a single-quoted JSON object mapping uppercase reviewer roles to their assigned GitHub numeric account IDs. Each role needs a distinct positive integer, not a login name, a string or the publisher's account. Do not commit the assignments. Recreate the service with the command below after changing them.

Compose passes the value through; it assigns no reviewers itself. An unset or empty map authorizes nobody. An invalid map, a missing required reviewer or a review by the wrong account cannot pass the gate or earn build credit.

### First start or upgrade from `/state/ledger.db`

Schedule downtime. Stop any standalone readers and other processes using the Runner database, including one-off jobs. Do not start them again until the migration and Runner restart succeed. Stop the stock writer (a no-op on a fresh installation):

```sh
sudo docker compose -f deploy/vps/factory-runner.yml stop factory-runner
```

Take an offline backup of the entire private Runner volume; restrict it like a credential. Do **not** use `down -v`. Check there is space for a second full database and WAL. Then run the one-time relocation with the **new image** (it supplies UID 10001 ownership for the fresh ledger volume):

```sh
sudo docker compose -f deploy/vps/factory-runner.yml run --rm --no-deps --build factory-runner python3 -I /app/runner_loop.py migrate-ledger
```

Continue only on `Runner ledger ready` and exit 0. On a legacy volume the migrator holds the same exclusive writer lock as the old Runner, preserves the database and any WAL/SHM together under `/state/ledger-before-isolation` on the private volume, and installs them on `factory-runner-ledger`. A committed row still in the WAL is part of the database. The snapshot is not the gate's data source. Trigger tokens, saved coworker IDs, inbox and checkout work stay on the private volume. Normal Runner opens use the same guard; repeated starts do not copy over a newer database.

If migration holds, leave all users stopped and preserve both volumes and any `.ledger-snapshot-*` directories. The command can resume a recognized, matching snapshot; it will not overwrite a different or short destination, guess which of two databases is newer, or initialize over orphaned sidecars. Do not delete files or restore only the main DB to make it start. Recover from a verified **whole-volume** offline backup into separate volumes and compare history before switching. Rolling back to the old Runner after new writes requires reconciling those writes first; the pre-migration snapshot does not contain them.

```sh
sudo docker compose -f deploy/vps/factory-runner.yml up -d
```

### Standalone publication gate

For a Factory job PR, `gate <repo> <PR>` (also called by `merge-dev`) needs the **live Runner receipt database**, not the dispatcher ledger. The stock `factory-gate` one-shot service mounts `factory-runner-ledger` **read-only** at `/state/ledger`, including the active WAL and SHM. It never mounts `factory-runner-data`, receives no Runner secret or engine key, and writes its own temporary report under `/tmp`. Set `FACTORY_GATE_READ_TOKEN` to a **separate read-only forge credential** with access to the repository, PRs, issues, checks and Actions logs. Do not reuse the publisher or trigger token. Pass the reviewer map as above. From the same Compose project, replace `OWNER/REPO` and `NUMBER`:

```sh
sudo docker compose -f deploy/vps/factory-runner.yml run --rm --no-deps --build factory-gate OWNER/REPO NUMBER
```

Other trusted installations use `store_file` in `runner.json` (stock: `/state/ledger/ledger.db`); if mounted elsewhere set `FACTORY_PUBLICATION_DB` to the absolute DB path. Mount **only the dedicated ledger volume** read-only. Never mount the Runner state volume, even read-only, or use a PR checkout, exported receipt, stale database copy or dispatcher state.

The reader does not initialize or migrate the ledger. A missing ledger, legacy job branch, invalid receipt or PR that no longer matches the recorded publication holds the gate. Neither PR text nor CI logs can replace that receipt. CI, review and scope checks still apply.

## 6. Set up the dev engine (once; safe to repeat)
Run inside the runner container; the key is read from its environment and never echoed. It registers the stub as the dev engine's `custom` connection and default, creates or reuses the two stage coworkers, writes their ids to `/state/runner-state.json`, and creates the triggers. A second run creates nothing.

```sh
sudo docker compose -f deploy/vps/factory-runner.yml exec -T factory-runner python3 /app/runner_loop.py setup
```

Until this has run, the runner stays up and logs `waiting for setup`; it starts working by itself within 10 seconds of the ids being written.

## 7. R1: fire one stage

```sh
sudo docker compose -f deploy/vps/factory-runner.yml exec -T factory-runner python3 /app/runner_loop.py enqueue r1 challenge
```

Wait 2 minutes, then:

```sh
sudo sh deploy/vps/factory-status.sh
```

## 8. R2: a deliberately long run, cancelled

```sh
sudo docker compose -f deploy/vps/factory-runner.yml exec -T factory-runner python3 /app/runner_loop.py enqueue r2 challenge-hold
```

Wait 3 minutes (the `challenge-hold` stage has its own 120 s run limit in `runner.json`; the stub would hold it for 1800 s, so only the runner can end it), then:

```sh
sudo sh deploy/vps/factory-status.sh
```

## 9. R3: restart the dev engine in the middle of a stage

```sh
sudo docker compose -f deploy/vps/factory-runner.yml exec -T factory-runner python3 /app/runner_loop.py enqueue r3 challenge-hold
```

Wait 20 seconds, then restart the engine:

```sh
sudo docker compose -f deploy/vps/dev-engine.yml restart
```

Wait 90 seconds (the runner sees the `error` row and fires the stage again once), then:

```sh
sudo sh deploy/vps/factory-status.sh
```

## 10. R4: remove and start the runner in the middle of a job

```sh
sudo docker compose -f deploy/vps/factory-runner.yml exec -T factory-runner python3 /app/runner_loop.py enqueue r4 challenge-hold
```

Wait 20 seconds, then remove the runner container (its ledger volume stays):

```sh
sudo docker compose -f deploy/vps/factory-runner.yml rm -sf factory-runner
```

```sh
sudo docker compose -f deploy/vps/factory-runner.yml up -d
```

Wait for the run to end (or be cancelled), then:

```sh
sudo sh deploy/vps/factory-status.sh
```

## R5

R5: checked separately by the owner.

## R6

The R6 row says "for a stage with no tools": the stub returns no tool calls, no compaction and no delegate children,
so it proves only that the runner fires stage runs and nothing else.

## Teardown

Only for a disposable proof: these commands destroy the named volumes, including receipts and any retained migration snapshot. Never use them for an upgrade or rollback.

```sh
sudo docker compose -f deploy/vps/factory-runner.yml down -v
```

```sh
sudo docker compose -f deploy/vps/stub-model.yml down -v
```

```sh
sudo docker compose -f deploy/vps/dev-engine.yml down -v
```
