#!/usr/bin/env bash
# What ~/lazyboy-cron/ping.sh runs with the tick's reply body (lane 71796, lane 71780's section 7,
# L1), in place of the approver's own 2-minute timer. The reply carries `"join":N` (requests waiting
# on Rem) and `"robot":N` (requests the approver can move) only when above zero (tick.ts).
#
#   join  -> notify.sh count N (0 when absent, which resets the push's memory)
#   robot -> under ALLOWLIST_MODE robot (the default; ~/lazyboy-approver/env), start one approver
#            pass: systemctl --user start --no-block lazyboy-approver.service
#
# usage: on-ping.sh '<reply body>'. Tests: START_APPROVER names a command to run instead of systemctl.
set -uo pipefail

H="${APPROVER_HOME:-$HOME/lazyboy-approver}"
APP="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
body="${1:-}"

num() { printf '%s' "$body" | grep -o "\"$1\":[0-9][0-9]*" | head -n 1 | cut -d: -f2; }
join="$(num join)"
robot="$(num robot)"

"$APP/notify.sh" count "${join:-0}" || true

mode="$(grep -m1 '^ALLOWLIST_MODE=' "$H/env" 2>/dev/null | cut -d= -f2- | tr -d "\"' ")"
[ "${mode:-robot}" = robot ] || exit 0
[ "${robot:-0}" -gt 0 ] || exit 0
if [ -n "${START_APPROVER:-}" ]; then
  "$START_APPROVER"
else
  systemctl --user start --no-block lazyboy-approver.service
fi
