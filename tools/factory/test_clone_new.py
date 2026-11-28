import fcntl, json, os, re, select, signal, socket, subprocess, sys, tempfile, textwrap, time
from unittest import mock

import test_factory as T

F = T.F
FULL = "special-place-ai-heaven/rerun"
HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_|x-access-token|://[^/\s]*@")
DRIVER = textwrap.dedent("""
    import os, sys
    sys.path.insert(0, os.environ["T_HERE"])
    import factory as F, clones, mirror
    F.GIT = "git"
    F.plan_check = lambda *a: None
    F.api = lambda *a, **k: {"default_branch": "main", "login": "factory-bot"}
    F.MIN_FREE_MEM_GB = 0
    F.MIN_FREE_GB = 0
    F.LOAD_PER_CPU = None
    clones.BACKOFF_S = 0
    kill = os.environ.get("T_KILL")
    clones.step = lambda n: os._exit(137) if n == kill else n
    go = os.environ.get("T_GO")
    while go and not os.path.exists(go):
        pass
    F.cmd_wt(["new", "rerun", os.environ["T_ISSUE"], os.environ["T_CHUNK"], "--clone"])
""")
# A private Linux subreaper retains ownership after a driver dies, including
# commands mirror.run starts in their own sessions and their orphaned children.
SUPERVISOR = textwrap.dedent("""
    import ctypes, os, select, signal, socket, subprocess, sys, time

    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0):  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")
    children = f"/proc/self/task/{os.getpid()}/children"
    control = socket.socket(fileno=int(sys.argv[1]))
    driver = subprocess.Popen([sys.executable, "-I", "-c", sys.argv[2]], stderr=subprocess.STDOUT)
    reported = False

    def report():
        try:
            control.sendall(str(driver.returncode).encode())
        except ConnectionError:
            pass  # The test process itself went away.

    try:
        while True:
            if not reported and driver.poll() is not None:
                report()
                reported = True
            if select.select([control], [], [], None if reported else 0.02)[0]:
                try:
                    cmd = control.recv(32)
                except ConnectionResetError:
                    break  # The test process itself went away.
                if not cmd:
                    break
                driver.send_signal(int(cmd))
    finally:
        if driver.poll() is None:
            driver.kill()
        driver.wait(timeout=3)
        deadline = time.monotonic() + 5
        while True:
            try:
                while os.waitpid(-1, os.WNOHANG)[0]:
                    pass
            except ChildProcessError:
                break  # No children left to fork or be adopted.
            if time.monotonic() >= deadline:
                raise RuntimeError("clone fixture descendants did not exit after SIGKILL")
            with open(children) as f:
                for pid in f.read().split():
                    # Only this process waits on these children. If a child exits
                    # here it remains a zombie, so its PID cannot be recycled.
                    try:
                        os.kill(int(pid), signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            time.sleep(0.01)  # Revisit after further descendants are adopted.
        if not reported:
            report()
""")


class FixtureDriver:
    # Keep the driver's exit and output observable before scope cleanup.
    def __init__(self, env, tmp):
        self.control, child = socket.socketpair(type=socket.SOCK_SEQPACKET)
        try:
            with child:
                self.stdout = tempfile.TemporaryFile(mode="w+t", dir=tmp)
                try:
                    self.supervisor = subprocess.Popen(
                        [sys.executable, "-I", "-c", SUPERVISOR, str(child.fileno()), DRIVER],
                        env=env, stdout=self.stdout, pass_fds=(child.fileno(),))
                except BaseException:
                    self.stdout.close()
                    raise
        except BaseException:
            self.control.close()
            raise
        self.returncode = self.output = None

    def poll(self):
        try:
            return self.wait(timeout=0)
        except subprocess.TimeoutExpired:
            return None

    def wait(self, timeout=None):
        if self.returncode is None:
            if not select.select([self.control], [], [], timeout)[0] and timeout is not None:
                raise subprocess.TimeoutExpired("clone fixture driver", timeout)
            status = self.control.recv(32)
            if not status:
                raise RuntimeError("clone fixture supervisor exited without reporting driver status")
            self.returncode = int(status)
        return self.returncode

    def communicate(self, input=None, timeout=None):
        if input is not None:
            raise ValueError("clone fixture driver has no stdin pipe")
        self.wait(timeout=timeout)
        if self.output is None:
            self.stdout.seek(0)
            self.output = self.stdout.read()
            self.stdout.close()
        return self.output, None

    def kill(self):
        self.control.sendall(str(int(signal.SIGKILL)).encode())

    def terminate(self):
        self.control.sendall(str(int(signal.SIGTERM)).encode())

    def close(self):
        if self.control.fileno() < 0:
            return
        try:
            self.control.shutdown(socket.SHUT_WR)
            if self.supervisor.wait(timeout=10) != 0:
                raise RuntimeError("clone fixture supervisor failed to reap its children")
            self.wait(timeout=0)
        finally:
            self.control.close()
            self.stdout.close()


