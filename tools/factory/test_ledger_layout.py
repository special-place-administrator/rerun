from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from unittest.mock import patch

import ledger_layout
import runner_loop as R


class LedgerLayout(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.shared = self.root / 'ledger'
        self.shared.mkdir()
        self.old = self.root / 'ledger.db'
        self.db = self.shared / 'ledger.db'
        self.cfg = {'store_file': str(self.db), 'triggers': []}

    def open_runner(self):
        return R.open_store(self.cfg)

    def seed(self):
        code = "from store import Store; import sys, os; s=Store(sys.argv[1]); s.set('71','operator','kept'); s.db.execute('PRAGMA wal_checkpoint(TRUNCATE)'); s.set('71','receipt:A','in WAL'); os._exit(0)"
        subprocess.run([sys.executable, '-B', '-c', code, str(self.old)], cwd=Path(R.__file__).parent, check=True)
        return {p.name:p.read_bytes() for p in (self.old, self.root / 'ledger.db-wal', self.root / 'ledger.db-shm')}

    def test_crashed_legacy_writer_wal_survives_two_starts(self):
        expected = self.seed()
        with closing(sqlite3.connect(self.old.as_uri() + '?immutable=1', uri=True)) as base:
            self.assertEqual(base.execute('SELECT k FROM kv').fetchall(), [('operator',)])
        R.T.save_tokens(str(self.root / 'trigger-tokens.json'), {'example':'synthetic'})
        for _ in range(2):
            with closing(self.open_runner()) as s:
                self.assertEqual(s.get_all('71'), {'operator':'kept', 'receipt:A':'in WAL'})
                self.assertEqual(set(p.name for p in self.shared.iterdir()), set(expected))
        for name, content in expected.items():
            self.assertFalse((self.root / name).exists())
            self.assertEqual((self.root / 'ledger-before-isolation' / name).read_bytes(), content)
        self.assertEqual(R.T.load_tokens(self.root / 'trigger-tokens.json'), {'example':'synthetic'})

    def test_legacy_writer_excludes_migration_and_new_writer_excludes_legacy(self):
        with closing(R.S.Store(str(self.old))), self.assertRaisesRegex(RuntimeError, 'locked'):
            self.open_runner()
        with closing(self.open_runner()), self.assertRaisesRegex(RuntimeError, 'locked'):
            R.S.Store(str(self.old))

    def test_restart_resumes_the_verified_snapshot_not_an_unrelated_partial_file(self):
        self.seed()
        copy = ledger_layout.copy_member
        def interrupt(source, target):
            if target.name == 'ledger.db-shm':
                raise InterruptedError('before second member')
            copy(source, target)
        with patch.object(ledger_layout, 'copy_member', interrupt), self.assertRaises(InterruptedError):
            self.open_runner()
        conflicting = self.shared / 'ledger.db-shm'
        conflicting.write_bytes(b'conflict')
        with self.assertRaisesRegex(RuntimeError, 'destination differs'):
            self.open_runner()
        self.assertEqual(conflicting.read_bytes(), b'conflict')
        self.assertTrue(self.old.exists())
        conflicting.rename(self.root / 'quarantined-fixture')
        with closing(self.open_runner()) as s:
            self.assertEqual(s.get_all('71')['receipt:A'], 'in WAL')
            s.set('71', 'receipt:A', 'newer')
        with closing(self.open_runner()) as s:
            self.assertEqual(s.get_all('71')['receipt:A'], 'newer')

    def test_missing_live_volume_after_relocation_never_replays_the_archive(self):
        self.seed()
        self.open_runner().close()
        self.shared.rename(self.root / 'detached')
        self.shared.mkdir()
        with self.assertRaisesRegex(RuntimeError, 'missing database'):
            self.open_runner()
        self.assertFalse(self.db.exists())

    def test_symlinks_and_hardlinks_are_not_exported_as_receipts(self):
        token = self.root / 'trigger-tokens.json'
        R.T.save_tokens(str(token), {'fixture':'synthetic'})
        for link in (self.old.symlink_to, self.old.hardlink_to):
            link(token)
            with self.assertRaises(RuntimeError):
                self.open_runner()
            self.assertEqual(list(self.shared.iterdir()), [])
            self.old.unlink()

    def test_mixed_or_orphan_files_do_not_create_a_new_history(self):
        for old, new in [('ledger.db','ledger.db'), ('ledger.db','ledger.db-wal'), ('ledger.db-wal',None),
                         (None,'ledger.db-shm'), ('ledger.db-journal',None), (None, 'trigger-tokens.json')]:
            with self.subTest(old=old,new=new):
                paths = ([self.root / old] if old else []) + ([self.shared / new] if new else [])
                for path in paths:
                    path.write_bytes(b'original')
                with self.assertRaises(RuntimeError):
                    self.open_runner()
                self.assertEqual([p.read_bytes() for p in paths], [b'original'] * len(paths))
                for path in paths:
                    path.unlink()
