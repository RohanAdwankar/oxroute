"""Verify UI activation and recovery preserve backend process ownership."""
import hashlib
import json
from itertools import product
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "deploy/web-only.sh"


class FrontendActivation(unittest.TestCase):
    def test_activation_boundaries(self):
        for scenario, separate_request in product(("success", "backend-change", "frontend-failure", "handoff-failure", "metadata-failure", "busy", "cancel"), (False, True)):
            with self.subTest(scenario=scenario, separate_request=separate_request), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                state = root / ".local/state/oxroute"
                share = root / ".local/share/oxroute"
                release = root / "release"
                commands = root / "commands"
                for path in (state, share, release / "bin", release / "web/.next", release / "math", root / ".local/bin", commands, root / "previous/.next"):
                    path.mkdir(parents=True, exist_ok=True)
                for name in ("oxrouted", "oxroute-agent", "oxroute"):
                    (release / "bin" / name).write_text("retained binary")
                    (root / ".local/bin" / name).write_text("retained binary")
                if scenario == "backend-change":
                    (release / "bin/oxrouted").write_text("changed binary")
                (release / "math/render.mjs").write_text("retained renderer")
                (share / "math").symlink_to(release / "math", target_is_directory=True)
                (release / "web/.next/BUILD_ID").write_text("candidate")
                (root / "previous/.next/BUILD_ID").write_text("previous")
                (share / "web").symlink_to(root / "previous", target_is_directory=True)
                subprocess.run(["git", "init", "-q", str(root)], check=True)
                (root / "source").write_text("reviewed frontend")
                subprocess.run(["git", "-C", str(root), "add", "source"], check=True)
                subprocess.run(["git", "-C", str(root), "-c", "user.name=Fixture role", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Prepare frontend fixture"], check=True)
                commit = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
                (release / "web/REVISION").write_text(commit)
                request = {"release": str(release), "version": "candidate", "prepared": True, "sealed": True, "checksPassed": True, "activationReady": True}
                request.update(repository=str(root), commit=commit, agentId="fixture-owner", tasks=[{"id": "finished-outcome", "text": "Finish outcome"}], resumeTasks=[{"id": "retained-follow-up", "text": "Continue outcome"}], workstreams=[{"agentId": "fixture-owner", "brief": {"outcome": "Retained outcome"}}])
                request['waitForIdle'] = scenario in ('success', 'busy', 'cancel')
                for name, field in (("oxrouted", "binarySha256"), ("oxroute-agent", "agentBinarySha256"), ("oxroute", "tuiBinarySha256")):
                    request[field] = hashlib.sha256((release / "bin" / name).read_bytes()).hexdigest()
                request_path = state / ("frontend-request.json" if separate_request else "pending-deployment.json")
                request_path.write_text(json.dumps(request))
                parked = b'{"release":"retained-native","resumeTasks":[{"id":"native-follow-up"}]}\n'
                if separate_request:
                    (state / "pending-deployment.json").write_bytes(parked)
                request_env = {"OXROUTE_DEPLOY_REQUEST": str(request_path)} if separate_request else {}
                scripts = {
                    "systemctl": '#!/bin/bash\nif [[ "$*" == *show* ]]; then printf "MainPID=101\\nMainPID=202\\n"; else echo "$*" >> "$HOME/events"; fi\n',
                    "curl": '#!/bin/bash\necho "$*" >> "$HOME/requests"\nif [[ "$*" == *-X* && "$SCENARIO" == handoff-failure && ! -e "$HOME/failed-once" ]]; then touch "$HOME/failed-once"; exit 22; fi\nif [[ "$*" == *-X* ]]; then echo "$*" >> "$HOME/handoffs"; fi\nif [[ "$*" == *api/version* ]]; then version=$(cat "$HOME/.local/share/oxroute/web/.next/BUILD_ID"); if [[ "$SCENARIO" == frontend-failure && "$version" == candidate ]]; then version=wrong; fi; printf \'{"version":"%s"}\\n\' "$version"; else echo \'{"healthy":true}\'; fi\n',
                }
                scripts["mv"] = '#!/bin/bash\nif [[ "$*" == *deployed.json.next* && "$SCENARIO" == metadata-failure && ! -e "$HOME/failed-once" ]]; then touch "$HOME/failed-once"; exit 1; fi\nexec /usr/bin/mv "$@"\n'
                scripts['curl'] = scripts['curl'].replace('if [[ "$*" == *api/version* ]]', 'if [[ "$*" == *api/state* ]]; then if [[ "$SCENARIO" == busy ]]; then echo \'{"agents":[{"status":"working"}]}\'; else echo \'{"agents":[]}\'; fi; exit 0; fi\nif [[ "$*" == *api/version* ]]')
                scripts['systemctl'] = scripts['systemctl'].replace('else echo "$*" >> "$HOME/events";', 'else echo "$*" >> "$HOME/events"; if [[ "$SCENARIO" == cancel && "$(cat "$HOME/.local/share/oxroute/web/.next/BUILD_ID")" == candidate ]]; then kill -TERM "$PPID"; fi;')
                for name, content in scripts.items():
                    path = commands / name
                    path.write_text(content)
                    path.chmod(0o755)
                result = subprocess.run(["bash", str(SCRIPT)], env={**os.environ, **request_env, "HOME": str(root), "PATH": f"{commands}:{os.environ['PATH']}", "SCENARIO": scenario, "OXROUTE_API": "http://fixture.invalid:8787"}, capture_output=True, text=True)
                if scenario == 'busy':
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(request_path.exists())
                    self.assertEqual((share / 'web').resolve(), root / 'previous')
                    self.assertFalse((root / 'events').exists())
                    continue
                if scenario in ("handoff-failure", "metadata-failure"):
                    self.assertNotEqual(result.returncode, 0)
                    self.assertTrue(request_path.exists())
                    self.assertEqual((share / "web").resolve(), release / "web")
                    self.assertFalse((state / "deployed.json").exists())
                    result = subprocess.run(["bash", str(SCRIPT)], env={**os.environ, **request_env, "HOME": str(root), "PATH": f"{commands}:{os.environ['PATH']}", "SCENARIO": scenario, "OXROUTE_API": "http://fixture.invalid:8787"}, capture_output=True, text=True)
                self.assertEqual(result.returncode, {"success": 0, "backend-change": 75, "frontend-failure": 1, "handoff-failure": 0, "metadata-failure": 0, "cancel": 143}[scenario], result.stderr)
                active = (share / "web").resolve()
                self.assertEqual(active, release / "web" if scenario in ("success", "handoff-failure", "metadata-failure") else root / "previous")
                events = (root / "events").read_text().splitlines() if (root / "events").exists() else []
                self.assertEqual(events, ["--user restart oxroute-web.service"] * {"success": 1, "backend-change": 0, "frontend-failure": 2, "handoff-failure": 1, "metadata-failure": 1, "cancel": 2}[scenario])
                self.assertEqual(request_path.exists(), scenario == "backend-change")
                if separate_request:
                    self.assertEqual((state / "pending-deployment.json").read_bytes(), parked)
                if scenario in ("success", "handoff-failure", "metadata-failure"):
                    saved = json.loads((state / "deployed.json").read_text())
                    self.assertEqual(saved["activation"], "frontend")
                    self.assertEqual(saved["previousWebVersion"], "previous")
                    self.assertIn("http://fixture.invalid:8787/api/health", (root / "requests").read_text())
                    handoffs = (root / "handoffs").read_text()
                    for value in ("finished-outcome", '"status":"done"', "retained-follow-up", '"status":"incomplete"', "Retained outcome"):
                        self.assertIn(value, handoffs)
                if scenario in ("frontend-failure", "cancel"):
                    self.assertTrue((state / "failed-frontend-deployment.json").exists())
                if scenario in ("success", "handoff-failure", "metadata-failure"):
                    self.assertEqual(saved["retainedBackendProcesses"], "MainPID=101\nMainPID=202")


if __name__ == "__main__":
    unittest.main()