PNPM = ("#!/bin/sh\n[ -n \"$T_KILL_PNPM\" ] && kill -9 $PPID\n"
        "if [ -n \"$T_SLOW_PNPM\" ]; then\n"
        "  mkdir \"$T_SLOW_PNPM/in\" 2>/dev/null || touch \"$T_SLOW_PNPM/overlap\"\n"
        "  if [ -n \"$T_PNPM_TERM_GATE\" ]; then\n"
        "    exec 3<> \"$T_PNPM_TERM_GATE\"\n"
        "    trap 'rmdir \"$T_SLOW_PNPM/in\"; touch \"$T_SLOW_PNPM/term\"; exit 143' TERM\n"
        "    touch \"$T_SLOW_PNPM/started\"\n"
        "    read -r unused <&3\n"
        "  else\n"
        "    sleep 2 & s=$!\n"
        "    touch \"$T_SLOW_PNPM/started\"\n"
        "    wait $s\n"
        "  fi\n"
        "  rmdir \"$T_SLOW_PNPM/in\" 2>/dev/null\n"
        "fi\n"
        "mkdir -p node_modules && echo ok > node_modules/.ok\n")


class CloneCase(T.FactoryCase):
    def setUp(self):
        super().setUp()
        import clones, mirror
        self.C, self.M = clones, mirror
        gh = os.path.join(self.tmp, "github.com", "special-place-ai-heaven")
        os.makedirs(gh)
        os.symlink(self.origin, os.path.join(gh, "rerun.git"))
        self.github = "file://" + self.tmp + "/github.com/"
        seed = os.path.join(self.tmp, "seed")
        T.write(seed, "pnpm-lock.yaml", "lockfileVersion: 9\n")
        T.git(seed, "add", "-A")
        T.git(seed, "commit", "--quiet", "-m", "lock")
        T.git(seed, "push", "--quiet", self.origin, "HEAD:refs/heads/dev")
        bindir = os.path.join(self.tmp, "bin")
        os.makedirs(bindir)
        with open(os.path.join(bindir, "pnpm"), "w") as f:
            f.write(PNPM)
        os.chmod(os.path.join(bindir, "pnpm"), 0o755)
        self.env = dict(os.environ, T_HERE=HERE, FACTORY_WORK=F.WORK, FACTORY_GITHUB_URL=self.github,
                        PATH=bindir + os.pathsep + os.environ.get("PATH", ""), FACTORY_RUN="run-a",
                        GH_TOKEN="ghp_" + "Z" * 36, GIT_CONFIG_NOSYSTEM="1")
        for k, v in (("GITHUB", self.github),):
            p = mock.patch.object(mirror, k, v)
            p.start()
            self.addCleanup(p.stop)

    def spawn(self, chunk="1", issue="7", **extra):
        env = dict(self.env, T_ISSUE=issue, T_CHUNK=chunk, **extra)
        p = FixtureDriver(env, self.tmp)
        self.addCleanup(self.reap_driver, p)
        return p

    @staticmethod
    def reap_driver(p):
        p.close()

    def new(self, chunk="1", issue="7", **extra):
        p = self.spawn(chunk, issue, **extra)
        out = p.communicate(timeout=120)[0]
        return p.returncode, out

    def folder(self, chunk="1", issue="7"):
        return os.path.join(F.WT, T.REPO, "%s-%s" % (issue, chunk))

    def assert_ready(self, path, chunk="1", issue="7"):
        self.assertTrue(os.path.isdir(os.path.join(path, ".git")))
        self.assertTrue(os.path.isfile(os.path.join(path, ".git", "factory-ready")))
        self.assertTrue(os.path.isfile(os.path.join(path, ".git", "factory-created")))
        self.assertFalse(os.path.exists(os.path.join(path, ".git", "objects", "info", "alternates")))
        self.assertEqual(T.git(path, "remote", "get-url", "origin"), self.github + FULL + ".git")
        self.assertEqual(T.git(path, "rev-parse", "--abbrev-ref", "HEAD"), "chunk/%s-%s" % (issue, chunk))
        self.assertEqual(T.git(path, "config", "branch.chunk/%s-%s.factorybase" % (issue, chunk)), "dev")
        self.assertTrue(os.path.isfile(os.path.join(path, "node_modules", ".ok")))
        with open(F.reg_path(T.REPO, "%s-%s" % (issue, chunk))) as f:
            self.assertEqual(json.load(f)["checkout"], "clone")
        cwd = os.getcwd()
        try:
            os.chdir(path)
            self.assertEqual(F.wt_context()[1:5], (FULL, "chunk/%s-%s" % (issue, chunk), "dev", issue))
        finally:
            os.chdir(cwd)


