import os, subprocess, tempfile


def _git(cwd, *a):
    return subprocess.run(["git", *a], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class Reader:
    def __init__(self, root):
        self.root = os.path.realpath(root)

    def open(self, rel, mode="r"):
        if mode.strip("rbt") != "":
            raise PermissionError("reader is read-only")
        p = os.path.realpath(os.path.join(self.root, rel))
        if p != self.root and not p.startswith(self.root + os.sep):
            raise PermissionError("path outside checkout")
        return open(p, mode)


class UnverifiedCheckout(ValueError):
    pass


class Checkout:
    def __init__(self, path, url, base):
        self.path, self.url, self.base = path, url, base

    def ensure(self):
        if not os.path.isdir(os.path.join(self.path, ".git")):
            os.makedirs(self.path, exist_ok=True)
            _git(self.path, "init", "-q")
            _git(self.path, "remote", "add", "origin", self.url)
        self.verify_origin()
        _git(self.path, '-c', 'http.followRedirects=false', 'fetch', '-q', 'origin')
        _git(self.path, "checkout", "-qf", "--detach", self.base)
        return self.path

    def verify_origin(self):
        if any(_git(self.path, 'remote', 'get-url', *flags, '--all', 'origin').splitlines() != [self.url]
               for flags in ((), ('--push',))):
            raise UnverifiedCheckout('unexpected checkout origin')

    def proves_patch(self, head, patch):
        self.verify_origin()
        with tempfile.TemporaryDirectory() as directory:
            env = dict(os.environ, GIT_INDEX_FILE=os.path.join(directory, 'index'))
            def git(*args, data=None):
                return subprocess.run(['git', *args], cwd=self.path, env=env, input=data,
                                      capture_output=True, check=True).stdout.strip()
            try:
                git('read-tree', self.base)
                git('apply', '--cached', '-', data=patch.encode('utf-8'))
                return git('write-tree') == git('rev-parse', '--verify', head + '^{tree}')
            except subprocess.CalledProcessError:
                return False

    def tree(self, revision):
        self.verify_origin()
        if _git(self.path, 'rev-parse', '--verify', revision + '^{commit}') != revision:
            raise UnverifiedCheckout('unexpected commit')
        return _git(self.path, 'rev-parse', '--verify', revision + '^{tree}')

    def matches(self, head):
        self.verify_origin()
        if _git(self.path, 'rev-parse', 'HEAD') != self.base:
            return False
        _git(self.path, 'add', '-A')
        return _git(self.path, 'write-tree') == _git(self.path, 'rev-parse', head + '^{tree}')

    def reader(self):
        for d, _, fs in os.walk(self.path):
            for f in fs if ".git" not in d.split(os.sep) else ():
                p = os.path.join(d, f)
                os.chmod(p, os.stat(p).st_mode & ~0o222)
        return Reader(self.path)
