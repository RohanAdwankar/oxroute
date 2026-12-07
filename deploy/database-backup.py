"""Compressed SQLite snapshots and review-only deployment rollback."""
from contextlib import closing
import gzip
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

HEADROOM = 1024**3
CHUNK = 8 * 1024**2


def check_volume(path, expected=None):
    if expected is None:
        expected = os.environ.get('OXROUTE_BACKUP_DEVICE')
    if expected is not None and path.stat().st_dev != int(expected):
        raise RuntimeError('Backup destination filesystem changed')


def select_root(candidates):
    requested = os.environ.get('OXROUTE_BACKUP_ROOT')
    if requested is not None:
        if not requested:
            raise RuntimeError('Backup destination is empty')
        root = Path(requested).expanduser().resolve(strict=True)
        if not root.is_dir():
            raise RuntimeError('Backup destination is not a directory')
    else:
        root = max(map(Path, candidates), key=lambda path: shutil.disk_usage(path).free)
    device = root.stat().st_dev
    room(root)
    check_volume(root, device)
    return root, device


def room(path):
    check_volume(path)
    if shutil.disk_usage(path).free < HEADROOM:
        raise RuntimeError('Backup would consume deployment disk headroom')


def digest(stream):
    result = hashlib.sha256()
    while block := stream.read(CHUNK):
        result.update(block)
    return result.digest()


def reviews_path(archive):
    return archive.with_name('reviews.jsonl.gz')


def write_snapshot(snapshot, saved, archive):
    if saved.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
        raise RuntimeError('Database snapshot failed integrity validation')
    with gzip.open(reviews_path(archive), 'wt', compresslevel=1) as reviews:
        for key, value in saved.execute("SELECT key,value FROM kv WHERE key GLOB 'review:*'"):
            reviews.write(json.dumps([key, value]) + '\n')
            room(archive.parent)
    original = hashlib.sha256()
    with snapshot.open('rb') as source, gzip.open(archive, 'wb', compresslevel=1) as destination:
        while block := source.read(CHUNK):
            room(archive.parent)
            original.update(block)
            destination.write(block)
    with gzip.open(archive, 'rb') as restored:
        if original.digest() != digest(restored):
            raise RuntimeError('Compressed database restore verification failed')
    room(archive.parent)
    print(f'Compressed and restore-verified {snapshot.stat().st_size / 1024**2:.1f} MiB to {archive.stat().st_size / 1024**2:.1f} MiB')


def backup(database, archive):
    # Online callers retain a consistent copy, including WAL and virtual indexes.
    with tempfile.TemporaryDirectory(dir=archive.parent) as temporary:
        snapshot = Path(temporary) / 'snapshot.sqlite3'
        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as source, closing(sqlite3.connect(snapshot)) as saved:
            source.execute('BEGIN')
            source.execute('SELECT count(*) FROM sqlite_schema').fetchone()
            source.backup(saved, pages=256, progress=lambda *_: room(archive.parent))
        with closing(sqlite3.connect(snapshot.as_uri() + '?mode=ro', uri=True)) as saved:
            write_snapshot(snapshot, saved, archive)


def backup_stopped(database, archive):
    room(archive.parent)
    # The deployment caller stops writers before taking this storage-bounded image.
    with closing(sqlite3.connect(database.as_uri() + '?mode=rw', uri=True, timeout=0, isolation_level=None)) as saved:
        if saved.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] != 0:
            raise RuntimeError('Database is busy; stop writers before backing up')
        saved.execute('BEGIN EXCLUSIVE')
        wal = database.with_name(database.name + '-wal')
        if wal.exists() and wal.stat().st_size:
            raise RuntimeError('Database changed before the backup lock; retry after writers stop')
        write_snapshot(database, saved, archive)


def restore_reviews(database, archive):
    check_volume(archive.parent)
    # One transaction also rolls back all writes if gzip detects corruption.
    with sqlite3.connect(database) as current, gzip.open(reviews_path(archive), 'rt') as reviews:
        for line in reviews:
            key, value = json.loads(line)
            row = current.execute('SELECT value FROM kv WHERE key=? AND json_valid(value) AND json_valid(?)', (key, value)).fetchone()
            if row:
                saved, live = json.loads(value), json.loads(row[0])
                if isinstance(saved, dict) and isinstance(live, dict):
                    saved.update({field: live[field] for field in ('approvedAt', 'feedback') if field in live})
                    value = json.dumps(saved)
            current.execute('INSERT OR REPLACE INTO kv (key,value) VALUES (?,?)', (key, value))


if __name__ == '__main__':
    action, database, archive = sys.argv[1:]
    {'backup': backup, 'backup-stopped': backup_stopped, 'restore-reviews': restore_reviews}[action](Path(database).resolve(), Path(archive).resolve())
