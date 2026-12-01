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
5. Assert the result (uids, gids, groups, empty caps, NNP=1, fd 3 closed), then `execve` bwrap with
   the scrubbed environment (below).

Exit 125 with one stderr line `mw-sbx: refused: <step>: <detail>` means refused. A caller never retries
a refused command without the sandbox; there is no plain-exec fallback.

## Spec (`MW_SBX_SPEC`)

Lines `ro <path>`, `rw <path>`, `cwd <path>`, one space, empty lines ignored; at most 64 bind lines, one
cwd, each line under 4096 bytes. A path must be absolute and equal to its `realpath` (no symlinks, `.`,
`..`, `//`, trailing `/`), not `/`, and not in `/proc`, `/sys`, `/dev`, `/run`, `/root`, `/boot`, `/tmp`
or `/home`. Under `/data` only these trees are allowed: `/data/agents/<id>/workspace`,
`/data/mcp-cwd/<id>`, `/data/work/wt/<id>`, `/data/work/repos/<id>`, `/data/sbx-home/<id>`,
`/data/mcp-packages`, `/data/shared`, `/data/tools/bin`, `/data/tools/everos-mcp`,
`/data/tools/uv-python`. The `<id>` trees allow the segment and anything below it; the bare roots
(`/data/work`, `/data/work/wt`, `/data/work/repos`, `/data/sbx-home`) stay refused. The roots are
constants at the top of `mw-sbx.c`. Agent folders, `.env` files, connections and the databases stay out.

Bind order matters: bwrap applies the binds in spec order, so a later bind hides whatever an earlier
one put at or below its path. A nested line must therefore come after its parent; a bind that sits at
or below a later bind (including an exact duplicate) is refused as
`mw-sbx: refused: spec: bind is shadowed by a later bind: <path>`.

`rw` is refused under `/app`, `/data/tools`, `/data/mcp-packages`, `/usr/local` and `/etc` (`RO_ONLY`):
the coworker may read the engine, the tools and the config, never change them.

cwd must be `/tmp` or under a bound path. `/tmp` is accepted as the exact value only: it is the fresh
tmpfs from the fixed flags and the default cwd, not the host `/tmp`, which stays forbidden as a bind.

### Egress socket (`/run/mw-sbx/<id>`)

The one exception to the `/run` ban is `ro /run/mw-sbx/<id>`, exactly one segment: not `/run/mw-sbx`
itself, nothing below the segment, and never `rw`. The engine hands the sandbox a unix socket this way.
`connect()` on a socket inside a read-only bind still works (EROFS only covers creating, writing and
renaming files), so the coworker can reach the socket but cannot plant a file or a second socket beside
it.

- The image creates `/run/mw-sbx` as `rerun:rerun 0711`: the coworker can traverse it but not list it.
- Per spawn the engine creates `<id>` with mode `0750`, group 10002, and the socket with mode `0660`,
  group 10002, then removes both after the spawn.
- The engine must `lstat` `/run/mw-sbx` at boot (a directory, not a symlink, owned by rerun, mode
  `0711`) before using it: a tmpfs mounted on `/run` at run time would hide the image's directory.

### Git worktree (C12)

The engine binds a worktree `<wt>` under `/data/work/wt/` with this pattern, in this order:

1. `rw <wt>`
2. `rw <wt>/.git`: a bind on top of the first makes `.git` a mountpoint, so the coworker cannot rename
   or remove it (`rename` and `rmdir` fail with EBUSY) while it can still write inside it.
3. `ro` for `<wt>/.git/config`, `<wt>/.git/hooks`, `<wt>/.git/info` and
   `<wt>/.git/objects/info/alternates`: writes there fail with EROFS.

A bind needs a source, so the engine pre-creates an empty `objects/info/alternates` file before the
spawn. A gitlink `.git` (a file pointing elsewhere, not a directory) is refused by the engine. The C12.1
selftest step (below) proves the EBUSY and EROFS results on the real kernel.

## Environment

The launcher builds a new environment for bwrap instead of passing its own: entries without `=` are
dropped, so are names starting with `LD_` or `MALLOC_` and the names `GCONV_PATH`, `GLIBC_TUNABLES`,
`LOCPATH`, `HOSTALIASES`, `RES_OPTIONS`, `LOCALDOMAIN`, `NLSPATH`, `TMPDIR`, `GETCONF_DIR`, `NIS_PATH`,
`RESOLV_HOST_CONF` and `TZDIR`; then exactly one
`TMPDIR=/tmp` is added. Matching is on the name (the bytes before the first `=`), so `XLD_PRELOAD` stays.
bwrap here is not setuid, so glibc's secure-exec cleanup does not run for it or for the command; the
scrub does not rely on the launcher's own startup cleanup either. `TMPDIR` is set explicitly because
glibc's secure-exec strips it from the launcher (it has file caps), so the command would otherwise run
with no `TMPDIR` at all (F12).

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
  pid 1 is `bwrap`, only `lo`, no TCP to 127.0.0.1:3000, nested `unshare(CLONE_NEWUSER)` fails. Step B
  is spawned with `LD_PRELOAD=/nonexistent.so`; the probe checks `LD_PRELOAD` and every `LD_*` name are
  gone and `TMPDIR` is `/tmp`.
- Socket (step C, after B passes): the engine creates `/run/mw-sbx/selftest-<pid>-<hex>` and a node
  server on `egress.sock` in it that answers `k`, with the modes and group above, then runs
  `mw-sbx -- mw-sbx-probe --connect <socket>` with `MW_SBX_SPEC=ro <dir>`. The probe connects, reads `k`,
  and fails to create a file beside the socket. The directory is removed afterwards. If `/run/mw-sbx`
  is missing or unusable the sandbox is unavailable (`selftest_failed`, the reason names the errno code).
- Git worktree (step D, C12.1, after C passes): the engine creates `/data/work` and `/data/work/wt` if
  missing (`0750`, group 10002; existing ones are left as they are), then
  `/data/work/wt/selftest-<pid>-<hex>` and its `.git` (`0770`, group 10002) and `.git/config` (`0660`,
  group 10002), and runs `mw-sbx -- mw-sbx-probe --git-wt <wt>` with
  `MW_SBX_SPEC=rw <wt>, rw <wt>/.git, ro <wt>/.git/config, cwd <wt>` (one per line). The probe creates
  and removes a file in `<wt>` and in `.git`, then expects `rename` and `rmdir` of `.git` to fail with
  EBUSY and opening `.git/config` for writing to fail with EROFS. The worktree is removed afterwards;
  the parents stay.

`mw-sbx-test.c` runs during the image build (sandbox stage) and never reaches the runtime image. It
includes `mw-sbx.c` with `realpath` replaced by a lexical canonicaliser, so it needs no fixtures, and
runs each spec in a forked child: the accepted ones exit 0, the refused ones exit 125 with the refusal
line. It also checks the environment scrub against a fixed list.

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