class CloneNew(CloneCase):
    def test_clone_from_github_when_there_is_no_mirror(self):
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assertIn("checkout clone", out)
        self.assert_ready(self.folder())
        self.assertEqual(T.git(self.folder(), "rev-parse", "HEAD"), self.remote_sha("refs/heads/dev"))

    def test_a_new_clone_commits_as_the_account_of_the_token_when_no_identity_is_set(self):
        self.env["GIT_CONFIG_GLOBAL"] = os.devnull
        code, out = self.new()
        self.assertEqual(code, 0, out)
        p = self.folder()
        self.assertEqual((T.git(p, "config", "--local", "user.name"), T.git(p, "config", "--local", "user.email")),
                         ("factory-bot", "factory-bot@users.noreply.github.com"))
        self.commit(p, "first.txt")

    def test_clone_from_the_mirror_survives_the_mirror_being_pruned_and_removed(self):
        self.C.set_mode("clone", "test")
        self.call(lambda _: self.M.refresh(FULL), [])
        code, out = self.new()
        self.assertEqual(code, 0, out)
        m = self.M.path("rerun")
        T.git(m, "gc", "--quiet", "--prune=now")
        import shutil
        shutil.rmtree(m)
        p = self.folder()
        for k, v in (("user.name", "t"), ("user.email", "t@localhost"), ("commit.gpgsign", "false")):
            T.git(p, "config", k, v)
        self.commit(p, "after.txt")
        T.git(p, "fsck", "--no-progress")
        T.git(p, "push", "--quiet", "origin", "chunk/7-1")
        self.assertTrue(self.remote_sha("refs/heads/chunk/7-1"))

    def test_a_mirror_behind_github_still_gives_todays_base(self):
        self.C.set_mode("clone", "test")
        self.call(lambda _: self.M.refresh(FULL), [])
        seed = os.path.join(self.tmp, "seed")
        new = self.commit(seed, "later.txt")
        T.git(seed, "push", "--quiet", self.origin, "HEAD:refs/heads/dev")
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assertEqual(T.git(self.folder(), "rev-parse", "HEAD"), new)

    def test_github_unreachable_starts_from_the_mirror_and_says_so(self):
        self.C.set_mode("clone", "test")
        self.call(lambda _: self.M.refresh(FULL), [])
        os.remove(os.path.join(self.tmp, "github.com", "special-place-ai-heaven", "rerun.git"))
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assertIn("base from the mirror at", out)

    def test_github_unreachable_and_no_mirror_is_transient(self):
        os.remove(os.path.join(self.tmp, "github.com", "special-place-ai-heaven", "rerun.git"))
        code, out = self.new()
        self.assertEqual(code, 3, out)
        self.assertIn("TRANSIENT: ", out)
        self.assertFalse(os.path.exists(self.folder()))

    def test_no_token_lands_in_the_clone(self):
        code, out = self.new()
        self.assertEqual(code, 0, out)
        g = os.path.join(self.folder(), ".git")
        for f in ("config", "FETCH_HEAD", "packed-refs"):
            if os.path.isfile(os.path.join(g, f)):
                with open(os.path.join(g, f)) as fh:
                    self.assertIsNone(TOKEN.search(fh.read()), f)
        self.assertIsNone(TOKEN.search(T.git(self.folder(), "remote", "-v")))

    def test_a_credential_in_the_github_url_is_refused_and_lands_in_no_file(self):
        tok = "ghp_" + "Q" * 36
        code, out = self.new(FACTORY_GITHUB_URL="file://x-access-token:%s@localhost%s/github.com/" % (tok, self.tmp))
        self.assertEqual(code, 2, out)
        self.assertIn("REFUSED: ", out)
        self.assertNotIn(tok, out)
        for d, _, fs in os.walk(F.WORK):
            for f in fs:
                with open(os.path.join(d, f), "rb") as fh:
                    self.assertNotIn(tok.encode(), fh.read(), os.path.join(d, f))

    def test_a_failed_github_fetch_of_a_job_branch_base_is_transient(self):
        self.C.set_mode("clone", "test")
        self.call(lambda _: self.M.refresh(FULL), [])
        T.git(self.origin, "update-ref", "-d", "refs/heads/dev")
        code, out = self.new()
        self.assertEqual(code, 3, out)
        self.assertIn("TRANSIENT: ", out)
        self.assertNotIn("Traceback", out)

    def test_a_second_run_on_a_ready_clone_says_exists(self):
        self.new()
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assertIn("EXISTS ", out)

    def test_a_live_lease_of_another_run_is_transient_and_changes_nothing(self):
        os.makedirs(os.path.join(F.STATE, "jobs"))
        with open(os.path.join(F.STATE, "jobs", "rerun-7-1.owner"), "w") as f:
            json.dump({"run": "run-b", "since": "2026-11-16T10:00:00Z"}, f)
        with open(os.path.join(F.STATE, "jobs", "rerun-7-1.lock"), "a") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            t = time.time()
            code, out = self.new()
        self.assertEqual(code, 3, out)
        self.assertIn("owned by run run-b since 2026-11-16T10:00:00Z", out)
        self.assertLess(time.time() - t, 30)
        self.assertFalse(os.path.exists(self.folder()))

    def test_the_ceiling_refuses_a_new_folder(self):
        for c in ("2", "3"):
            os.makedirs(self.folder(c))
        with mock.patch.object(self.C, "CEILING", 2):
            code, out = self.call(lambda _: self.C.new(FULL, "7", "1", None, "t", "main"), [])
        self.assertEqual(code, 2, out)
        self.assertIn("ceiling of 2 job folders", out)

    def test_eight_at_once_all_finish_and_share_nothing(self):
        go = os.path.join(self.tmp, "go")
        ps = [self.spawn(str(i), T_GO=go) for i in range(1, 9)]
        time.sleep(1)
        open(go, "w").close()
        outs = [(p.communicate(timeout=180)[0], p.returncode) for p in ps]
        for out, code in outs:
            self.assertEqual(code, 0, out)
        dirs = [self.folder(str(i)) for i in range(1, 9)]
        for i, p in enumerate(dirs, 1):
            self.assert_ready(p, chunk=str(i))
        self.assertEqual(len({os.path.realpath(os.path.join(p, ".git")) for p in dirs}), 8)
        self.assertFalse(os.path.exists(os.path.join(F.STATE, "builders.lock")))


