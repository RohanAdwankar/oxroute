#!/usr/bin/env bash
# Install the shared libraries a Playwright headless shell needs into a user directory, without root.
# The daemon puts this directory on LD_LIBRARY_PATH when it launches the browser.
set -euo pipefail
libs=${OXROUTE_BROWSER_LIBS:-$HOME/.local/share/oxroute/browser-libs}
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$libs"
cd "$stage"
apt-get download libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libxdamage1 libasound2t64 libxres1
for deb in *.deb; do dpkg-deb -x "$deb" root; done
cp -a root/usr/lib/*/*.so* "$libs/"
