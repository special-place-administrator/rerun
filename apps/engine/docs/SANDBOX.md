# Coworker sandbox

Operator steps: `deploy/vps/SANDBOX.md`. Nothing calls the launcher yet except `rerun sandbox-selftest`.

## Launcher (`apps/engine/sandbox/mw-sbx.c`)

Installed as `/usr/local/libexec/mw-sbx`, `root:rerun 0750`, file caps `cap_setuid,cap_setgid=ep`. Every
constant (uid/gid 10002, bwrap and probe paths, `/data`) is compiled in; nothing comes from env or argv.
Modes: `mw-sbx --selftest` or `mw-sbx -- <cmd> [args...]`. Sequence:

1. `close_range(3, ~0U, 0)` first, so no descriptor of the engine (sockets, database files) reaches the
   sandbox, whatever the caller leaked.
2. `umask(0002)`, check the mode, copy then unset `MW_SBX_SPEC`.
3. Run mode: parse and check the spec (below). Selftest mode: record the inodes of the six
   `/proc/self/ns/*` before the uid drop, so the probe can prove it got new ones.
4. `setgroups([10002])`, `setresgid`, `setresuid` to 10002, then `capset` all-zero. The capset is
   required: going from 1000 to 10002 never passes through uid 0, so the kernel keeps the file caps in
   the permitted set. `PR_SET_NO_NEW_PRIVS` comes after the capset.
5. Assert the result (uids, gids, groups, empty caps, NNP=1, fd 3 closed), then `execve` bwrap.

Exit 125 with one stderr line `mw-sbx: refused: <step>: <detail>` means refused. A caller never retries
a refused command without the sandbox; there is no plain-exec fallback.

## Spec (`MW_SBX_SPEC`)

Lines `ro <path>`, `rw <path>`, `cwd <path>`, one space, empty lines ignored; at most 64 bind lines, one
cwd, each line under 4096 bytes. A path must be absolute and equal to its `realpath` (no symlinks, `.`,
`..`, `//`, trailing `/`), not `/`, and not in `/proc`, `/sys`, `/dev`, `/run`, `/root` or `/boot`.
Under `/data` only these trees are allowed: `/data/agents/<id>/workspace`, `/data/mcp-cwd/<id>`,
`/data/mcp-packages`, `/data/shared`, `/data/tools/bin`, `/data/tools/everos-mcp`,
`/data/tools/uv-python`. Agent folders, `.env` files, connections and the databases stay out.
cwd must be `/tmp` (the default) or under a bound path.

## bwrap flags

Fixed: `--unshare-user --unshare-pid --unshare-net --unshare-ipc --unshare-uts --disable-userns
--die-with-parent --new-session --cap-drop ALL`, `/usr` and `/etc` read-only, `/bin`, `/sbin`, `/lib`,
`/lib64` as symlinks into `/usr`, fresh `/proc`, `/dev` and a tmpfs `/tmp`. The spec binds follow, then
`--chdir`. The sandbox has only `lo`, so it cannot reach the engine on port 3000.

## Selftest

`src/sandbox/selftest.ts`, run by `rerun sandbox-selftest`. Step A runs `mw-sbx-probe --outer` as rerun;
step B runs `mw-sbx --selftest`, which runs `mw-sbx-probe --inner` as 10002 inside bwrap. Step B is
spawned with a fourth pipe so fd 3 is open in the launcher and the probe proves `close_range` worked.

- Both: writes to `/proc/sysrq-trigger`, `/proc/sys/kernel/hostname`,
  `/proc/sys/user/max_{user,mnt}_namespaces` fail; reads of `/proc/kcore` and the DMI table fail; fd 3 is
  closed.
- Inner: ids are 10002, all cap sets zero, NoNewPrivs 1, Seccomp 2, only fds 0-2, six new namespaces,
  pid 1 is `bwrap`, only `lo`, no TCP to 127.0.0.1:3000, nested `unshare(CLONE_NEWUSER)` fails.

It runs from a child of the engine, never as a `docker exec` command: runc still holds its own
capabilities at that exec, which bypasses the file mode and lets a wrong setup pass.
`runSandboxSelftest()` returns `launcher_missing` (spawn ENOENT), `launcher_refused` (exit 125) or `selftest_failed`, with the reason line.

## Status gate

`src/sandbox/status.ts`, computed once at boot after the data-dir is prepared and served read-only at `GET /sandbox` (behind the API key; `/health` carries nothing about it). `sandboxStatus()` starts as `selftest_pending`, reads `selftest_running` while a check runs, and is available only when every check passes, in this order, the first failure winning: the data-dir is `/data`, no `RERUN_FS_EXTRA_ROOTS` entry is or holds it (`data_dir_unsupported`); the image coworker exists (`coworker_absent`); `sandbox-prepared.json` is a regular file owned by the engine, closed to group and others, strict to its schema, at data version 10 or later and naming this engine uid and uid 10002 (`permissions_not_prepared`); the launcher selftest passes. `checkedAt` is null only for the pending and running states. The shape is `sandboxStatusSchema` in `@moldwright/contracts`.

## AppArmor (`deploy/vps/apparmor/moldwright-engine`)

docker-default with `deny mount` replaced by `mount`, `pivot_root` and `userns`. `abi <abi/4.0>` is
required: without it the profile compiles in compat mode and `userns,` is not mediated at all. Beyond
docker-default, only `/proc/sys/user/max_user_namespaces` is writable (bwrap `--disable-userns` writes it).

## Seccomp (`deploy/vps/seccomp/moldwright-engine.json`)

The moby default plus `mount`, `umount2`, `pivot_root`, and `clone`/`unshare` with namespace flags except
`CLONE_NEWCGROUP` (and `CLONE_NEWTIME` for unshare). `clone3` stays ENOSYS so glibc falls back to `clone`.
