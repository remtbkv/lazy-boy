#!/usr/bin/env bash
# Rem's push through ntfy.sh (lane 71796, lane 71780's section 7, L2). It never names a friend: a
# count, or the approver's fixed block line. Tapping the push opens <APP_URL>/admin/requests.
#
#   notify.sh count N    N = the waiting join requests from the tick's reply (on-ping.sh). Posts
#                        "Lazy Boy: N request(s) to join" when N rises above the last count posted,
#                        and once a day while it stays above zero; remembers the count and the time
#                        in ~/lazyboy-approver/notify.state.
#   notify.sh say TEXT   one push now (approver.mjs's block and full notices).
#
# The topic is ~/lazyboy-approver/ntfy_topic (mode 600; "the topic is essentially a password",
# docs.ntfy.sh). Without that file nothing is sent and the exit is 0, so the hook is inert until
# Rem's topic is installed. APP_URL comes from ~/lazyboy-approver/env. Tests: NTFY_URL replaces
# https://ntfy.sh and NOW (epoch seconds) the clock.
set -uo pipefail

H="${APPROVER_HOME:-$HOME/lazyboy-approver}"
DAY=86400

[ -r "$H/ntfy_topic" ] || exit 0
topic="$(tr -d ' \t\r\n' <"$H/ntfy_topic")"
if ! [[ "$topic" =~ ^[A-Za-z0-9_-]{16,64}$ ]]; then
  echo "notify.sh: $H/ntfy_topic must be 16 to 64 letters, digits, - or _" >&2
  exit 1
fi
app_url="$(grep -m1 '^APP_URL=' "$H/env" 2>/dev/null | cut -d= -f2- | tr -d "\"' ")"

post() {
  local args=(-s -m 10 -o /dev/null -w '%{http_code}' -H "Title: Lazy Boy" -H "Tags: wave")
  if [ -n "$app_url" ]; then args+=(-H "Click: ${app_url%/}/admin/requests"); fi
  local code
  code="$(curl "${args[@]}" --data-binary "$1" "${NTFY_URL:-https://ntfy.sh}/$topic")"
  if [ "$code" != "200" ]; then
    echo "notify.sh: ntfy answered ${code:-nothing}" >&2
    return 1
  fi
}

case "${1:-}" in
  say)
    [ -n "${2:-}" ] || { echo "notify.sh: say needs a text" >&2; exit 2; }
    post "$2"
    ;;
  count)
    n="${2:-}"
    [[ "$n" =~ ^[0-9]+$ ]] || { echo "notify.sh: count needs a number" >&2; exit 2; }
    now="${NOW:-$(date +%s)}"
    last=0
    at=0
    if [ -r "$H/notify.state" ]; then read -r last at <"$H/notify.state" || true; fi
    [[ "$last" =~ ^[0-9]+$ ]] || last=0
    [[ "$at" =~ ^[0-9]+$ ]] || at=0
    save() { (umask 077 && printf '%s %s\n' "$1" "$2" >"$H/notify.state.tmp" && mv "$H/notify.state.tmp" "$H/notify.state"); }
    if [ "$n" -eq 0 ]; then
      [ "$last" -eq 0 ] || save 0 0
      exit 0
    fi
    if [ "$n" -gt "$last" ] || [ $((now - at)) -ge $DAY ]; then
      if [ "$n" -eq 1 ]; then text="Lazy Boy: 1 request to join"; else text="Lazy Boy: $n requests to join"; fi
      post "$text" && save "$n" "$now"
    elif [ "$n" -lt "$last" ]; then
      save "$n" "$at"
    fi
    ;;
  *)
    echo "usage: notify.sh count N | notify.sh say TEXT" >&2
    exit 2
    ;;
esac
