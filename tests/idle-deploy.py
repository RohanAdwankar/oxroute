"""Exercise failed deployment recovery without touching shared services."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import shutil
import shlex
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "deploy/when-idle.sh"


class DeploymentRecovery(unittest.TestCase):
    def test_failures_are_not_retried(self):
        for fail_restart, fail_backup, fail_activation, partial_activation in ((False, False, False, False), (True, False, False, False), (False, True, False, False), (False, False, True, False), (False, False, False, True)):
            with self.subTest(fail_restart=fail_restart, fail_backup=fail_backup, fail_activation=fail_activation, partial_activation=partial_activation), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                state, commands, release = [root / name for name in ("state", "commands", "release")]
                for path in (state, commands, release / "bin", release / "web/.next", release / "math"):
                    path.mkdir(parents=True)
                (release / "math/render.mjs").write_text("new renderer")
                (release / "math/REVISION").write_text("fixture")
                math = root / "math"
                old_math = root / "old-math"
                old_math.mkdir()
                (old_math / "render.mjs").write_text("previous renderer")
                math.symlink_to(old_math)
                daemon = release / "bin/oxrouted"
                daemon.write_bytes(b"fixture binary")
                daemon.chmod(0o755)
                agent_binary = root / "agent-binary"
                agent_binary.write_bytes(b"old agent binary")
                (release / "bin/oxroute-agent").write_bytes(b"new agent binary")
                (release / "bin/oxroute-agent").chmod(0o755)
                tui_binary = root / "tui-binary"
                tui_binary.write_bytes(b"old tui binary")
                (release / "bin/oxroute").write_bytes(b"new tui binary")
                (release / "bin/oxroute").chmod(0o755)
                validation = release / "validation"
                (validation / "deploy").mkdir(parents=True)
                (validation / "REVISION").write_text("fixture")
                shutil.copy2(SCRIPT.parent / "database-backup.py", validation / "deploy/database-backup.py")
                (release / "web/.next/BUILD_ID").write_text("fixture")
                binary, web = root / "binary", root / "web"
                binary.symlink_to(daemon)
                web.symlink_to(release / "web")
                pending = state / "pending-deployment.json"
                pending.write_text(json.dumps({
                    "release": str(release), "repository": str(root),
                    "commit": "fixture", "version": "fixture",
                    "binarySha256": hashlib.sha256(daemon.read_bytes()).hexdigest(),
                    "agentBinarySha256": hashlib.sha256((release / "bin/oxroute-agent").read_bytes()).hexdigest(),
                    "tuiBinarySha256": hashlib.sha256((release / "bin/oxroute").read_bytes()).hexdigest(),
                    "agentId": "fixture", "tasks": [{"id": "task-fixture", "text": "Fixture"}],
                }))
                with sqlite3.connect(root / "database") as database:
                    database.execute("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)")
                script = SCRIPT.read_text()
                for before, after in [
                    ('binary=$HOME/.local/bin/oxrouted', f'binary={binary}'),
                    ('agent_binary=$HOME/.local/bin/oxroute-agent', f'agent_binary={agent_binary}'),
                    ('tui_binary=$HOME/.local/bin/oxroute', f'tui_binary={tui_binary}'),
                    ('web=$HOME/.local/share/oxroute/web', f'web={web}'),
                    ('math=$HOME/.local/share/oxroute/math', f'math={math}'),
                    ('database=$HOME/.local/state/oxroute/oxroute.sqlite3', f'database={root}/database'),
                    ('sleep 2', 'sleep 0'),
                ]:
                    script = script.replace(before, after)
                (root / "script").write_text(script)
                shutil.copy2(SCRIPT.parent / "web-only.sh", root / "web-only.sh")
                mocks = {
                    "git": 'case "$*" in *rev-parse*) echo fixture;; esac',
                    "systemctl": '''
if [[ "$1" == --user ]]; then shift; fi
echo "$*" >> "$FIXTURE_ROOT/services"
if [[ "$1" == stop ]]; then test ! -f "$FIXTURE_ROOT/busy" || exit 77; touch "$FIXTURE_ROOT/stopped"; fi
if [[ "$1" == start ]]; then
  count=$(cat "$FIXTURE_ROOT/starts" 2>/dev/null || echo 0)
  count=$((count+1)); echo "$count" > "$FIXTURE_ROOT/starts"
  rm -f "$FIXTURE_ROOT/ready"
  if [[ "$count" == 1 && "$FAIL_ACTIVATION" == 1 ]]; then exit 1; fi
  if [[ "$count" == 2 && "$FAIL_RESTART" == 1 ]]; then exit 1; fi
  rm -f "$FIXTURE_ROOT/stopped"
  if [[ "$count" == 1 && "$PARTIAL_ACTIVATION" == 1 ]]; then touch "$FIXTURE_ROOT/busy"; exit 1; fi
fi
''',
                    "uv": f'if [[ "$FAIL_BACKUP" == 1 && "$*" == *backup-stopped* ]]; then exit 73; fi; exec {shlex.quote(shutil.which("uv"))} "$@"',
                    "node": 'if [[ "$*" == *--input-type* ]]; then exit 0; fi; exit 1',
                    "curl": '''
case "$*" in
  *api/state*) test ! -f "$FIXTURE_ROOT/stopped" || exit 7
    if test -f "$FIXTURE_ROOT/busy"; then rm "$FIXTURE_ROOT/busy"; touch "$FIXTURE_ROOT/drained"; echo '{"agents":[{"status":"working"}]}'; else echo '{"agents":[]}'; fi;;
  *api/health*) touch "$FIXTURE_ROOT/ready";;
  *api/version*) echo '{"version":"fixture"}';;
  *api/tasks/*) test -f "$FIXTURE_ROOT/ready" || exit 7
    echo updated >> "$FIXTURE_ROOT/task-updates";;
esac
''',
                }
                for name, body in mocks.items():
                    path = commands / name
                    path.write_text("#!/usr/bin/env bash\nset -e\n" + body + "\n")
                    path.chmod(0o755)
                env = dict(os.environ, PATH=str(commands) + ":" + os.environ["PATH"],
                           OXROUTE_DEPLOY_STATE=str(state), FIXTURE_ROOT=str(root), HOME=str(root),
                           FAIL_RESTART=str(int(fail_restart)), FAIL_BACKUP=str(int(fail_backup)), FAIL_ACTIVATION=str(int(fail_activation)), PARTIAL_ACTIVATION=str(int(partial_activation)))
                result = subprocess.run(["bash", str(root / "script")], env=env,
                                        capture_output=True, text=True, timeout=10)
                self.assertNotEqual(result.returncode, 0, result.stderr)
                self.assertFalse(pending.exists(), "A failed release must leave the retry queue: " + result.stderr)
                self.assertTrue((state / "failed-deployment.json").exists())
                self.assertEqual((math / "render.mjs").read_text(), "previous renderer")
                if not fail_restart:
                    self.assertFalse((root / "task-updates").exists(), "Rollback must preserve human task states")
                    self.assertFalse((root / "stopped").exists(), "The previous services must restart after a failed backup or validation")
                    self.assertTrue((root / "ready").exists(), "Rollback must verify the previous daemon is healthy")
                if partial_activation:
                    self.assertTrue((root / "drained").exists(), "A partially started daemon must drain active work before rollback")
                calls = (root / "services").read_text()
                subprocess.run(["bash", str(root / "script")], env=env, check=True)
                self.assertEqual((root / "services").read_text(), calls,
                                 "The next timer tick must not restart services again")
                self.assertFalse(list(state.glob("oxroute-deploy.*")))


if __name__ == "__main__":
    unittest.main()
