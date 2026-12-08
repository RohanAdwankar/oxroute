"""Restore a sealed frontend payload without a runtime network dependency."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import uuid

RUNTIME_ROOT = Path('/dev/shm') / f'oxroute-web-{os.getuid()}'


def available_memory():
    available = next(int(line.split()[1]) * 1024 for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:'))
    relative = next(line.split(':', 2)[2] for line in Path('/proc/self/cgroup').read_text().splitlines() if line.startswith('0::'))
    group = Path('/sys/fs/cgroup') / relative.lstrip('/')
    while group != Path('/sys/fs/cgroup'):
        limit = (group / 'memory.max').read_text().strip()
        if limit != 'max':
            available = min(available, int(limit) - int((group / 'memory.current').read_text()))
        group = group.parent
    return available


def prepare(web):
    metadata = web / 'runtime.json'
    if not metadata.exists():
        if (web / '.next/BUILD_ID').is_file():
            return
        raise RuntimeError('Prepared frontend build is missing')
    saved = json.loads(metadata.read_text())
    version = str(uuid.UUID(saved['version']))
    if any(not isinstance(saved[key], int) or saved[key] < 0 for key in ['payloadBytes', 'reserveBytes', 'memoryReserveBytes']):
        raise RuntimeError('Frontend resource budget is invalid')
    if not Path(saved['cache']).is_dir():
        raise RuntimeError('Retained frontend cache is unavailable')
    runtime = RUNTIME_ROOT / version
    if (web / '.next').resolve() != runtime / '.next':
        raise RuntimeError('Frontend runtime link does not match its manifest')
    RUNTIME_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    owner = RUNTIME_ROOT.stat()
    if owner.st_uid != os.getuid() or owner.st_mode & 0o077:
        raise RuntimeError('Frontend runtime directory is not private to this account')
    with (RUNTIME_ROOT / '.prepare.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if (runtime / '.next/BUILD_ID').is_file():
            if (runtime / '.next/BUILD_ID').read_text().strip() != version:
                raise RuntimeError('Existing frontend runtime has a different build')
            return
        archive = web / 'next-runtime.tar.gz'
        with archive.open('rb') as source:
            if hashlib.file_digest(source, 'sha256').hexdigest() != saved['payloadSha256']:
                raise RuntimeError('Frontend payload checksum does not match')
        space = os.statvfs(RUNTIME_ROOT)
        if space.f_bavail * space.f_frsize < saved['payloadBytes'] + saved['reserveBytes']:
            raise RuntimeError('Frontend payload would consume shared filesystem headroom')
        if available_memory() < saved['payloadBytes'] + saved['memoryReserveBytes']:
            raise RuntimeError('Frontend payload would consume live service memory headroom')
        with tempfile.TemporaryDirectory(prefix=version + '.', dir=RUNTIME_ROOT) as temporary:
            stage = Path(temporary)
            with tarfile.open(archive, 'r:gz') as payload:
                members = payload.getmembers()
                if any(not (entry.name == '.next' or entry.name.startswith('.next/')) or not (entry.isfile() or entry.isdir()) for entry in members):
                    raise RuntimeError('Frontend payload contains unsupported entries')
                footprint = sum(((entry.size + 4095) // 4096 * 4096) if entry.isfile() else 4096 for entry in members)
                if footprint > saved['payloadBytes']:
                    raise RuntimeError('Frontend payload exceeds its prepared budget')
                payload.extractall(stage, members=members, filter='data')
            if (stage / '.next/BUILD_ID').read_text().strip() != version:
                raise RuntimeError('Frontend payload build does not match')
            (stage / '.next/cache').symlink_to(Path(saved['cache']).resolve(), target_is_directory=True)
            for sibling in web.iterdir():
                if sibling.name not in ['.next', 'runtime.json', 'next-runtime.tar.gz']:
                    (stage / sibling.name).symlink_to(sibling.resolve(), target_is_directory=sibling.is_dir())
            if os.statvfs(RUNTIME_ROOT).f_bavail * space.f_frsize < saved['reserveBytes']:
                raise RuntimeError('Shared filesystem headroom changed during preparation')
            for entry in stage.rglob('*'):
                if not entry.is_symlink():
                    entry.chmod(0o555 if entry.is_dir() else 0o444)
            os.replace(stage, runtime)


if __name__ == '__main__':
    prepare(Path(sys.argv[1]) if len(sys.argv) > 1 else Path.home() / '.local/share/oxroute/web')
