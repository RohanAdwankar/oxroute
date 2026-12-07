#!/usr/bin/env bash
# Apply an explicitly prepared, schema-compatible daemon correction while idle.
set -euo pipefail
umask 077
state=${OXROUTE_DEPLOY_STATE:-$HOME/.local/state/oxroute}
api=${OXROUTE_API:-http://127.0.0.1:8787}
web_api=${OXROUTE_WEB_API:-http://127.0.0.1:3939}
request_path=$state/pending-compatible-daemon.json
test -f "$request_path" || exit 0
exec 9>"$state/deploy.lock"
flock -n 9 || exit 0
exec 8<"$request_path"
request=/proc/self/fd/8
test ! -f "$state/pending-deployment.json"
jq -e '.kind == "compatible-daemon" and .prepared and .checksPassed and .activationReady and .compatibility.schemaUnchanged and .compatibility.backwardCompatibleRecords and (.authorization.entryId | numbers > 0)' "$request" >/dev/null
idle() { curl -fsS --max-time 10 -H 'x-oxroute-task-notes: deferred' "$api/api/state" | jq -e '[.agents[] | select(.status == "working")] | length == 0' >/dev/null; }
idle || exit 0
sleep 2
idle || exit 0
binary=$HOME/.local/bin/oxrouted
database=$HOME/.local/state/oxroute/oxroute.sqlite3
candidate=$(jq -er .binary "$request")
expected=$(jq -er .binarySha256 "$request")
previous=$(jq -er .rollbackBinary "$request")
test -L "$binary"
test -x "$previous"
test ! -w "$previous"
test "$previous" != "$binary"
test "$(sha256sum "$previous" | cut -d ' ' -f1)" = "$(jq -er .previousBinarySha256 "$request")"
test -x "$candidate"
test "$(sha256sum "$candidate" | cut -d ' ' -f1)" = "$expected"
installed=$(sha256sum "$binary" | cut -d ' ' -f1)
already_active=false
if test "$installed" = "$expected"; then already_active=true; else test "$installed" = "$(jq -er .previousBinarySha256 "$request")"; fi
pid=$(systemctl --user show oxroute.service -p MainPID --value)
test "$(sha256sum "/proc/$pid/exe" | cut -d ' ' -f1)" = "$installed"
schema() {
  uv run --no-project python - "$database" <<'PY'
import hashlib,json,sqlite3,sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=ro',uri=True) as db:
    rows=db.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name").fetchall()
    print(hashlib.sha256(json.dumps(rows,separators=(',',':')).encode()).hexdigest())
PY
}
test "$(schema)" = "$(jq -er .databaseSchemaSha256 "$request")"
uv run --no-project python - "$database" <<'PY'
import os,sys
from pathlib import Path
space=os.statvfs(Path(sys.argv[1]).resolve().parent)
if space.f_bavail*space.f_frsize < 1024**3:
    raise SystemExit('Daemon activation preserved: database headroom is below 1 GiB')
PY
retained=$(systemctl --user show oxroute-web.service oxroute-codex.service -p MainPID)
version=$(curl -fsS --max-time 10 "$web_api/api/version" | jq -er .version)
stopped=false
stage=prepared
cleanup() { rm -f "$binary.compatible-next"; }
receipt() {
  local result=$?
  trap - EXIT
  jq --arg stage "$stage" --argjson exitCode "$result" --arg previous "$previous" --arg retained "$retained" --arg webVersion "$version" '. + {stage:$stage,commandExitCode:$exitCode,previousBinary:$previous,retainedProcesses:$retained,retainedWebVersion:$webVersion}' "$request" > "$state/compatible-daemon-receipt.json.next"
  mv -f "$state/compatible-daemon-receipt.json.next" "$state/compatible-daemon-receipt.json"
  if test "$stage" = activated; then
    cp "$request" "$state/compatible-daemon-deployed.json.next"
    mv -f "$state/compatible-daemon-deployed.json.next" "$state/compatible-daemon-deployed.json"
    if cmp -s "$request" "$request_path"; then rm "$request_path"; systemctl --user stop compatible-daemon.timer 2>/dev/null || true; fi
  elif test "$result" != 0; then
    cp "$request" "$state/failed-compatible-daemon.json.next"
    mv -f "$state/failed-compatible-daemon.json.next" "$state/failed-compatible-daemon.json"
    if cmp -s "$request" "$request_path"; then rm "$request_path"; systemctl --user stop compatible-daemon.timer 2>/dev/null || true; fi
  fi
  cleanup
  exit "$result"
}
restore() {
  trap - ERR
  trap '' TERM INT HUP
  stage=rollback-failed
  if test "$stopped" = true; then
    systemctl --user stop oxroute.service || return 1
    test "$(sha256sum "$previous" | cut -d ' ' -f1)" = "$(jq -er .previousBinarySha256 "$request")" || return 1
    rm -f "$binary.compatible-next"
    ln -s "$previous" "$binary.compatible-next" || return 1
    mv -Tf "$binary.compatible-next" "$binary" || return 1
    systemctl --user start oxroute.service || return 1
    curl --retry 30 --retry-max-time 60 --max-time 5 --retry-delay 1 --retry-connrefused -fsS "$api/api/health" >/dev/null || return 1
    local restored_pid
    restored_pid=$(systemctl --user show oxroute.service -p MainPID --value) || return 1
    test "$(sha256sum "/proc/$restored_pid/exe" | cut -d ' ' -f1)" = "$(jq -er .previousBinarySha256 "$request")" || return 1
  fi
  stage=rolled-back
}
trap receipt EXIT
trap 'failure=$?; if restore; then exit "$failure"; else exit 1; fi' ERR
trap 'if restore; then exit 143; else exit 1; fi' TERM
trap 'if restore; then exit 130; else exit 1; fi' INT
trap 'if restore; then exit 129; else exit 1; fi' HUP
if test "$already_active" = false; then
  idle || exit 0
  if ! cmp -s "$request" "$request_path"; then stage=superseded; exit 0; fi
  ln -s "$candidate" "$binary.compatible-next"
  stage=stopping
  stopped=true
  systemctl --user stop oxroute.service
  stage=stopped
  test "$(schema)" = "$(jq -er .databaseSchemaSha256 "$request")"
  mv -Tf "$binary.compatible-next" "$binary"
  stage=starting
  systemctl --user start oxroute.service
fi
curl --retry 60 --retry-max-time 120 --max-time 5 --retry-delay 1 --retry-connrefused -fsS "$api/api/health" >/dev/null
pid=$(systemctl --user show oxroute.service -p MainPID --value)
test "$(sha256sum "/proc/$pid/exe" | cut -d ' ' -f1)" = "$expected"
test "$(schema)" = "$(jq -er .databaseSchemaSha256 "$request")"
test "$(systemctl --user show oxroute-web.service oxroute-codex.service -p MainPID)" = "$retained"
test "$(curl -fsS --max-time 10 "$web_api/api/version" | jq -er .version)" = "$version"
curl -fsS --max-time 10 "$api/api/state" | jq -e '(.agents | type == "array") and (.messages | type == "object")' >/dev/null
stage=activated
receipt
