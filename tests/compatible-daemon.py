"""Exercise compatible daemon activation without shared services or user data."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]

class CompatibleActivation(unittest.TestCase):
    def test_activation_boundaries(self):
        scratch = SOURCE / '.tmp'
        scratch.mkdir(exist_ok=True)
        for scenario in ['busy', 'success', 'already-active', 'bad-hash', 'bad-schema', 'start-fails', 'health-fails', 'signal-before-swap', 'signal-after-swap', 'replacement']:
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory(dir=scratch) as directory:
                root = Path(directory)
                state = root / '.local/state/oxroute'
                commands = root / 'commands'
                installed = root / '.local/bin/oxrouted'
                for path in [state, commands, installed.parent]: path.mkdir(parents=True)
                previous, candidate = root / 'previous', root / 'candidate'
                previous.write_bytes(b'previous executable')
                candidate.write_bytes(b'candidate executable')
                previous.chmod(0o500)
                candidate.chmod(0o500)
                installed.symlink_to(candidate if scenario == 'already-active' else previous)
                database = state / 'oxroute.sqlite3'
                with sqlite3.connect(database) as db:
                    db.executescript("CREATE TABLE kv(key TEXT,value TEXT); INSERT INTO kv VALUES('retained','value');")
                    rows = db.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name').fetchall()
                pending = state / 'pending-compatible-daemon.json'
                pending.write_text(json.dumps({'kind':'compatible-daemon', 'prepared':True, 'checksPassed':True, 'activationReady':True,
                    'compatibility':{'schemaUnchanged':True,'backwardCompatibleRecords':True}, 'authorization':{'entryId':1},
                    'binary':str(candidate),'rollbackBinary':str(previous),
                    'binarySha256':hashlib.sha256(candidate.read_bytes()).hexdigest() if scenario != 'bad-hash' else 'invalid',
                    'previousBinarySha256':hashlib.sha256(previous.read_bytes()).hexdigest(),
                    'databaseSchemaSha256':hashlib.sha256(json.dumps(rows,separators=(',',':')).encode()).hexdigest() if scenario != 'bad-schema' else 'invalid'}))
                mocks = {
                    'sleep':'exit 0',
                    'sha256sum':'''if [[ "$1" == /proc/*/exe ]]; then exec /usr/bin/sha256sum "$HOME/.local/bin/oxrouted"; fi
exec /usr/bin/sha256sum "$@"''',
                    'curl':'''case "${!#}" in
*/api/state) if [[ "$SCENARIO" == busy ]]; then echo '{"agents":[{"status":"working"}],"messages":{}}'; else echo '{"agents":[],"messages":{}}'; fi;;
*/api/version) echo '{"version":"retained-web"}';;
*/api/health) if [[ "$SCENARIO" == health-fails && "$(readlink "$HOME/.local/bin/oxrouted")" == "$HOME/candidate" ]]; then exit 22; fi; echo '{}';;
*) exit 2;; esac''',
                    'systemctl':'''[[ "$1" != --user ]] || shift
printf '%s\\n' "$*" >> "$HOME/services"
case "$1" in
stop) if [[ "$2" == oxroute.service && "$SCENARIO" == signal-before-swap && ! -e "$HOME/signaled" ]]; then touch "$HOME/signaled"; kill -TERM "$PPID"; fi;;
show) if [[ "$*" == *--value* ]]; then echo 991; else printf 'MainPID=100\\nMainPID=101\\n'; fi;;
start) if [[ "$(readlink "$HOME/.local/bin/oxrouted")" == "$HOME/candidate" ]]; then
  if [[ "$SCENARIO" == replacement ]]; then jq '.replacement=true' "$HOME/.local/state/oxroute/pending-compatible-daemon.json" > "$HOME/replacement"; mv "$HOME/replacement" "$HOME/.local/state/oxroute/pending-compatible-daemon.json"; fi
  if [[ "$SCENARIO" == start-fails ]]; then exit 31; fi
  if [[ "$SCENARIO" == signal-after-swap && ! -e "$HOME/signaled" ]]; then touch "$HOME/signaled"; kill -TERM "$PPID"; fi
fi;;
esac''',
                }
                for name, body in mocks.items():
                    path = commands / name
                    path.write_text('#!/usr/bin/env bash\nset -eu\n' + body + '\n')
                    path.chmod(0o700)
                env = dict(os.environ, HOME=str(root), SCENARIO=scenario, PATH=str(commands)+os.pathsep+os.environ['PATH'])
                result = subprocess.run(['bash',str(SOURCE/'deploy/compatible-daemon.sh')],env=env,capture_output=True,text=True,timeout=20)
                success = scenario in ['success','already-active','replacement']
                if scenario == 'busy':
                    self.assertEqual(result.returncode,0,result.stderr)
                    self.assertTrue(pending.exists())
                    self.assertFalse((root/'services').exists())
                    continue
                self.assertEqual(result.returncode == 0,success,result.stderr)
                self.assertEqual(installed.resolve(),candidate if success else previous)
                with sqlite3.connect(database) as db: self.assertEqual(db.execute('SELECT * FROM kv').fetchall(),[('retained','value')])
                calls = (root/'services').read_text().splitlines() if (root/'services').exists() else []
                self.assertFalse(any(('web.service' in line or 'codex.service' in line) and line.startswith(('stop ','start ','restart ')) for line in calls))
                if scenario in ['bad-hash','bad-schema']:
                    self.assertFalse(any(line.startswith(('stop ','start ')) for line in calls))
                    continue
                receipt = json.loads((state/'compatible-daemon-receipt.json').read_text())
                self.assertEqual(receipt['stage'],'activated' if success else 'rolled-back')
                self.assertEqual(receipt['commandExitCode'],result.returncode)
                if scenario == 'replacement':
                    self.assertTrue(json.loads(pending.read_text())['replacement'])
                    self.assertNotIn('replacement',receipt)
                    continue
                self.assertFalse(pending.exists())
                if success:
                    before = (root/'services').read_text()
                    retry = subprocess.run(['bash',str(SOURCE/'deploy/compatible-daemon.sh')],env=env,capture_output=True,text=True,timeout=5)
                    self.assertEqual(retry.returncode,0,retry.stderr)
                    self.assertEqual((root/'services').read_text(),before)

if __name__ == '__main__': unittest.main()
