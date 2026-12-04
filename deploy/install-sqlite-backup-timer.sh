#!/usr/bin/env bash
set -euo pipefail

APP_USER="${APP_USER:-legal-slack-app}"
APP_GROUP="${APP_GROUP:-legal-slack-app}"
SQLITE_DB_PATH="${SQLITE_DB_PATH:-/var/lib/legal-slack-app/legal-slack-app.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-/srv/legal-slack-app/backups/sqlite}"

SCRIPT_DIR="$(
  cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1
  pwd
)"

log() {
  printf '\n==> %s\n' "$1"
}

warn() {
  printf 'warning: %s\n' "$1" >&2
}

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

sed_replacement() {
  printf '%s' "$1" | sed 's/[\\&|]/\\&/g'
}

render_backup_service() {
  local destination="$1"
  local app_user app_group sqlite_db_path backup_dir
  app_user="$(sed_replacement "$APP_USER")"
  app_group="$(sed_replacement "$APP_GROUP")"
  sqlite_db_path="$(sed_replacement "$SQLITE_DB_PATH")"
  backup_dir="$(sed_replacement "$BACKUP_DIR")"

  sed \
    -e "s|@APP_USER@|$app_user|g" \
    -e "s|@APP_GROUP@|$app_group|g" \
    -e "s|@SQLITE_DB_PATH@|$sqlite_db_path|g" \
    -e "s|@BACKUP_DIR@|$backup_dir|g" \
    "$SCRIPT_DIR/legal-slack-app-backup.service" >"$destination"
}

validate_name() {
  local label="$1"
  local value="$2"
  [[ "$value" =~ ^[a-z_][a-z0-9_-]*[$]?$ ]] ||
    fail "$label contains unsupported characters: $value"
}

validate_path() {
  local label="$1"
  local value="$2"
  [[ "$value" =~ ^/[A-Za-z0-9._/-]+$ ]] ||
    fail "$label must be an absolute path without whitespace or shell metacharacters: $value"
}

validate_inputs() {
  validate_name APP_USER "$APP_USER"
  validate_name APP_GROUP "$APP_GROUP"
  validate_path SQLITE_DB_PATH "$SQLITE_DB_PATH"
  validate_path BACKUP_DIR "$BACKUP_DIR"
  id -u "$APP_USER" >/dev/null 2>&1 || fail "Missing service user: $APP_USER"
  getent group "$APP_GROUP" >/dev/null || fail "Missing service group: $APP_GROUP"
  [ -f "$SCRIPT_DIR/legal-slack-app-backup.service" ] ||
    fail "Missing $SCRIPT_DIR/legal-slack-app-backup.service"
  [ -f "$SCRIPT_DIR/legal-slack-app-backup.timer" ] ||
    fail "Missing $SCRIPT_DIR/legal-slack-app-backup.timer"
}

install_units() {
  log "Installing SQLite backup systemd units"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  render_backup_service "$tmp_dir/legal-slack-app-backup.service"

  sudo install -d -o "$APP_USER" -g "$APP_GROUP" -m 750 "$BACKUP_DIR"
  sudo install -o root -g root -m 644 \
    "$tmp_dir/legal-slack-app-backup.service" \
    /etc/systemd/system/legal-slack-app-backup.service
  sudo install -o root -g root -m 644 \
    "$SCRIPT_DIR/legal-slack-app-backup.timer" \
    /etc/systemd/system/legal-slack-app-backup.timer
  rm -rf "$tmp_dir"
  sudo systemctl daemon-reload
}

run_initial_backup_if_possible() {
  if [ ! -f "$SQLITE_DB_PATH" ]; then
    warn "SQLite database does not exist yet: $SQLITE_DB_PATH"
    warn "Skipping immediate backup. The timer is still installed."
    return
  fi

  log "Running immediate SQLite backup"
  sudo systemctl start legal-slack-app-backup.service
  sudo journalctl -u legal-slack-app-backup.service -n 50 --no-pager
}

enable_timer() {
  log "Enabling SQLite backup timer"
  sudo systemctl enable --now legal-slack-app-backup.timer
  sudo systemctl list-timers legal-slack-app-backup.timer
}

validate_latest_backup() {
  local latest_backup
  latest_backup="$(
    sudo -u "$APP_USER" find "$BACKUP_DIR" \
      -maxdepth 1 \
      -type f \
      -name 'legal-slack-app-*.sqlite' \
      -printf '%T@ %p\n' |
      sort -n |
      tail -n 1 |
      cut -d ' ' -f 2-
  )"

  if [ -z "$latest_backup" ]; then
    warn "No SQLite backups found under $BACKUP_DIR yet."
    return
  fi

  log "Validating latest SQLite backup"
  sudo -u "$APP_USER" sqlite3 "$latest_backup" "PRAGMA quick_check;"
  sudo stat -c '%U:%G %a %n' "$latest_backup"
}

main() {
  sudo -v
  validate_inputs
  install_units
  run_initial_backup_if_possible
  enable_timer
  validate_latest_backup
}

main "$@"
