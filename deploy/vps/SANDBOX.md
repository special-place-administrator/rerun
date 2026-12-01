# Coworker sandbox (engine)

## What it is

The engine image ships a small launcher (`/usr/local/libexec/mw-sbx`) that runs a command as uid 10002
inside fresh namespaces with bubblewrap. Two host profiles let it work inside the engine container: a
seccomp profile (`deploy/vps/seccomp/moldwright-engine.json`) and an AppArmor profile
(`deploy/vps/apparmor/moldwright-engine`).

Nothing in the engine uses the sandbox yet. Enabling it now only makes the selftest pass.

## One-time host step

Load the AppArmor profile BEFORE adding the compose file, or the engine container will not start:

```
sudo install -m 0644 deploy/vps/apparmor/moldwright-engine /etc/apparmor.d/moldwright-engine
sudo apparmor_parser -r /etc/apparmor.d/moldwright-engine
sudo aa-status | grep moldwright-engine
```

Installing it under `/etc/apparmor.d` keeps it loaded after a reboot.

## Compose

1. In `.env`, set `MOLDWRIGHT_SECCOMP_PROFILE=<absolute path to deploy/vps/seccomp/moldwright-engine.json>`.
2. Append `:deploy/vps/sandbox.yml` to `COMPOSE_FILE`.
3. Verify and restart:

```
docker compose config | grep -A4 security_opt
docker compose up -d engine
docker inspect -f '{{.HostConfig.SecurityOpt}}' <engine container>
```

## Check

```
docker compose exec engine node dist/cli/bin.js sandbox-selftest
```

It must print `sandbox: available`. Node is the process you exec and the launcher runs as its child.
Never exec the launcher directly with `docker exec`: a fresh exec skips the checks the selftest relies on.

## Why `systempaths=unconfined`, and only on the engine

bubblewrap mounts a fresh `/proc` for the new pid namespace and writes the nested user namespace limit
there. Docker's masked `/proc` paths make that mount fail. This option is not seccomp or AppArmor
unconfined and adds no capability. `/proc/kcore`, `/proc/sysrq-trigger`, writes under `/proc/sys` and
`/sys/firmware` stay blocked by file permissions and the AppArmor rules, and the selftest checks each one.

Never use `seccomp=unconfined`, `apparmor=unconfined` or `cap_add`, and never change the host sysctl
`kernel.apparmor_restrict_unprivileged_userns`.

## Rollback

Remove `:deploy/vps/sandbox.yml` from `COMPOSE_FILE`, then `docker compose up -d engine`.
