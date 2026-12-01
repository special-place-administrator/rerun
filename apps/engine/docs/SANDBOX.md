# Coworker sandbox

Operator steps: `deploy/vps/SANDBOX.md`. Nothing calls the launcher yet except `rerun sandbox-selftest`.

## Launcher (`apps/engine/sandbox/mw-sbx.c`)

Installed as `/usr/local/libexec/mw-sbx`, `root:rerun 0750`, file caps `cap_setuid,cap_setgid=ep`. Every
constant (uid/gid 10002, bwrap and probe paths, `/data`) is compiled in; nothing comes from env or argv.
Modes: `mw-sbx --selftest` or `mw-sbx -- <cmd> [args...]`. Sequence:

1. `close_range(3, ~0U, 0)` first, so no descriptor of the engine (sockets, database files) reaches the
   sandbox, whatever the caller leaked.
2. `umask(0002)`, check the mode, copy then unset `MW_SBX_SPEC`.
3. Run mode: parse and check the spec, and pin every source by fd (below), as rerun before the uid
   drop. Selftest mode: record the inodes of the six `/proc/self/ns/*` before the uid drop, so the
   probe can prove it got new ones.
4. `setgroups([10002])`, `setresgid`, `setresuid` to 10002, then `capset` all-zero. The capset is
   required: going from 1000 to 10002 never passes through uid 0, so the kernel keeps the file caps in
   the permitted set. `PR_SET_NO_NEW_PRIVS` comes after the capset.
5. Check the verifier binary (below), then assert the result (uids, gids, groups, empty caps, NNP=1,
   fds 3 to 3+n-1 are exactly the n bind fds in spec order and inheritable, fd 3+n is closed), then
   `execve` bwrap with the scrubbed environment (below).

Exit 125 with one stderr line `mw-sbx: refused: <step>: <detail>` means refused. A caller never retries
a refused command without the sandbox; there is no plain-exec fallback.

## Spec (`MW_SBX_SPEC`)

Lines `ro <path>`, `rw <path>`, `cwd <path>`, one space, empty lines ignored; at most 64 bind lines, one
cwd, each line under 4096 bytes. A path must be absolute and canonical (no symlinks, `.`, `..`, `//`,
trailing `/`, checked by the pinning below), not `/`, and not in `/proc`, `/sys`, `/dev`, `/run`, `/root`, `/boot`, `/tmp`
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

### Source pinning (BRUCE ruling A on #1848 N1)

A path that passes the string policy above is then opened, never resolved by name again: the check and
the bind must name the same object, or a coworker that can write the same tree could swap a component
for a symlink between them and redirect the bind into another job's tree. `pin_source` in `mw-sbx.c`:

- refuses a relative path;
- opens it with `openat2(AT_FDCWD, path, O_PATH|O_NOFOLLOW, RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS)`,
  with no `O_CLOEXEC` because bwrap needs the fd. ENOSYS refuses (`openat2 is not available`), ELOOP
  refuses (`path has a symlink component`), any other error refuses (`path does not resolve (<errno>)`).
  There is no `realpath` and no fallback of any kind;
- reads `/proc/self/fd/N` back and requires it to equal the spec path byte for byte (a buffer of
  `PATH_MAX + 1` that comes back full is a mismatch), else `path is not canonical`. `..` and `.` are
  allowed by openat2 itself; this comparison is what refuses them;
- checks the `fstat` type against the bind kind: the egress kind `/run/mw-sbx/<id>` must be a
  directory (the socket lives inside it, see below), every other `ro`/`rw` bind a directory or a regular
  file, a `cwd` path a directory. A trailing symlink is opened as the link itself by `O_NOFOLLOW` and is
  refused here, like a fifo, a device or a socket (`path type does not match the bind kind`);
- keeps the fd and its `st_dev`/`st_ino`. A `cwd` path (other than the literal `/tmp`) is pinned the same
  way and its fd is closed at once.

The ruling text asked for a socket type on the egress kind; the egress contract here binds the
directory that holds the socket (and the probe relies on that directory being read-only), so the kind
is pinned as a directory instead. A regular file, fifo or socket at `/run/mw-sbx/<id>` is refused.

