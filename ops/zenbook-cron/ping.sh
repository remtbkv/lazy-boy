#!/usr/bin/env bash
# Closed-app listen-history sync: hit lazyboy production /api/cron/sync with CRON_SECRET.
# Replaces the cron-job.org pinger, whose bearer no longer matched production (401 since
# at least 2026-08-06). Runs here because this box is already always-on for the recorder.
set -uo pipefail
. "$HOME/lazyboy-cron/env"
out=$(curl -s -m 60 -w "\n%{http_code}" -H "Authorization: Bearer $CRON_SECRET" "$SYNC_URL")
code=$(printf "%s" "$out" | tail -1)
body=$(printf "%s" "$out" | head -n -1)
printf "%s http=%s %s\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$code" "$body" >> "$HOME/lazyboy-cron/ping.log"
tail -n 2000 "$HOME/lazyboy-cron/ping.log" > "$HOME/lazyboy-cron/.ping.log.tmp" && mv "$HOME/lazyboy-cron/.ping.log.tmp" "$HOME/lazyboy-cron/ping.log"
# Lane 71796 (lane 71780's section 7, L1): the reply's waiting join requests go to the approver's
# hook (Rem's ntfy push, the robot's start). It never changes this script's exit status.
if [ "$code" = "200" ] && [ -x "$HOME/lazyboy-approver/app/on-ping.sh" ]; then
  timeout 30 "$HOME/lazyboy-approver/app/on-ping.sh" "$body" >> "$HOME/lazyboy-cron/hook.log" 2>&1 || true
  if [ -s "$HOME/lazyboy-cron/hook.log" ]; then
    tail -n 500 "$HOME/lazyboy-cron/hook.log" > "$HOME/lazyboy-cron/.hook.log.tmp" && mv "$HOME/lazyboy-cron/.hook.log.tmp" "$HOME/lazyboy-cron/hook.log"
  fi
fi
[ "$code" = "200" ]
