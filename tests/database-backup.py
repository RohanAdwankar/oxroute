"""Real SQLite snapshot/rollback checks, including uncheckpointed WAL and FTS."""
import gzip
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import zlib

spec = importlib.util.spec_from_file_location('database_backup', Path(__file__).resolve().parents[1] / 'deploy/database-backup.py')
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class DatabaseBackup(unittest.TestCase):
    def test_explicit_destination_never_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            selected, other = root / 'selected', root / 'other'
            selected.mkdir(); other.mkdir()
            with patch.dict(os.environ, {'OXROUTE_BACKUP_ROOT': str(selected)}):
                chosen, device = backup.select_root([other])
                self.assertTrue(chosen.samefile(selected))
                self.assertEqual(device, selected.stat().st_dev)
            for invalid in ('', str(root / 'missing')):
                with patch.dict(os.environ, {'OXROUTE_BACKUP_ROOT': invalid}):
                    with self.assertRaises((RuntimeError, FileNotFoundError)):
                        backup.select_root([other])

    def test_selected_volume_survives_path_replacement(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            candidates = [path for path in (Path('/tmp'), Path('/dev/shm')) if path.is_dir() and path.stat().st_dev != root.stat().st_dev]
            if not candidates:
                self.skipTest('A second filesystem is required for path replacement')
            with tempfile.TemporaryDirectory(dir=candidates[0]) as foreign:
                selected = root / 'selected'
                selected.mkdir()
                with patch.dict(os.environ, {'OXROUTE_BACKUP_ROOT': str(selected)}):
                    path, device = backup.select_root([])
                selected.rename(root / 'retained')
                selected.symlink_to(foreign, target_is_directory=True)
                descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    self.assertNotEqual(os.fstat(descriptor).st_dev, device)
                    with self.assertRaises(RuntimeError):
                        backup.check_volume(path, device)
                    self.assertFalse((path / 'archive.gz').exists())
                finally:
                    os.close(descriptor)

    def test_destination_change_preserves_source_and_recovery_state(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database, archive = root / 'source.sqlite3', root / 'snapshot.gz'
            with sqlite3.connect(database) as live:
                live.executescript("PRAGMA journal_mode=WAL; CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT); INSERT INTO kv VALUES('review:fixture','saved');")
                live.commit()
                device = root.stat().st_dev
                with patch.dict(os.environ, {'OXROUTE_BACKUP_DEVICE': str(device)}):
                    backup.backup_stopped(database, archive)
                live.execute("UPDATE kv SET value='retained correction'"); live.commit()
                wal = root / 'source.sqlite3-wal'
                retained = wal.stat().st_size
                self.assertGreater(retained, 0)
                with patch.dict(os.environ, {'OXROUTE_BACKUP_DEVICE': str(device + 1)}):
                    with self.assertRaises(RuntimeError):
                        backup.backup_stopped(database, root / 'rejected.gz')
                    self.assertEqual(wal.stat().st_size, retained)
                    self.assertFalse((root / 'rejected.gz').exists())
                    with self.assertRaises(RuntimeError):
                        backup.restore_reviews(database, archive)
                self.assertEqual(live.execute('SELECT value FROM kv').fetchone()[0], 'retained correction')
                with patch.dict(os.environ, {'OXROUTE_BACKUP_DEVICE': str(device)}):
                    backup.restore_reviews(database, archive)
                self.assertEqual(live.execute('SELECT value FROM kv').fetchone()[0], 'saved')

    def test_human_decisions_survive_review_rollback(self):
        with tempfile.TemporaryDirectory() as directory:
            database, archive = (Path(directory) / name for name in ('live.sqlite3', 'snapshot.gz'))
            original = {'snapshot': {'files': ['saved evidence']}, 'approvedAt': 1, 'feedback': []}
            with sqlite3.connect(database) as live:
                live.execute('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)')
                live.execute('INSERT INTO kv VALUES (?,?)', ('review:proposal', json.dumps(original)))
                live.commit()
                backup.backup(database, archive)
                feedback = [{'reason': 'Revise the prepared configuration.', 'headCommit': 'saved revision'}]
                for approval in (None, 2):
                    changed = {'snapshot': {'files': []}, 'approvedAt': approval, 'feedback': feedback}
                    live.execute('UPDATE kv SET value=?', (json.dumps(changed),))
                    live.commit()
                    backup.restore_reviews(database, archive)
                    restored = json.loads(live.execute('SELECT value FROM kv').fetchone()[0])
                    self.assertEqual(restored, {**original, 'approvedAt': approval, 'feedback': feedback})

    def test_compressed_snapshot_and_selective_rollback(self):
        with tempfile.TemporaryDirectory() as directory:
            database, archive = (Path(directory) / name for name in ('live.sqlite3', 'snapshot.gz'))
            with sqlite3.connect(database) as live:
                live.executescript('''PRAGMA journal_mode=WAL;
                    CREATE TABLE kv (key TEXT PRIMARY KEY, value BLOB);
                    CREATE TABLE tasks (id TEXT, status TEXT);
                    CREATE VIRTUAL TABLE search USING fts5(text);
                    INSERT INTO kv VALUES ('review:original', 'evidence'), ('setting', 'old');
                    INSERT INTO tasks VALUES ('item', 'done');
                    INSERT INTO search VALUES ('searchable evidence');''')
                payload = b'\x00\xff' + 'Unicode and\nnewlines λ'.encode() * 100000
                live.execute('INSERT INTO kv VALUES (?,?)', ('binary', payload))
                live.commit()
                backup.backup(database, archive)
                self.assertLess(archive.stat().st_size, database.stat().st_size + Path(str(database) + '-wal').stat().st_size)
                restored_path = Path(directory) / 'restored.sqlite3'
                restored_path.write_bytes(gzip.decompress(archive.read_bytes()))
                with sqlite3.connect(restored_path) as restored:
                    self.assertEqual(restored.execute("SELECT value FROM kv WHERE key='binary'").fetchone()[0], payload)
                    self.assertEqual(restored.execute("SELECT text FROM search WHERE search MATCH 'evidence'").fetchall(), [('searchable evidence',)])
                live.executescript("DELETE FROM kv WHERE key LIKE 'review:%'; UPDATE kv SET value='new' WHERE key='setting'; UPDATE tasks SET status='complete';")
                backup.restore_reviews(database, archive)
                self.assertEqual(live.execute("SELECT value FROM kv WHERE key='review:original'").fetchone()[0], 'evidence')
                self.assertEqual(live.execute("SELECT value FROM kv WHERE key='setting'").fetchone()[0], 'new')
                self.assertEqual(live.execute('SELECT status FROM tasks').fetchone()[0], 'complete')
                live.execute("UPDATE kv SET value='current review' WHERE key='review:original'")
                live.commit()
                reviews = backup.reviews_path(archive)
                damaged = bytearray(reviews.read_bytes()); damaged[-9] ^= 1; reviews.write_bytes(damaged)
                with self.assertRaises((OSError, EOFError, RuntimeError, zlib.error)):
                    backup.restore_reviews(database, archive)
                self.assertEqual(live.execute("SELECT value FROM kv WHERE key='review:original'").fetchone()[0], 'current review')
                self.assertEqual(live.execute('SELECT status FROM tasks').fetchone()[0], 'complete')

    def test_stopped_snapshot_preserves_wal_fts_and_binary_data_with_bounded_scratch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database, archive = root / 'live.sqlite3', root / 'snapshot.gz'
            payload = b'\x00\xff' + 'Retained source content λ\n'.encode() * 200000
            with sqlite3.connect(database) as live:
                live.executescript("""PRAGMA journal_mode=WAL;
                    CREATE TABLE kv (key TEXT PRIMARY KEY, value BLOB);
                    CREATE VIRTUAL TABLE search USING fts5(text);
                    INSERT INTO kv VALUES ('review:source', 'retained review');
                    INSERT INTO search VALUES ('searchable source');""")
                live.execute('INSERT INTO kv VALUES (?,?)', ('payload', payload))
                live.commit()
                logical_size = live.execute('PRAGMA page_count').fetchone()[0] * live.execute('PRAGMA page_size').fetchone()[0]
                source_files = {database, root / 'live.sqlite3-wal', root / 'live.sqlite3-shm'}
                budget = logical_size // 4
                original_room = backup.room
                def limited_room(path):
                    used = sum(item.stat().st_size for item in root.rglob('*') if item.is_file() and item not in source_files)
                    self.assertLess(used, budget, 'The stopped backup must fit without a second database image')
                    original_room(path)
                with patch.object(backup, 'room', side_effect=limited_room):
                    backup.backup_stopped(database, archive)
                self.assertLess(archive.stat().st_size, budget)
                restored_path = root / 'restored.sqlite3'
                restored_path.write_bytes(gzip.decompress(archive.read_bytes()))
                with sqlite3.connect(restored_path) as restored:
                    self.assertEqual(restored.execute("SELECT value FROM kv WHERE key='payload'").fetchone()[0], payload)
                    self.assertEqual(restored.execute("SELECT text FROM search WHERE search MATCH 'source'").fetchall(), [('searchable source',)])
                live.execute("UPDATE kv SET value='changed' WHERE key='review:source'")
                live.commit()
                backup.restore_reviews(database, archive)
                self.assertEqual(live.execute("SELECT value FROM kv WHERE key='review:source'").fetchone()[0], 'retained review')
                live.execute("INSERT INTO kv VALUES ('after-backup', 'writer lock released')")
                live.commit()

    def test_stopped_snapshot_refuses_an_active_writer(self):
        with tempfile.TemporaryDirectory() as directory:
            database, archive = (Path(directory) / name for name in ('live.sqlite3', 'snapshot.gz'))
            with sqlite3.connect(database) as live:
                live.executescript('PRAGMA journal_mode=WAL; CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);')
                live.execute("INSERT INTO kv VALUES ('pending', 'uncommitted')")
                with self.assertRaises((sqlite3.OperationalError, RuntimeError)):
                    backup.backup_stopped(database, archive)
                self.assertFalse(archive.exists())
                live.rollback()


if __name__ == '__main__':
    unittest.main()
