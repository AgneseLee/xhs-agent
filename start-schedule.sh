#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

domain="gui/$(id -u)"
label="local.xhs-agent"
launch_agents="$HOME/Library/LaunchAgents"
plist="$launch_agents/$label.plist"

if launchctl print "$domain/$label" >/dev/null 2>&1; then
  printf '%s\n' "$label 已加载。"
  exit 0
fi

mkdir -p "$launch_agents"
temp_plist="$(mktemp "$launch_agents/.$label.XXXXXX")"
trap 'rm -f -- "$temp_plist"' EXIT

codex_binary="${XHS_CODEX_BIN:-$(command -v codex || true)}"
XHS_CODEX_BIN="$codex_binary" node cli.mjs schedule-plist > "$temp_plist"
plutil -lint "$temp_plist"
mv -f -- "$temp_plist" "$plist"

launchctl bootstrap "$domain" "$plist"
printf '%s\n' "$label 已加载。"
