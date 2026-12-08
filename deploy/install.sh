#!/usr/bin/env bash
#
# Install oxroute for the current user, without disturbing anything that is
# already running.
#
# It builds the binaries, installs the systemd units, and imports the Slack
# bot's state -- but it does not start or enable anything, and it does not
# stop the Slack bot. Both can run side by side until you decide to switch,
# because the import only reads the old database.
#
#   deploy/install.sh              binaries, units, import
#   deploy/install.sh --with-web   also build and install the web UI
#
set -euo pipefail

source_dir=$(cd "$(dirname "$0")/.." && pwd)
bin_dir="$HOME/.local/bin"
target_dir=${CARGO_TARGET_DIR:-$source_dir/target}
unit_dir="$HOME/.config/systemd/user"
config_dir="$HOME/.config/oxroute"
share_dir="$HOME/.local/share/oxroute"
with_web=false

for argument in "$@"; do
  case "$argument" in
    --with-web) with_web=true ;;
    *) echo "unknown option $argument" >&2; exit 2 ;;
  esac
done

say() { printf '\n== %s\n' "$1"; }

say "building"
cargo build --release --manifest-path "$source_dir/Cargo.toml"

web_stage=
web_pointer=
if [ "$with_web" = true ]; then
  say "validating the web UI"
  ( cd "$source_dir" && npm ci && npm run build )
  mkdir -p "$share_dir"
  web_stage=$(mktemp -d "$share_dir/web.validate.XXXXXX")
  trap 'if [ -n "$web_pointer" ]; then rm -f -- "$web_pointer"; fi; if [ -n "$web_stage" ]; then rm -rf -- "$web_stage"; fi' EXIT
  revision=$(node -e 'console.log(require(process.argv[1]).sourceRevision)' "$source_dir/.next/oxroute-source.json")
  node "$source_dir/deploy/package-web-runtime.mjs" "$source_dir" "$web_stage/next-runtime.tar.gz" "$revision"
  for item in .next package.json package-lock.json next.config.ts node_modules; do
    cp -R "$source_dir/$item" "$web_stage/$item"
  done
  [ ! -d "$source_dir/public" ] || cp -R "$source_dir/public" "$web_stage/public"
  mv "$web_stage/next-runtime.tar.gz.json" "$web_stage/payload.json"
  mv "$web_stage/next-runtime.tar.gz.validation" "$web_stage/layout-validation"
  printf '%s\n' "$revision" > "$web_stage/REVISION"
  node "$source_dir/deploy/verify-layout-evidence.mjs" "$web_stage"
fi

say "installing binaries into $bin_dir"
mkdir -p "$bin_dir"
install -m 0755 "$target_dir/release/oxrouted" "$bin_dir/oxrouted"
install -m 0755 "$target_dir/release/oxroute" "$bin_dir/oxroute"
install -m 0755 "$target_dir/release/oxroute-agent" "$bin_dir/oxroute-agent"

mkdir -p "$config_dir" "$unit_dir" "$share_dir"
install -d -m 0700 "$share_dir/tmp" "$HOME/.local/state/oxroute"

say "building equation rendering"
( cd "$source_dir/rendering" && npm ci --omit=dev --ignore-scripts )
math_bundle=$(mktemp -d "$share_dir/math.XXXXXX")
cp -R "$source_dir/rendering/." "$math_bundle/"
ln -s "$math_bundle" "$share_dir/math.next"
mv -Tf "$share_dir/math.next" "$share_dir/math"

if [ ! -f "$config_dir/env" ]; then
  say "writing a starter $config_dir/env"
  install -m 0600 "$source_dir/deploy/oxroute.env.example" "$config_dir/env"
  echo "   edit it before starting: OXROUTE_OWNER and the two Slack tokens"
fi
if [ ! -f "$config_dir/codex.env" ]; then
  install -m 0600 "$source_dir/deploy/oxroute-codex.env.example" "$config_dir/codex.env"
fi

say "installing systemd units"
install -m 0644 "$source_dir/deploy/oxroute-codex.service" "$unit_dir/oxroute-codex.service"
install -m 0644 "$source_dir/deploy/oxroute.service" "$unit_dir/oxroute.service"
if [ "$with_web" = true ]; then
  exec 9>"$HOME/.local/state/oxroute/deploy.lock"
  flock -x 9
  pointer="$web_stage.pointer"
  ln -s "$web_stage" "$pointer"
  web_pointer=$pointer
  legacy=
  if [ -d "$share_dir/web" ] && [ ! -L "$share_dir/web" ]; then
    legacy="$share_dir/web.previous.$(basename "$web_stage")"
    mv "$share_dir/web" "$legacy"
  fi
  if ! mv -Tf "$web_pointer" "$share_dir/web"; then
    if [ -n "$legacy" ]; then mv "$legacy" "$share_dir/web"; fi
    exit 1
  fi
  web_pointer=
  web_stage=
  install -m 0644 "$source_dir/deploy/oxroute-web.service" "$unit_dir/oxroute-web.service"
  install -m 0755 "$source_dir/deploy/web-only.sh" "$share_dir/web-only.sh"
  for item in frontend-artifact.mjs layout-evidence.mjs verify-layout-evidence.mjs layout-gate.json; do
    install -m 0644 "$source_dir/deploy/$item" "$share_dir/$item"
  done
fi
systemctl --user daemon-reload

say "importing the Slack bot's state"
# Reads the old database, writes only oxroute's. Safe to run again.
set +e
"$bin_dir/oxrouted" migrate
set -e

cat <<'NEXT'

== next
  1. edit ~/.config/oxroute/env
  2. oxrouted doctor                      # check what it found
  3. systemctl --user stop codex-slack    # when you are ready to switch
  4. systemctl --user enable --now oxroute
  5. point the Slack app at oxroute, or use a second app -- see MIGRATING.md

  The TUI is `oxroute`. The web UI, if installed, is on 127.0.0.1:3939.
NEXT
