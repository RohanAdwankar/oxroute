#!/usr/bin/env bash
# Activate a prepared UI release without interrupting daemon-owned sessions.
set -euo pipefail
umask 077
api=${OXROUTE_API:-http://127.0.0.1:8787}
state=${OXROUTE_DEPLOY_STATE:-$HOME/.local/state/oxroute}
request=${OXROUTE_DEPLOY_REQUEST:-$state/pending-deployment.json}
test -f "$request" || exit 0
exec 9>"$state/deploy.lock"
flock -n 9 || exit 0
if test -n "${OXROUTE_DEPLOY_REQUEST_ID:-}"; then
  test -f "$request" && test "$(jq -er .requestId "$request")" = "$OXROUTE_DEPLOY_REQUEST_ID" || exit 0
fi
idle() { curl -fsS --max-time 10 -H 'x-oxroute-task-notes: deferred' "$api/api/state" | jq -e '[.agents[] | select(.status == "working")] | length == 0' >/dev/null; }
wait_idle=$(jq -r '.waitForIdle // false' "$request")
if test "$wait_idle" = true; then
  idle || exit 0
  sleep 2
  idle || exit 0
fi
release=$(jq -er .release "$request")
version=$(jq -er .version "$request")
web=$HOME/.local/share/oxroute/web
for binary in oxrouted oxroute-agent oxroute; do
  if ! cmp -s "$release/bin/$binary" "$HOME/.local/bin/$binary"; then exit 75; fi
done
# Math rendering also belongs to the daemon's runtime.
if ! diff -qr --exclude=REVISION "$release/math" "$HOME/.local/share/oxroute/math" >/dev/null; then exit 75; fi
jq -e '.prepared and .sealed and .checksPassed and .activationReady' "$request" >/dev/null
jq -e 'all((.tasks[]?, .resumeTasks[]?); type == "object" and (.id | type == "string" and length > 0) and (.text | type == "string" and length > 0))' "$request" >/dev/null
repository=$(jq -er '.frontendSourceRepository // .repository' "$request")
commit=$(jq -er '.webArtifactCommit // .commit' "$request")
test "$(git -C "$repository" rev-parse HEAD)" = "$commit"
test -z "$(git -C "$repository" status --porcelain --untracked-files=no)"
test "$(cat "$release/web/REVISION")" = "$commit"
for pair in 'oxrouted binarySha256' 'oxroute-agent agentBinarySha256' 'oxroute tuiBinarySha256'; do
  read -r binary field <<< "$pair"
  test "$(sha256sum "$release/bin/$binary" | cut -d ' ' -f1)" = "$(jq -er ".$field" "$request")"
done
current=$(curl -fsS --max-time 10 http://127.0.0.1:3939/api/version | jq -er .version)
test "$(cat "$release/web/.next/BUILD_ID")" = "$version"
node "$(dirname "$0")/verify-layout-evidence.mjs" "$release/web"
backend=$(systemctl --user show oxroute.service oxroute-codex.service -p MainPID)
previous=$(readlink -f "$web")
next=$web.next
cleanup() { rm -f "$next"; }
trap cleanup EXIT
restore() {
  local failure=${1:-1}
  trap - ERR
  trap '' TERM INT HUP
  rm -f "$next"
  ln -s "$previous" "$next"
  mv -Tf "$next" "$web"
  mv "$request" "$state/failed-frontend-deployment.json"
  systemctl --user restart oxroute-web.service
  test "$(curl --retry 30 --retry-max-time 60 --max-time 5 --retry-delay 1 --retry-connrefused -fsS http://127.0.0.1:3939/api/version | jq -er .version)" = "$current"
  printf '%s\n' 'Frontend activation failed; previous UI restored.' >&2
  exit "$failure"
}
activation=$state/frontend-activation.json
if test "$current" != "$version"; then
if test "$wait_idle" = true; then idle || exit 0; fi
jq -n --arg version "$version" --arg previous "$current" --arg backend "$backend" '{version:$version,previousWebVersion:$previous,retainedBackendProcesses:$backend}' > "$activation.next"
mv -Tf "$activation.next" "$activation"
ln -s "$release/web" "$next"
trap 'restore "$?"' ERR
trap 'restore 143' TERM
trap 'restore 130' INT
trap 'restore 129' HUP
mv -Tf "$next" "$web"
systemctl --user restart oxroute-web.service
observed=$(curl --retry 30 --retry-max-time 60 --max-time 5 --retry-delay 1 --retry-connrefused -fsS http://127.0.0.1:3939/api/version | jq -er .version)
test "$observed" = "$version"
test "$(systemctl --user show oxroute.service oxroute-codex.service -p MainPID)" = "$backend"
curl -fsS --max-time 10 "$api/api/health" >/dev/null
trap - ERR TERM INT HUP
fi
test "$(jq -er .version "$activation")" = "$version"
test "$(jq -er .retainedBackendProcesses "$activation")" = "$backend"
current=$(jq -er .previousWebVersion "$activation")
# Keep the request durable until bookkeeping succeeds. A retry of an already
# active version completes its handoff without restarting any service.
jq -c '.workstreams[]?' "$request" | while IFS= read -r item; do
  curl -fsS --max-time 10 -X PUT "$api/api/agents/$(jq -er .agentId <<< "$item")/workstream" -H 'Content-Type: application/json' -d "$(jq -c .brief <<< "$item")" >/dev/null
done
for group in tasks resumeTasks; do
  status=done
  note='Frontend deployment verified; daemon and Codex processes retained.'
  if test "$group" = resumeTasks; then status=incomplete; note='Frontend deployment verified; resume the authorized follow-up work.'; fi
  jq -c --arg group "$group" --arg status "$status" --arg note "$note" '. as $r | .[$group][]? | {id,text,agentId:$r.agentId,status:$status,note:$note}' "$request" |
  while IFS= read -r task; do
    curl -fsS --max-time 10 -X PUT "$api/api/tasks/$(jq -er .id <<< "$task")" -H 'Content-Type: application/json' -d "$task" >/dev/null
  done
done
jq --arg previous "$current" --arg backend "$backend" '. + {live:true,activation:"frontend",previousWebVersion:$previous,retainedBackendProcesses:$backend}' "$request" > "$state/deployed.json.next"
cp "$request" "$state/frontend-deployment-receipt.json"
mv -Tf "$state/deployed.json.next" "$state/deployed.json"
rm "$request"
printf '%s\n' 'Frontend activated; daemon and Codex processes retained.'