class KillAtEveryStep(CloneCase):
    def wait_for(self, f, p=None):
        for _ in range(200):
            if os.path.exists(f):
                return
            if p is not None and p.poll() is not None:
                self.fail(p.communicate(timeout=10)[0])
            time.sleep(0.05)
        self.fail("never appeared: " + f)

    def check(self, **kill):
        code, out = self.new(**kill)
        self.assertIn(code, (137, -9), out)
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assert_ready(self.folder())

    def test_killed_after_the_clone(self):
        self.check(T_KILL="cloned")

    def test_killed_after_the_origin_is_set(self):
        self.check(T_KILL="origin")

    def test_killed_after_the_fetch(self):
        self.check(T_KILL="fetched")

    def test_killed_after_the_branch(self):
        self.check(T_KILL="branched")

    def test_killed_before_the_rename_leaves_nothing_visible(self):
        code, out = self.new(T_KILL="branched")
        self.assertEqual(code, 137, out)
        self.assertFalse(os.path.exists(self.folder()))

    def test_killed_before_the_rename_leaves_no_temporary_clone_once_the_job_is_made(self):
        code, out = self.new(T_KILL="branched")
        self.assertEqual(code, 137, out)
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assertEqual(os.listdir(self.C.tmp_root()), [])

    def test_killed_after_the_clone_from_the_mirror(self):
        self.C.set_mode("clone", "test")
        self.call(lambda _: self.M.refresh(FULL), [])
        code, out = self.new(T_KILL="cloned")
        self.assertEqual(code, 137, out)
        self.assertEqual(T.git(os.path.join(self.C.tmp_root(), "rerun-7-1"), "remote", "get-url", "origin"), self.M.path("rerun"))
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assert_ready(self.folder())

    def test_killed_after_the_fetch_from_the_mirror(self):
        self.C.set_mode("clone", "test")
        self.call(lambda _: self.M.refresh(FULL), [])
        self.check(T_KILL="fetched")

    def test_a_hard_kill_while_pnpm_runs_never_gives_two_installs_at_once(self):
        d = os.path.join(self.tmp, "pnpm")
        os.makedirs(d)
        p = self.spawn(T_SLOW_PNPM=d)
        self.wait_for(os.path.join(d, "started"))
        p.kill()
        p.communicate(timeout=30)
        for _ in range(40):
            code, out = self.new(T_SLOW_PNPM=d)
            if code != 3:
                break
            self.assertIn("owned by run", out)
            time.sleep(0.25)
        self.assertEqual(code, 0, out)
        self.assertFalse(os.path.exists(os.path.join(d, "overlap")))
        self.assert_ready(self.folder())

    def test_sigterm_while_pnpm_runs_reaches_pnpm_and_is_waited_for(self):
        d = os.path.join(self.tmp, "pnpm")
        os.makedirs(d)
        gate = os.path.join(d, "gate")
        os.mkfifo(gate)
        p = self.spawn(T_SLOW_PNPM=d, T_PNPM_TERM_GATE=gate)

        self.wait_for(os.path.join(d, "started"), p)
        p.terminate()
        out = p.communicate(timeout=30)[0]
        self.assertEqual(p.returncode, 143, out)
        self.assertTrue(os.path.exists(os.path.join(d, "term")))
        self.assertFalse(os.path.exists(os.path.join(d, "in")))
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assert_ready(self.folder())

    def test_killed_after_the_rename(self):
        self.check(T_KILL="renamed")

    def test_killed_during_the_dependency_install(self):
        self.check(T_KILL_PNPM="1")

    def test_killed_after_the_install_before_the_stamp(self):
        self.check(T_KILL="installed")


