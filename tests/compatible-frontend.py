"""Keep queued frontend receipts distinct from waiting and unconfirmed work."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class FrontendReceipts(unittest.TestCase):
    def test_command_outcomes(self):
        source = Path(__file__).resolve().parents[1] / 'deploy/compatible-frontend.sh'
        for scenario in ['waiting', 'success', 'failed', 'mismatch', 'missing', 'replacement', 'superseded']:
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                state, commands = root / '.local/state/oxroute', root / 'commands'
                state.mkdir(parents=True)
                commands.mkdir()
                pending = state / 'pending-compatible-frontend.json'
                pending.write_text(json.dumps(dict(requestId='fixture-generation', version='candidate')))
                parked = b'{"held":"retained-release"}'
                (state / 'pending-deployment.json').write_bytes(parked)
                shutil.copyfile(source, commands / 'compatible-frontend.sh')
                scripts = {
                    'web-only.sh': '''case "$SCENARIO" in
waiting) exit 0;;
superseded) echo '{"requestId":"later-generation","version":"following"}' > "$OXROUTE_DEPLOY_REQUEST.next"; mv "$OXROUTE_DEPLOY_REQUEST.next" "$OXROUTE_DEPLOY_REQUEST"; exit 0;;
failed) exit 75;;
success|replacement) cp "$OXROUTE_DEPLOY_REQUEST" "$HOME/.local/state/oxroute/frontend-deployment-receipt.json"; jq '. + {live:true,activation:"frontend"}' "$OXROUTE_DEPLOY_REQUEST" > "$HOME/.local/state/oxroute/deployed.json";;
mismatch) jq '.requestId="different-generation"' "$OXROUTE_DEPLOY_REQUEST" > "$HOME/.local/state/oxroute/frontend-deployment-receipt.json";;
esac
rm "$OXROUTE_DEPLOY_REQUEST"
if [[ "$SCENARIO" == replacement ]]; then
  exec 9>"$HOME/.local/state/oxroute/deploy.lock"
  flock -x 9
  echo '{"requestId":"later-generation","version":"following"}' > "$OXROUTE_DEPLOY_REQUEST"
fi''',
                    'curl': '''echo '{"version":"candidate"}' ''',
                    'systemctl': '''printf '%s\n' "$*" >> "$HOME/events"''',
                }
                for name, script in scripts.items():
                    path = commands / name
                    path.write_text('#!/usr/bin/env bash\nset -eu\n' + script + '\n')
                    path.chmod(0o700)
                result = subprocess.run(['bash', str(commands / 'compatible-frontend.sh')], env={**os.environ, 'HOME': str(root), 'PATH': str(commands) + os.pathsep + os.environ['PATH'], 'SCENARIO': scenario}, capture_output=True, text=True, timeout=10)
                self.assertEqual((state / 'pending-deployment.json').read_bytes(), parked)
                if scenario == 'waiting':
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(pending.exists())
                    self.assertFalse((state / 'compatible-frontend-receipt.json').exists())
                    self.assertFalse((root / 'events').exists())
                    continue
                self.assertEqual(result.returncode, 0 if scenario in ('success', 'replacement', 'superseded') else 75 if scenario == 'failed' else 1, result.stderr)
                receipt = json.loads((state / 'compatible-frontend-receipt.json').read_text())
                self.assertEqual(receipt['stage'], 'activated' if scenario in ('success', 'replacement') else 'superseded' if scenario == 'superseded' else 'failed' if scenario == 'failed' else 'unconfirmed')
                self.assertEqual(receipt['commandExitCode'], result.returncode)
                if scenario in ('replacement', 'superseded'):
                    self.assertEqual(json.loads(pending.read_text())['requestId'], 'later-generation')
                    self.assertFalse(receipt['timerStopped'])
                    self.assertIsNone(receipt['timerStopExitCode'])
                    self.assertFalse((root / 'events').exists())
                else:
                    self.assertTrue(receipt['timerStopped'])
                    self.assertEqual(receipt['timerStopExitCode'], 0)
                    self.assertEqual((root / 'events').read_text().splitlines(), ['--user stop compatible-frontend.timer'])


if __name__ == '__main__':
    unittest.main()