bwrap gets `--bind-fd N <path>` / `--ro-bind-fd N <path>` instead of `--bind`. bwrap resolves
`/proc/self/fd/N`, mounts it, compares `fstat(fd)` with `lstat(dest)` and dies with exit 1
(`Race condition binding dirfd`) on a mismatch, then closes the fd. Every other fd the launcher opens is
`O_CLOEXEC` or closed, so the bind fds are the only fds bwrap inherits beyond 0-2, and the probe asserts
the command sees only 0, 1 and 2.

The image build asserts its bwrap lists both `--bind-fd FD DEST` and `--ro-bind-fd FD DEST` in
`bwrap --help` and fails otherwise. If a bwrap without them ever runs, every bind step of the selftest
fails with the reason `the image's bwrap does not support --bind-fd: ...`.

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
`/lib64` as symlinks into `/usr`, fresh `/proc`, `/dev` and a tmpfs `/tmp`. The spec binds follow as
`--bind-fd`/`--ro-bind-fd`, then `--chdir`. The sandbox has only `lo`, so it cannot reach the engine on
port 3000. The command bwrap runs is always the verifier, which then runs the real command.

## Verifier (`apps/engine/sandbox/mw-sbx-verify.c`, BRUCE ruling B2)

Source pinning protects the source; a nested dest (`<wt>/.git`, `<wt>/.git/config`) is still resolved by
bwrap inside a tree another live sandbox can write, so a swap there would land the C12 over-binds
somewhere else. The verifier checks, inside the finished mount namespace and before the command runs,
that every dest is the mount the launcher meant.

Installed as `/usr/local/libexec/mw-sbx-verify`, a static binary, `root:root 0755`. The sandbox reaches it
through the fixed `--ro-bind /usr /usr`; no spec line can bind `rw` over `/usr/local` (`RO_ONLY`). Before
the exec of bwrap the launcher opens it `O_PATH|O_CLOEXEC|O_NOFOLLOW` and refuses (step `verify`) unless
it is a regular file owned by `0:0` with no group or other write bit.

Argv, built only by the launcher (nothing travels through the environment):
`mw-sbx-verify <count> {<ro|rw> <dev>:<ino> <dest>}*count -- <cmd> [args...]`. `--selftest` passes count
0 and the probe. The parser is strict: count is decimal 0 to 64, exactly count triples, the flag is `ro`
or `rw`, dev and ino are unsigned decimals that consume the whole field (no sign, space, empty part or
overflow), dest is absolute, then a literal `--` and at least one command word.

For every bind, parent `rw` ones included, in order:

1. open dest with `openat2(O_PATH|O_NOFOLLOW|O_CLOEXEC, RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS)`, so a
   symlink in any component refuses (ENOSYS refuses too);
