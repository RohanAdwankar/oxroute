#!/usr/bin/env bash
# Apply a separately queued frontend through the existing web-only workflow.
set -euo pipefail
umask 077
state=${OXROUTE_DEPLOY_STATE:-$HOME/.local/state/oxroute}
request=$state/pending-compatible-frontend.json
test -f "$request" || exit 0
exec 8<"$request"
receipt=/proc/self/fd/8
request_id=$(jq -er .requestId "$receipt")
version=$(jq -er .version "$receipt")
export OXROUTE_DEPLOY_REQUEST=$request OXROUTE_DEPLOY_REQUEST_ID=$request_id
stage=waiting
finish() {
  local result=$?
  trap - EXIT
  if test "$result" != 0 && test "$stage" = waiting; then stage=failed; fi
  if test "$stage" != waiting; then
    exec 9>"$state/deploy.lock"
    flock -x 9
    local timer_result=null timer_stopped=false
    if test ! -f "$request" || cmp -s "$receipt" "$request"; then
      if test "$stage" = activated; then rm -f "$request"; fi
      timer_result=0
      systemctl --user stop compatible-frontend.timer || timer_result=$?
      if test "$timer_result" = 0; then timer_stopped=true; fi
    fi
    mkdir -p "$state/frontend-receipts"
    local saved="$state/frontend-receipts/$(printf '%s' "$request_id" | sha256sum | cut -d ' ' -f1).json"
    jq --arg stage "$stage" --argjson result "$result" --argjson timerResult "$timer_result" --argjson stopped "$timer_stopped" '. + {stage:$stage,commandExitCode:$result,timerStopExitCode:$timerResult,timerStopped:$stopped}' "$receipt" > "$saved.next"
    mv -f "$saved.next" "$saved"
    cp "$saved" "$state/compatible-frontend-receipt.json.next"
    mv -f "$state/compatible-frontend-receipt.json.next" "$state/compatible-frontend-receipt.json"
  fi
  exit "$result"
}
trap finish EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP
result=0
"$(dirname "${BASH_SOURCE[0]}")/web-only.sh" || result=$?
if test "$result" != 0; then stage=failed
elif test -f "$state/frontend-deployment-receipt.json" && test -f "$state/deployed.json" && jq -e --arg id "$request_id" --arg version "$version" '.requestId == $id and .version == $version' "$state/frontend-deployment-receipt.json" >/dev/null && jq -e --arg id "$request_id" --arg version "$version" '.requestId == $id and .version == $version and .live and .activation == "frontend"' "$state/deployed.json" >/dev/null && test "$(curl -fsS --max-time 10 http://127.0.0.1:3939/api/version | jq -er .version)" = "$version"; then
  stage=activated
elif test -f "$request" && ! cmp -s "$receipt" "$request"; then stage=superseded
elif test -f "$request" && cmp -s "$receipt" "$request"; then stage=waiting
else stage=unconfirmed; result=1
fi
exit "$result"
