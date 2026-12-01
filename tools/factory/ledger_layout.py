import os
from pathlib import Path
import shutil
import stat


DB = 'ledger.db'
FILES = (DB + '-wal', DB + '-shm', DB)
BLOCK = 1024 * 1024


def require(condition, message):
    if not condition:
        raise RuntimeError('ledger migration held: ' + message)


def entries(directory, *, private_root=False):
    require(directory.is_dir() and not directory.is_symlink(), 'not a real ledger directory')
    names = {p.name for p in directory.iterdir() if not private_root or p.name in (*FILES, DB + '-journal')}
    require(names <= set(FILES), 'unexpected entry or rollback journal')
    for name in names:
        require(stat.S_ISREG((directory / name).lstat().st_mode), 'not a regular ledger file')
    return names


def sync_dir(directory):
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def coherent(directory, names):
    require(DB in names and (DB + '-wal' in names or DB + '-shm' not in names), 'orphaned sidecars or missing database')
    with (directory / DB).open('rb') as db:
        require(db.read(16) == b'SQLite format 3\0', 'missing SQLite header')


def copy_member(source, target):
    with source.open('rb') as src:
        if target.exists():
            require(target.stat().st_nlink == 1, 'destination has another name')
            with target.open('rb') as dst:
                while block := src.read(BLOCK):
                    require(dst.read(len(block)) == block, 'existing destination differs; originals retained')
                require(not dst.read(1), 'existing destination is longer')
                os.fsync(dst.fileno())
        else:
            with target.open('xb') as dst:
                shutil.copyfileobj(src, dst, BLOCK)
                dst.flush()
                os.fsync(dst.fileno())


def prepare(root):
    root = Path(root)
    shared = root / 'ledger'
    building = root / '.ledger-snapshot-building'
    pending = root / '.ledger-snapshot-ready'
    archive = root / 'ledger-before-isolation'
    shared.mkdir(mode=0o700, exist_ok=True)
    old, new = entries(root, private_root=True), entries(shared)
    stages = [p for p in (building, pending, archive) if os.path.lexists(p)]
    require(len(stages) <= 1, 'multiple migration snapshots')
    if (not stages and not old) or stages == [archive]:
        require(not old, 'legacy ledger reappeared after installation')
        if stages:
            require(archive.is_dir() and not archive.is_symlink(), 'invalid private snapshot')
        if stages or new:
            coherent(shared, new)
        require(all((shared / name).stat().st_nlink == 1 for name in new), 'unexpected shared hard link')
        return
    if not stages or stages == [building]:
        coherent(root, old)
        require(not new, 'both old and new ledgers exist without a prepared snapshot')
        building.mkdir(mode=0o700, exist_ok=True)
        linked = entries(building)
        require(linked <= old, 'snapshot contains an unknown member')
        for name in old:
            source, saved = root / name, building / name
            require(source.stat().st_nlink == (2 if name in linked else 1), 'unexpected legacy hard link')
            if name in linked:
                require(source.samefile(saved), 'partial snapshot does not match the old ledger')
            else:
                os.link(source, saved)
        sync_dir(building)
        building.rename(pending)
        sync_dir(root)
    frozen = entries(pending)
    coherent(pending, frozen)
    require(old <= frozen and new <= frozen, 'ledger does not match prepared snapshot')
    for name in frozen:
        saved = pending / name
        require(saved.stat().st_nlink == (2 if name in old else 1), 'unexpected snapshot link count')
        require(name not in old or saved.samefile(root / name), 'legacy file changed during migration')
    for name in FILES:
        if name in frozen:
            copy_member(pending / name, shared / name)
    sync_dir(shared)
    for name in old:
        (root / name).unlink()
    sync_dir(root)
    pending.rename(archive)
    sync_dir(root)
