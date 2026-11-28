import os
import shutil
import subprocess
import tempfile


class Unavailable(RuntimeError):
    pass


def _rc(path, cmd, timeout):
    with tempfile.TemporaryDirectory() as root:
        source = os.path.join(root, 'source')
        shutil.copytree(path, source, symlinks=True, ignore=shutil.ignore_patterns('.git'))
        args = ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv']
        for directory in ('/usr', '/bin', '/lib', '/lib64', '/sbin'):
            if os.path.isdir(directory):
                args.extend(('--ro-bind', directory, directory))
        args.extend(('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/home/test',
                     '--bind', source, '/src', '--chdir', '/src', '--setenv', 'HOME', '/home/test',
                     '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin', '--', '/bin/sh', '-c',
                     'printf started; exec "$@" >/dev/null 2>&1', 'done-test', *cmd))
        try:
            p = subprocess.run(args, env={}, cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise Unavailable('isolated done-test did not complete') from e
        if p.stdout != b'started' or not 0 <= p.returncode < 126:
            raise Unavailable('isolated done-test did not execute')
        return p.returncode


def run(base_path, head_path, cmd, timeout=600):
    base, head = _rc(base_path, cmd, timeout), _rc(head_path, cmd, timeout)
    verdict = 'passes_on_base' if base == 0 else 'fails_on_head' if head else 'ok'
    return {'verdict': verdict, 'base': base, 'head': head}
