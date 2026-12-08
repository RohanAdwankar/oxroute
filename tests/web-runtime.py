"""Exercise offline frontend hydration and resource/identity boundaries."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

spec = importlib.util.spec_from_file_location('web_runtime', Path(__file__).resolve().parents[1] / 'deploy/prepare-web-runtime.py')
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class WebRuntime(unittest.TestCase):
    def test_existing_build_is_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            web = Path(directory)
            (web / '.next').mkdir()
            (web / '.next/BUILD_ID').write_text('existing')
            runtime.prepare(web)
            self.assertEqual((web / '.next/BUILD_ID').read_text(), 'existing')

    def test_payload_boundaries(self):
        for scenario in ['success', 'checksum', 'build', 'space', 'memory', 'budget', 'outside']:
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                web, parent, cache = root / 'web', root / 'runtime', root / 'cache'
                for path in [web, parent, cache]:
                    path.mkdir(mode=0o700)
                (cache / 'retained').write_text('retained cache')
                (web / 'node_modules').mkdir()
                (web / 'package.json').write_text('{}')
                version = str(uuid.uuid4())
                target = parent / version
                (web / '.next').symlink_to(target / '.next', target_is_directory=True)
                archive = web / 'next-runtime.tar.gz'
                with tarfile.open(archive, 'w:gz') as payload:
                    for name, value in [('.next/BUILD_ID', str(uuid.uuid4()) if scenario == 'build' else version), ('.next/server/app.js', 'compiled frontend')]:
                        data = value.encode()
                        member = tarfile.TarInfo(name)
                        member.size = len(data)
                        payload.addfile(member, io.BytesIO(data))
                    if scenario == 'outside':
                        member = tarfile.TarInfo('.next/../../outside')
                        member.size = 1
                        payload.addfile(member, io.BytesIO(b'x'))
                metadata = dict(version=version, payloadSha256=hashlib.sha256(archive.read_bytes()).hexdigest(), payloadBytes=32768, reserveBytes=0, memoryReserveBytes=0, cache=str(cache))
                if scenario == 'checksum':
                    metadata['payloadSha256'] = hashlib.sha256(b'different payload').hexdigest()
                if scenario == 'budget':
                    metadata['payloadBytes'] = 0
                (web / 'runtime.json').write_text(json.dumps(metadata))
                with patch.object(runtime, 'RUNTIME_ROOT', parent), patch.object(runtime, 'available_memory', return_value=0 if scenario == 'memory' else 2**40), patch.object(runtime.os, 'statvfs', return_value=SimpleNamespace(f_bavail=0 if scenario == 'space' else 2**40, f_frsize=4096)):
                    if scenario == 'success':
                        runtime.prepare(web)
                        self.assertEqual((web / '.next/server/app.js').read_text(), 'compiled frontend')
                        self.assertEqual((web / '.next/cache').resolve(), cache)
                        self.assertEqual((target / 'node_modules').resolve(), web / 'node_modules')
                        self.assertEqual((target / 'package.json').resolve(), web / 'package.json')
                        inode = (web / '.next/server/app.js').stat().st_ino
                        runtime.prepare(web)
                        self.assertEqual((web / '.next/server/app.js').stat().st_ino, inode)
                    else:
                        with self.assertRaises((RuntimeError, tarfile.FilterError)):
                            runtime.prepare(web)
                        self.assertFalse(target.exists())
                self.assertEqual((cache / 'retained').read_text(), 'retained cache')
                self.assertFalse((root / 'outside').exists())


if __name__ == '__main__':
    unittest.main()
