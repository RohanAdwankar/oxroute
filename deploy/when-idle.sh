#!/usr/bin/env bash
# Apply only a prepared, tested release, after active turns finish.
set -euo pipefail
umask 077
state=${OXROUTE_DEPLOY_STATE:-$HOME/.local/state/oxroute}
api=${OXROUTE_API:-http://127.0.0.1:8787}
request=$state/pending-deployment.json
test -f "$request" || exit 0
# UI-only releases can proceed while daemon-owned turns remain active.
web_deploy=$(dirname "${BASH_SOURCE[0]}")/web-only.sh
if "$web_deploy"; then exit 0; else result=$?; test "$result" = 75 || exit "$result"; fi
exec 9>"$state/deploy.lock"
flock -n 9 || exit 0
jq -e 'all((.tasks[]?, .resumeTasks[]?); type == "object" and (.id | type == "string" and length > 0) and (.text | type == "string" and length > 0))' "$request" >/dev/null
idle() { curl -fsS --max-time 10 -H 'x-oxroute-task-notes: deferred' "$api/api/state" | jq -e '[.agents[] | select(.status == "working")] | length == 0' >/dev/null; }
drain_known_turns() {
  local report running
  # An unreachable API drains through the daemon's configured graceful stop.
  while report=$(curl -fsS --max-time 10 -H 'x-oxroute-task-notes: deferred' "$api/api/state"); do
    running=$(jq -er '.agents | arrays | map(select(.status == "working")) | length' <<< "$report") || break
    if test "$running" = 0; then return 0; fi
    sleep 1
  done
  return 0
}
idle || exit 0
sleep 2
idle || exit 0
release=$(jq -er '.release' "$request")
repository=$(jq -er '.repository' "$request")
commit=$(jq -er '.commit' "$request")
version=$(jq -er '.version' "$request")
test "$(git -C "$repository" rev-parse HEAD)" = "$commit"
test -z "$(git -C "$repository" status --porcelain --untracked-files=no)"
test -x "$release/bin/oxrouted"
test -x "$release/bin/oxroute-agent"
test -x "$release/bin/oxroute"
test -f "$release/math/render.mjs"
test "$(cat "$release/math/REVISION")" = "$commit"
(cd "$release/math" && node --input-type=module -e "await import('@resvg/resvg-js'); await import('./math.mjs')")
test "$(cat "$release/web/.next/BUILD_ID")" = "$version"
node "$(dirname "${BASH_SOURCE[0]}")/verify-layout-evidence.mjs" "$release/web"
test "$(sha256sum "$release/bin/oxrouted" | cut -d ' ' -f1)" = "$(jq -er '.binarySha256' "$request")"
test "$(sha256sum "$release/bin/oxroute-agent" | cut -d ' ' -f1)" = "$(jq -er '.agentBinarySha256' "$request")"
test "$(sha256sum "$release/bin/oxroute" | cut -d ' ' -f1)" = "$(jq -er '.tuiBinarySha256' "$request")"
# Validate from the release snapshot; checkout caches may be reclaimed while idle.
validation=$release/validation
test "$(cat "$validation/REVISION")" = "$commit"
(cd "$validation" && node --input-type=module -e "await import('playwright'); await import('typescript')")
repository=$validation
binary=$HOME/.local/bin/oxrouted
agent_binary=$HOME/.local/bin/oxroute-agent
tui_binary=$HOME/.local/bin/oxroute
web=$HOME/.local/share/oxroute/web
math=$HOME/.local/share/oxroute/math
database=$HOME/.local/state/oxroute/oxroute.sqlite3
selection=$(uv run --no-project python -c '
import json,runpy,sys
backup = runpy.run_path(sys.argv[1])
root,device = backup["select_root"](sys.argv[2:])
print(json.dumps({"root":str(root),"device":device}))
' "$repository/deploy/database-backup.py" /tmp "$state")
backup_root=$(jq -er .root <<< "$selection")
OXROUTE_BACKUP_DEVICE=$(jq -er '.device | numbers' <<< "$selection")
exec 8<"$backup_root"
test "$(stat -Lc %d /proc/self/fd/8)" = "$OXROUTE_BACKUP_DEVICE"
export OXROUTE_BACKUP_DEVICE
backup=$(mktemp -d "$backup_root/oxroute-deploy.XXXXXX")
export TMPDIR=$backup
recovery_required=false
cleanup() {
  if test "$recovery_required" = true; then
    printf 'Recovery data retained: %s\n' "$backup" >&2
  else
    rm -rf -- "$backup"
  fi
  rm -f -- "$binary.next" "$agent_binary.next" "$tui_binary.next" "$web.next" "$math.next"
}
trap cleanup EXIT
snapshot_ready=false
cp -a "$binary" "$backup/oxrouted"
if test -e "$agent_binary"; then cp -a "$agent_binary" "$backup/oxroute-agent"; fi
if test -e "$tui_binary"; then cp -a "$tui_binary" "$backup/oxroute"; fi
cp -a "$web" "$backup/web"
if test -e "$math"; then cp -a "$math" "$backup/math"; fi
task_status() {
  jq -c --arg status "$1" --arg note "$2" --arg group "${3:-tasks}" '. as $r | .[$group][]? | {id, text, agentId:$r.agentId, status:$status, note:$note}' "$request" |
  while IFS= read -r task; do
    curl -fsS --max-time 10 -X PUT "$api/api/tasks/$(jq -r .id <<< "$task")" -H 'Content-Type: application/json' -d "$task" >/dev/null
  done
}
rollback() {
  trap - ERR
  trap '' TERM INT HUP
  # Keep the handoff guard present while any active turn finishes.
  drain_known_turns
  systemctl --user stop oxroute-web.service oxroute.service
  mv "$request" "$state/failed-deployment.json"
  request=$state/failed-deployment.json
  rm -f -- "$binary.next" "$agent_binary.next" "$tui_binary.next" "$web.next" "$math.next"
  if test -e "$backup/math"; then
    cp -a "$backup/math" "$math.next"
    mv -Tf "$math.next" "$math"
  else
    rm -f "$math"
  fi
  cp -a "$backup/web" "$web.next"
  mv -Tf "$web.next" "$web"
  cp -a "$backup/oxrouted" "$binary.next"
  mv -Tf "$binary.next" "$binary"
  if test -e "$backup/oxroute-agent"; then
    cp -a "$backup/oxroute-agent" "$agent_binary.next"
    mv -Tf "$agent_binary.next" "$agent_binary"
  else
    rm -f "$agent_binary"
  fi
  if test -e "$backup/oxroute"; then
    cp -a "$backup/oxroute" "$tui_binary.next"
    mv -Tf "$tui_binary.next" "$tui_binary"
  else
    rm -f "$tui_binary"
  fi
  # Restore review bodies stripped by migration, without reverting other data.
  if test "$snapshot_ready" = true; then
    uv run --no-project python "$repository/deploy/database-backup.py" restore-reviews "$database" "$backup/database.sqlite3.gz"
  fi
  systemctl --user start oxroute.service oxroute-web.service
  curl --retry 300 --retry-max-time 300 --max-time 5 --retry-delay 1 --retry-connrefused -fsS "$api/api/health" >/dev/null
  # A deployment failure must not replace human decisions or task dependencies.
  printf '%s\n' 'Deployment failed; previous release and review records restored. Task states preserved.' >&2
  recovery_required=false
  cleanup
}
if ! idle; then
  exit 0
fi
# Prepare every replacement while the live services are still available.
# A full destination filesystem must fail before either service is stopped.
ln -s "$release/bin/oxrouted" "$binary.next"
ln -s "$release/bin/oxroute-agent" "$agent_binary.next"
ln -s "$release/bin/oxroute" "$tui_binary.next"
ln -s "$release/web" "$web.next"
ln -s "$release/math" "$math.next"
if ! idle; then exit 0; fi
recovery_required=true
trap rollback ERR
trap 'rollback; exit 143' TERM
trap 'rollback; exit 130' INT
trap 'rollback; exit 129' HUP
systemctl --user stop oxroute-web.service oxroute.service
uv run --no-project python "$repository/deploy/database-backup.py" backup-stopped "$database" "$backup/database.sqlite3.gz"
snapshot_ready=true
mv -Tf "$binary.next" "$binary"
mv -Tf "$agent_binary.next" "$agent_binary"
mv -Tf "$tui_binary.next" "$tui_binary"
mv -Tf "$web.next" "$web"
mv -Tf "$math.next" "$math"
systemctl --user start oxroute.service oxroute-web.service
curl --retry 300 --retry-max-time 300 --max-time 5 --retry-delay 1 --retry-connrefused -fsS "$api/api/health" >/dev/null
test "$(curl --retry 300 --retry-max-time 300 --max-time 5 --retry-delay 1 --retry-connrefused -fsS http://127.0.0.1:3939/api/version | jq -er .version)" = "$version"
cmp -s "$release/bin/oxrouted" "$binary"
cmp -s "$release/bin/oxroute-agent" "$agent_binary"
cmp -s "$release/bin/oxroute" "$tui_binary"
"$tui_binary" --help >/dev/null
OXROUTE_URL="$api" node "$repository/tests/agent-cli.mjs"
curl -fsS --max-time 10 "$api/api/state" | jq -e '(.agents | type == "array") and (.messages | type == "object")' >/dev/null
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/queued-corrections.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/reactions.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/wrap.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/git-review.mjs"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/review-edit.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/review-context.mjs)
(cd "$repository" && TEST_DAEMON="$release/bin/oxrouted" node tests/review-readonly.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/review-revisions.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/review-images.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/review-file-jump.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/review-loading.mjs"
node "$repository/tests/review-priority.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/inherited-review.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/diff-highlighting.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/panes.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/keyboard-scroll.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/fleet-check-groups.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/session-tabs.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/pinned-focus.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/home-actions.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/fleet-affordances.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/home-archive.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/composer-latency.mjs"
(cd "$repository" && TEST_DAEMON="$release/bin/oxrouted" node tests/focus-events.mjs)
(cd "$repository" && TEST_DAEMON="$release/bin/oxrouted" TEST_URL=http://127.0.0.1:3939 node tests/completion-notifications.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/focus-coordinator.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/focus-deck.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/focus-continuation.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/pane-windows.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/compact-search.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/arbitrary-merge.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/pane-highlight-edges.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/task-search.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/window-tasks.mjs"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/task-progress-typing.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/subtasks.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/completed-tasks.mjs"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/task-history.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/compact-panes.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/scale-panes.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/toolbar-scale.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/pane-density.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/composer.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/voice.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/draft-images.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/settings-independence.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/pinned-messages.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/pin-popups.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/message-reconciliation.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/live-answers.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/startup.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/downloads.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/artifact-links.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/app-links.mjs"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/next-actions.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/conversation-autorun.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/recommendation-learning.mjs)
(cd "$repository" && TEST_INBOX_URL="$api" TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/personal-inbox.mjs)
uv run --no-project python "$repository/tests/inbox-source-audit.py" "$database"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/trusted-intake.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/inbox-actions.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/inbox-drag.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/task-context-drag.mjs"
(cd "$repository" && TEST_MATH_RENDERER="$math/render.mjs" node tests/math-rendering.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/math-rendering-web.mjs"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/card-automation.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 node tests/file-workflows.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/workstream-cards.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/client-failures.mjs"
node "$repository/tests/shared-events.mjs"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/native-coordination.mjs)
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/tool-output-streaming.mjs"
node "$repository/tests/large-uploads.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/entry-jump.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/inline-review-links.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/inline-task-links.mjs"
FOCUS=1 TEST_URL=http://127.0.0.1:3939 node "$repository/tests/inline-task-links.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/task-delegation.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/quote-threads.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/quote-selection.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/agent-terminals.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/terminal-display.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/terminal-font.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/terminal-scroll.mjs"
TEST_URL=http://127.0.0.1:3939 node "$repository/tests/terminal-input-flow.mjs"
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/terminal-follow.mjs)
(cd "$repository" && TEST_URL=http://127.0.0.1:3939 TEST_DAEMON="$release/bin/oxrouted" node tests/terminals.mjs)
curl -fsS "$api/api/terminals" | jq -e 'type == "array"' >/dev/null
jq -c '.workstreams[]?' "$request" | while IFS= read -r item; do
  curl -fsS --max-time 10 -X PUT "$api/api/agents/$(jq -er .agentId <<< "$item")/workstream" \
    -H 'Content-Type: application/json' -d "$(jq -c .brief <<< "$item")" >/dev/null
done
trap - ERR TERM INT HUP
recovery_required=false
task_status done "Deployed after all active turns finished. Live daemon, frontend build ID, Tab correction, wrapping and review browser checks passed."
mv "$request" "$state/deployed.json"
request=$state/deployed.json
task_status incomplete "Deployment verified; resume the authorized follow-up work." resumeTasks
printf '%s deployed %s\n' "$(date --iso-8601=seconds)" "$commit"