2. `statx(dest, AT_SYMLINK_NOFOLLOW)` and `statx(fd, "", AT_EMPTY_PATH)`: neither may be a symlink, and
   both must give `makedev(stx_dev_major, stx_dev_minor)` and `stx_ino` equal to the pinned source (a
   bind mount shares the source's superblock, so the host dev and inode are the in-sandbox ones);
3. `STATX_ATTR_MOUNT_ROOT` must be in `stx_attributes_mask` (else `kernel does not report mount roots`)
   and set (else `dest is not a mount root`);
4. for `ro`, `fstatvfs(fd)` must carry `ST_RDONLY` (else `ro bind is not read-only`);
5. close the fd.

Any failure prints `mw-sbx: refused: verify: <detail>: <dest>` and exits 125 without running anything.
Only after every bind passes does it `execvp` the command with the inherited environment; if that exec
fails it prints `mw-sbx-verify: exec failed: <errno>` and exits 127, never 0. It leaves no fd of its own
open. Either way a swap is caught before the command: bwrap dies with exit 1 when the fd and the dest it
mounted differ, and the verifier exits 125 when the dest path no longer leads to that mount.

## Selftest

`src/sandbox/selftest.ts`, run by `rerun sandbox-selftest`. Step A runs `mw-sbx-probe --outer` as rerun;
step B runs `mw-sbx --selftest`, which runs `mw-sbx-probe --inner` as 10002 inside bwrap (through the
verifier with count 0; the verifier execs, so the probe keeps its pid and pid 1 is still bwrap). Step B is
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
  `mw-sbx -- mw-sbx-probe --connect <socket>` with `MW_SBX_SPEC=ro <dir>`. The probe checks it sees only
  fds 0-2 (bwrap closed the bind fd), connects, reads `k`, and fails to create a file beside the socket. The directory is removed afterwards. If `/run/mw-sbx`
  is missing or unusable the sandbox is unavailable (`selftest_failed`, the reason names the errno code).
- Git worktree (step D, C12.1, after C passes): the engine creates `/data/work` and `/data/work/wt` if
  missing (`0750`, group 10002; existing ones are left as they are), then
  `/data/work/wt/selftest-<pid>-<hex>` and its `.git` (`0770`, group 10002) and `.git/config` (`0660`,
  group 10002), and runs `mw-sbx -- mw-sbx-probe --git-wt <wt>` with
  `MW_SBX_SPEC=rw <wt>, rw <wt>/.git, ro <wt>/.git/config, cwd <wt>` (one per line). The probe checks it
  sees only fds 0-2, creates
  and removes a file in `<wt>` and in `.git`, then expects `rename` and `rmdir` of `.git` to fail with
  EBUSY and opening `.git/config` for writing to fail with EROFS. The worktree is removed afterwards;
  the parents stay.
- Swapped dest (step E, B2, after D passes): the engine creates `/data/work/wt/selftest-<pid>-<hex>`
  (`<seg>`) with a directory `real` and a symlink `link -> real`, reads the dev and inode of `<seg>` and
  `real` on the host, and runs `mw-sbx -- mw-sbx-verify 1 <flag> <dev>:<ino> <dest> -- /bin/echo <marker>`
  with `MW_SBX_SPEC=rw <seg>`, so a second verifier runs as the user command inside the real sandbox
  mount namespace. A control case (`rw`, the real id of `<seg>`, dest `<seg>`) must exit 0 and print
  `MW-SWAP-OK`. Then four cases must each exit 125 with a `mw-sbx: refused: verify:` line and never print
  `MW-SWAP-RAN`: the inode of `<seg>` plus one (a renamed or swapped dest), dest `<seg>/link` with the id
  of `real` (a symlink dest), dest `<seg>/real` with its own id (not a mount root), and flag `ro` on
  `<seg>` (an `rw` mount). Scope, honestly: this does not race a real swap during setup; it hands the
  verifier exactly the expectations a swap would violate and proves it refuses them on the real kernel
  and mounts. It is an ordinary user command and can only make the verifier refuse itself. The control
  proves the refusals are not the outer verifier failing. The directory is removed afterwards.

`mw-sbx-test.c` runs during the image build (sandbox stage) and never reaches the runtime image; it
needs no root, network or bwrap. It includes `mw-sbx.c` and `mw-sbx-verify.c` in one unit and replaces
the `MW_SBX_OPENAT2` macro and `readlink`: paths under its own `mkdtemp` tree go to the real syscalls;
the fake `/data`, `/run`, `/app` paths of the spec cases open a real placeholder there (a directory, or a
regular file, fifo or socket when the last component is `file`, `fifo` or `sock`) and read back the
lexically canonical form of the spec path, a component named `link` gives ELOOP and one named `enosys`
gives ENOSYS. Each spec runs in a forked child: the accepted ones exit 0, the refused ones exit 125
with the refusal line. It also pins real paths on the real kernel (symlink component, trailing symlink,
`//`, `/./`, trailing `/`, fifo, socket, a file for the egress and cwd kinds: refused; a directory and a
file: accepted with matching dev:ino and an inheritable fd), runs the verifier's argv parser on valid and
malformed argv, runs the verifier's per-bind check on the real tree (`/` accepted as a mount root; a
plain directory, a symlink, a symlink component and a wrong inode refused), and checks the environment
scrub against a fixed list.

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