class RepoNames(T.FactoryCase):
    def test_a_repository_name_that_leaves_the_work_folder_is_refused(self):
        for name in ("special-place-ai-heaven/..", "special-place-ai-heaven/.", "..", "special-place-ai-heaven/a/b",
                     "special-place-ai-heaven/", "special-place-ai-heaven/a b"):
            code, out = self.call(F.repo_full, name)
            self.assertEqual(code, 2, name + " " + out)
        self.assertEqual(F.repo_full("rerun"), FULL)
        self.assertEqual(F.repo_full("special-place-ai-heaven/re.run-x_1"), "special-place-ai-heaven/re.run-x_1")


class JobClonesAreFenced(CloneCase):
    def test_the_github_clone_allows_only_https_and_the_mirror_clone_only_file(self):
        calls = []

        class Git:
            def __init__(self, cmd, env=None, **_):
                calls.append((cmd, env or {}))
                self.args, self.pid = cmd, 0
                self.returncode = 0 if "for-each-ref" in cmd else 128

            def communicate(self, timeout=None):
                return ("abc commit\trefs/heads/dev\n", "") if self.returncode == 0 else ("", "fatal: Repository not found")
        os.makedirs(self.M.path("rerun"))
        with mock.patch.object(self.M, "GITHUB", "https://github.com/"), mock.patch.object(self.C, "mode", lambda: "clone"), \
                mock.patch.object(self.M.subprocess, "Popen", Git):
            code, out = self.call(lambda _: self.C.make(FULL, "rerun", "7-1", "chunk/7-1", None, "main"), [])
        self.assertEqual(code, 3, out)
        clones = [(cmd, env) for cmd, env in calls if "clone" in cmd]
        self.assertEqual([env.get("GIT_ALLOW_PROTOCOL") for _, env in clones], ["file", "https"])
        self.assertIn("protocol.file.allow=always", clones[0][0])
        self.assertIn("protocol.file.allow=never", clones[1][0])
        self.assertTrue(all(env.get("GIT_LFS_SKIP_SMUDGE") == "1" for _, env in clones))
        self.assertNotIn("Repository not found", out)

    def test_a_job_clone_runs_no_hooks(self):
        code, out = self.new()
        self.assertEqual(code, 0, out)
        self.assertEqual(T.git(self.folder(), "config", "--local", "core.hooksPath"), "/dev/null")
