#!/usr/bin/env bash
# Install (or update) the Lazy Boy approver for the login user on the Zenbook. Safe to rerun.
# It never enables the timer and never overwrites ~/lazyboy-approver/env or state.json.
# [Lane 71796: the approver has no timer of its own any more (lane 71780 section 7, L1): ping.sh's
# on-ping.sh starts the service. install.sh installs the service only, and writes a random ntfy topic
# to ~/lazyboy-approver/ntfy_topic (mode 600) when there is none. Under ALLOWLIST_MODE=manual it
# installs no browser (L3).]
#
# From the Mac, at the repo root:
#   rsync -a --exclude node_modules ops/zenbook-approver/ ubuntu:lazyboy-approver/app/
#   ssh ubuntu 'bash ~/lazyboy-approver/app/install.sh'
#
# Steps: Node check; code into ~/lazyboy-approver/app (when run from elsewhere); npm dependencies;
# Playwright's Chromium for this user (~/.cache/ms-playwright, never Google Chrome) and a check that
# it starts; the env template (mode 600, values empty); the systemd user units, verified and loaded
# but left disabled; a dry run against the fakes.
set -euo pipefail

HOME_DIR="${APPROVER_HOME:-$HOME/lazyboy-approver}"
APP="$HOME_DIR/app"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNITS="$HOME/.config/systemd/user"

node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$node_major" -lt 20 ]; then
  echo "install.sh: need Node 20 or newer, found $(node --version)" >&2
  exit 1
fi

mkdir -p "$APP" "$UNITS"
chmod 700 "$HOME_DIR"

if [ "$SRC" != "$(cd "$APP" && pwd)" ]; then
  rsync -a --exclude node_modules "$SRC/" "$APP/"
fi

# The Zenbook records the pool cameras: everything below runs niced, and the two node runs inside
# a transient unit with the service's own caps.
capped() {
  systemd-run --user --wait --pipe --collect --quiet -p MemoryMax=800M -p CPUQuota=50% -p Nice=10 \
    -p WorkingDirectory="$APP" /usr/bin/node "$@"
}

echo "== npm dependencies (package-lock.json)"
(cd "$APP" || exit 1; nice -n 10 npm ci --omit=dev --no-audit --no-fund --loglevel=error)

if grep -q '^ALLOWLIST_MODE=manual' "$HOME_DIR/env" 2>/dev/null; then
  echo "== Playwright Chromium: skipped (ALLOWLIST_MODE=manual)"
else
  echo "== Playwright Chromium"
  (cd "$APP" || exit 1; nice -n 10 npx --no-install playwright install chromium)
  if ! capped "$APP/check-chromium.mjs"; then
  echo "install.sh: Chromium does not start; its system libraries may be missing:" >&2
  echo "  cd $APP && sudo npx playwright install-deps chromium" >&2
  exit 1
  fi
fi

echo "== env"
if [ ! -e "$HOME_DIR/env" ]; then
  install -m 600 "$APP/env.example" "$HOME_DIR/env"
  echo "wrote $HOME_DIR/env (values empty)"
else
  chmod 600 "$HOME_DIR/env"
  # Keys the template gained since the env was written are appended empty; no line is changed.
  added=""
  while IFS= read -r line; do
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    if ! grep -q "^${key}=" "$HOME_DIR/env"; then
      printf '%s=\n' "$key" >>"$HOME_DIR/env"
      added="$added $key"
    fi
  done <"$APP/env.example"
  echo "kept the existing $HOME_DIR/env${added:+; appended empty:$added}"
fi
# The dashboard session signs in as Rem: owner-only, like the env.
if [ -e "$HOME_DIR/spotify-state.json" ]; then chmod 600 "$HOME_DIR/spotify-state.json"; fi

echo "== ntfy topic"
if [ ! -e "$HOME_DIR/ntfy_topic" ]; then
  (umask 077 && printf 'lazyboy-%s\n' "$(head -c 15 /dev/urandom | base32 | tr -d '=' | tr 'A-Z' 'a-z')" >"$HOME_DIR/ntfy_topic")
  echo "wrote $HOME_DIR/ntfy_topic; Rem subscribes to it in the ntfy app"
else
  chmod 600 "$HOME_DIR/ntfy_topic"
  echo "kept $HOME_DIR/ntfy_topic"
fi
chmod 755 "$APP/notify.sh" "$APP/on-ping.sh"

echo "== systemd user unit (no timer: ping.sh starts it)"
install -m 644 "$APP/lazyboy-approver.service" "$UNITS/"
systemd-analyze --user verify "$UNITS/lazyboy-approver.service"
systemctl --user daemon-reload
if [ -e "$UNITS/lazyboy-approver.timer" ]; then
  echo "lazyboy-approver.timer (an earlier install's, unused): $(systemctl --user is-enabled lazyboy-approver.timer 2>/dev/null || true)"
fi

echo "== dry run against the fakes"
capped "$APP/approver.mjs" --fake --dry-run

cat <<EOF

Installed. Nothing runs until ~/lazyboy-cron/ping.sh calls $APP/on-ping.sh and the deployed app
answers with join or robot counts. Before the robot adds anyone: fill $HOME_DIR/env, save the dashboard
session as $HOME_DIR/spotify-state.json, then
  node $APP/approver.mjs --list        (must print your current User Management list)
  node $APP/approver.mjs --verified
Until then every approved request falls back to your own add and "Added" on /admin/requests.
EOF
