#!/usr/bin/env bash
# Install (or update) the Lazy Boy approver for the login user on the Zenbook. Safe to rerun.
# It never enables the timer and never overwrites ~/lazyboy-approver/env or state.json.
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

echo "== Playwright Chromium"
(cd "$APP" || exit 1; nice -n 10 npx --no-install playwright install chromium)
if ! capped "$APP/check-chromium.mjs"; then
  echo "install.sh: Chromium does not start; its system libraries may be missing:" >&2
  echo "  cd $APP && sudo npx playwright install-deps chromium" >&2
  exit 1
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

echo "== systemd user units (timer left disabled)"
install -m 644 "$APP/lazyboy-approver.service" "$APP/lazyboy-approver.timer" "$UNITS/"
systemd-analyze --user verify "$UNITS/lazyboy-approver.service" "$UNITS/lazyboy-approver.timer"
systemctl --user daemon-reload
echo "lazyboy-approver.timer: $(systemctl --user is-enabled lazyboy-approver.timer 2>/dev/null || true)"

echo "== dry run against the fakes"
capped "$APP/approver.mjs" --fake --dry-run

cat <<EOF

Installed. The timer is not enabled. Before enabling it: fill $HOME_DIR/env, save the dashboard
session as $HOME_DIR/spotify-state.json, deploy the app with the admin API, and run one pass by hand:
  node $APP/approver.mjs --dry-run
Then:
  systemctl --user enable --now lazyboy-approver.timer
EOF
