#!/usr/bin/env bash
# Installs or updates the bot on a Debian/Ubuntu VM. Run as root (sudo).
#
#   sudo deploy/install.sh            # from a checkout of this repo
#
# First run: installs Node 22, creates the tribunal user, /opt/tribunal and /etc/tribunal/env,
# then stops so you can fill in the token and config. Later runs: copy this checkout, build,
# restart. It does not pull; run `git pull` in the checkout first.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR=/opt/tribunal
ENV_FILE=/etc/tribunal/env

if [ "$(id -u)" -ne 0 ]; then
  echo "run with sudo" >&2
  exit 1
fi

# The same minimum as "engines" in package.json: node:sqlite's backup() arrived in 22.16.
NODE_MIN=22.16
# The Node the service runs (ExecStart in deploy/tribunal.service), whatever is first on PATH.
NODE_BIN=/usr/bin/node
node_ok() {
  [ -x "$NODE_BIN" ] &&
    "$NODE_BIN" -e 'const [a, b] = process.versions.node.split(".").map(Number);
      const [x, y] = process.argv[1].split(".").map(Number);
      process.exit(a > x || (a === x && b >= y) ? 0 : 1)' "$NODE_MIN"
}

if ! command -v rsync >/dev/null 2>&1; then
  echo "installing rsync"
  apt-get update -qq
  apt-get install -y -qq rsync >/dev/null
fi

if ! node_ok; then
  echo "installing Node 22"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
if ! node_ok; then
  echo "need Node $NODE_MIN or newer at $NODE_BIN (the service runs it), have $("$NODE_BIN" --version 2>/dev/null || echo none)" >&2
  exit 1
fi
echo "node $("$NODE_BIN" --version) at $NODE_BIN"

id tribunal >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin tribunal

mkdir -p "$APP_DIR" /etc/tribunal
rsync -a --delete --exclude node_modules --exclude dist --exclude data --exclude config.json --exclude .git "$REPO_DIR/" "$APP_DIR/"
mkdir -p "$APP_DIR/data/backups"

cd "$APP_DIR"
# Build with the dev dependencies (TypeScript needs @types/node), then drop them.
npm ci --no-audit --no-fund >/dev/null
npx tsc -p tsconfig.build.json
npm prune --omit=dev --no-audit --no-fund >/dev/null
chown -R tribunal:tribunal "$APP_DIR"

install -m 644 deploy/tribunal.service deploy/tribunal-backup.service deploy/tribunal-backup.timer /etc/systemd/system/
systemctl daemon-reload

first_run=0
if [ ! -f "$ENV_FILE" ]; then
  first_run=1
  cat > "$ENV_FILE" <<'EOF'
# Bot token from the Discord Developer Portal. Keep this file root-only.
DISCORD_TOKEN=
# Optional: Cloud Storage bucket name for nightly backups (no gs:// prefix).
BACKUP_BUCKET=
EOF
fi
if [ ! -f "$APP_DIR/config.json" ]; then
  first_run=1
  # Owner-only: the README allows the token in config.json instead of the env file.
  install -m 600 -o tribunal -g tribunal "$APP_DIR/config.example.json" "$APP_DIR/config.json"
fi
# Every run, so a file left readable by others, for instance by an older version of this script, is tightened.
chmod 600 "$ENV_FILE" "$APP_DIR/config.json"

if [ "$first_run" -eq 1 ]; then
  cat <<EOF

First install done. Now:
  1. Put the bot token in $ENV_FILE:  sudo nano $ENV_FILE
  2. Fill in the ids and rules:       sudo -u tribunal nano $APP_DIR/config.json
  3. Print the invite link, open it:  cd $APP_DIR && sudo -u tribunal $NODE_BIN dist/invite.js
  4. Register the slash commands:     cd $APP_DIR && sudo -u tribunal env "\$(sudo grep '^DISCORD_TOKEN=' $ENV_FILE)" $NODE_BIN --disable-warning=ExperimentalWarning dist/register.js
  5. Start it:                        sudo systemctl enable --now tribunal tribunal-backup.timer
  6. Watch it:                        sudo journalctl -u tribunal -f
EOF
else
  systemctl restart tribunal
  systemctl enable --now tribunal-backup.timer >/dev/null
  sleep 2
  systemctl --no-pager --lines=5 status tribunal || true
fi
