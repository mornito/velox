#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/velox}"
ENV_FILE="${ENV_FILE:-/etc/velox/velox.env}"

if [[ "${EUID}" -ne 0 ]]; then echo "Run as root: sudo bash deploy/install-systemd.sh" >&2; exit 1; fi
if [[ ! -f "$APP_DIR/server.js" ]]; then echo "Velox source not found at $APP_DIR. Copy the project there first or set APP_DIR." >&2; exit 1; fi
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then echo "Node.js executable not found in PATH. Install Node.js 20+ system-wide before installing Velox." >&2; exit 1; fi

if ! id velox >/dev/null 2>&1; then useradd --system --home-dir /var/lib/velox --shell /usr/sbin/nologin velox; fi
if command -v runuser >/dev/null 2>&1 && ! runuser -u velox -- "$NODE_BIN" --version >/dev/null 2>&1; then echo "The velox service user cannot execute $NODE_BIN. Install Node.js in a system-wide readable location." >&2; exit 1; fi
install -d -o root -g velox -m 0750 /etc/velox
install -d -o velox -g velox -m 0700 /var/lib/velox/data /var/lib/velox/backups

if [[ ! -f "$ENV_FILE" ]]; then
  if [[ -f "$APP_DIR/.env" ]]; then install -o root -g velox -m 0640 "$APP_DIR/.env" "$ENV_FILE";
  else echo "Missing $ENV_FILE. Create it with ADMIN_PASSWORD and GATEWAY_SECRET before installing." >&2; exit 1; fi
fi

# Keep the existing encryption secret: changing it makes saved provider keys unreadable.
if ! grep -q '^GATEWAY_SECRET=.\{32,\}' "$ENV_FILE" || grep -q '^GATEWAY_SECRET=generate-with-openssl' "$ENV_FILE"; then echo "GATEWAY_SECRET must be set to the existing real 32+ character secret in $ENV_FILE" >&2; exit 1; fi
if ! grep -q '^ADMIN_PASSWORD=.\{12,\}' "$ENV_FILE"; then echo "ADMIN_PASSWORD must be set to a 12+ character password in $ENV_FILE" >&2; exit 1; fi
set_env() {
  local name="$1" value="$2"
  if grep -q "^${name}=" "$ENV_FILE"; then
    sed -i "s#^${name}=.*#${name}=${value}#" "$ENV_FILE"
  else
    printf '%s=%s\n' "$name" "$value" >> "$ENV_FILE"
  fi
}
set_env DATA_DIR /var/lib/velox/data
set_env BACKUP_DIR /var/lib/velox/backups
set_env STORAGE_ID_FILE /etc/velox/storage.id
chown root:velox "$ENV_FILE"
chmod 0640 "$ENV_FILE"

# Migrate the conventional old installation directory only if the persistent destination is empty.
if [[ -d "$APP_DIR/data" && ! -e /var/lib/velox/data/gateway.json ]]; then
  cp -a "$APP_DIR/data/." /var/lib/velox/data/
fi
chown -R velox:velox /var/lib/velox
chmod 0700 /var/lib/velox /var/lib/velox/data /var/lib/velox/backups

# Keep the installation marker outside the VPS data volume. PENDING permits the first
# initialization; Velox replaces it with a random ID after creating its first valid state.
if [[ ! -e /etc/velox/storage.id ]]; then
  printf 'PENDING\n' > /etc/velox/storage.id
fi
chown velox:velox /etc/velox/storage.id
chmod 0600 /etc/velox/storage.id

sed -e "s|/usr/bin/node|$NODE_BIN|g" -e "s|/opt/velox|$APP_DIR|g" "$(dirname "$0")/velox.service" > /etc/systemd/system/velox.service
sed "s|/opt/velox|$APP_DIR|g" "$(dirname "$0")/velox-backup.service" > /etc/systemd/system/velox-backup.service
chown root:root /etc/systemd/system/velox.service /etc/systemd/system/velox-backup.service
chmod 0644 /etc/systemd/system/velox.service /etc/systemd/system/velox-backup.service
install -o root -g root -m 0644 "$(dirname "$0")/velox-backup.timer" /etc/systemd/system/velox-backup.timer
systemctl daemon-reload
systemctl enable velox velox-backup.timer
systemctl restart velox
systemctl --no-pager --full status velox
systemctl --no-pager status velox-backup.timer
