#!/usr/bin/env bash
set -euo pipefail

APP_USER="${APP_USER:-legal-slack-app}"
APP_GROUP="${APP_GROUP:-legal-slack-app}"
APP_HOME="${APP_HOME:-/var/lib/legal-slack-app}"
APP_ROOT="${APP_ROOT:-/opt/legal-slack-app}"
RELEASES_DIR="${RELEASES_DIR:-$APP_ROOT/releases}"
CURRENT_LINK="${CURRENT_LINK:-$APP_ROOT/current}"
BWS_ENV_FILE="${BWS_ENV_FILE:-/etc/legal-slack-app/bws.env}"
SQLITE_DB_PATH="${SQLITE_DB_PATH:-/var/lib/legal-slack-app/legal-slack-app.sqlite}"
INSTALL_SERVICE="${INSTALL_SERVICE:-1}"
RESTART_SERVICE="${RESTART_SERVICE:-1}"
RUN_HEALTH_CHECK="${RUN_HEALTH_CHECK:-1}"
SOURCE_REPO_DIR="${SOURCE_REPO_DIR:-}"
RESOLVED_SOURCE_REPO_DIR=""
USE_SOURCE_CHECKOUT=0

log() {
  printf '\n==> %s\n' "$1"
}

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

require_env() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    fail "Set $name before running this script"
  fi
}

resolve_source_repo_dir() {
  if [ -n "$SOURCE_REPO_DIR" ]; then
    printf '%s\n' "$SOURCE_REPO_DIR"
    return
  fi

  local script_dir source_candidate
  script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  source_candidate="$(cd "$script_dir/.." && pwd)"

  if [ -e "$source_candidate/.git" ]; then
    printf '%s\n' "$source_candidate"
  fi
}

source_git() {
  local source_repo_dir="$1"
  shift

  if [ "$(id -u)" = "0" ] &&
    [ -n "${SUDO_USER:-}" ] &&
    [ "$SUDO_USER" != "root" ]; then
    sudo -u "$SUDO_USER" git -C "$source_repo_dir" "$@"
    return
  fi

  git -C "$source_repo_dir" "$@"
}

infer_release_inputs() {
  local source_repo_dir
  source_repo_dir="$(resolve_source_repo_dir || true)"
  RESOLVED_SOURCE_REPO_DIR="$source_repo_dir"

  if [ -n "$source_repo_dir" ] && [ -z "${REPO_URL:-}" ]; then
    USE_SOURCE_CHECKOUT=1
  fi

  if [ -n "$source_repo_dir" ] && [ -z "${RELEASE_SHA:-}" ]; then
    RELEASE_SHA="$(
      source_git "$source_repo_dir" rev-parse --verify HEAD 2>/dev/null || true
    )"
  fi
}

shell_quote() {
  printf '%q' "$1"
}

app_env_args() {
  printf 'HOME=%s\n' "$APP_HOME"

  if [ -n "${GIT_SSH_COMMAND:-}" ]; then
    printf 'GIT_SSH_COMMAND=%s\n' "$GIT_SSH_COMMAND"
  fi
}

run_as_app() {
  local env_args=()
  while IFS= read -r env_arg; do
    env_args+=("$env_arg")
  done < <(app_env_args)

  sudo -u "$APP_USER" env "${env_args[@]}" "$@"
}

run_shell_as_app() {
  local env_args=()
  while IFS= read -r env_arg; do
    env_args+=("$env_arg")
  done < <(app_env_args)

  sudo -u "$APP_USER" env "${env_args[@]}" bash -lc "$1"
}

validate_inputs() {
  infer_release_inputs
  require_env RELEASE_SHA
  if [ "$USE_SOURCE_CHECKOUT" != "1" ]; then
    require_env REPO_URL
  fi

  id -u "$APP_USER" >/dev/null 2>&1 || fail "Missing service user: $APP_USER"
  [ -d "$RELEASES_DIR" ] || fail "Missing releases directory: $RELEASES_DIR"
  run_shell_as_app "test -r $(shell_quote "$BWS_ENV_FILE")" ||
    fail "BWS env file is not readable by $APP_USER: $BWS_ENV_FILE"
  run_shell_as_app 'command -v pnpm >/dev/null' ||
    fail "Missing pnpm on $APP_USER PATH"
  run_shell_as_app 'command -v bws >/dev/null' ||
    fail "Missing bws on $APP_USER PATH"
}

clone_or_update_release() {
  local release_dir="$1"

  log "Preparing release directory $release_dir"
  if [ "$USE_SOURCE_CHECKOUT" = "1" ]; then
    if [ -e "$release_dir" ]; then
      if [ -f "$release_dir/.release-export-complete" ]; then
        log "Reusing exported release directory $release_dir"
        return
      fi

      fail "Release path already exists: $release_dir"
    fi

    source_git "$RESOLVED_SOURCE_REPO_DIR" cat-file -e "$RELEASE_SHA^{commit}" ||
      fail "Release commit is not available in source checkout: $RELEASE_SHA"
    local temporary_release_dir
    temporary_release_dir="$RELEASES_DIR/.${RELEASE_SHA}.tmp.$$"
    run_as_app mkdir "$temporary_release_dir"

    if ! source_git "$RESOLVED_SOURCE_REPO_DIR" archive --format=tar "$RELEASE_SHA" |
      run_as_app tar -xf - -C "$temporary_release_dir"; then
      run_as_app rm -rf "$temporary_release_dir"
      fail "Failed to export release: $RELEASE_SHA"
    fi

    if ! run_as_app touch "$temporary_release_dir/.release-export-complete"; then
      run_as_app rm -rf "$temporary_release_dir"
      fail "Failed to mark release export complete: $RELEASE_SHA"
    fi

    run_as_app mv "$temporary_release_dir" "$release_dir"
    return
  fi

  if [ -e "$release_dir" ] && [ ! -d "$release_dir/.git" ]; then
    fail "Release path exists but is not a Git checkout: $release_dir"
  fi

  if [ ! -d "$release_dir/.git" ]; then
    run_as_app git clone "$REPO_URL" "$release_dir"
  fi

  run_as_app git -C "$release_dir" fetch --tags --force origin
  run_as_app git -C "$release_dir" checkout --detach "$RELEASE_SHA"
  run_as_app git -C "$release_dir" rev-parse --verify HEAD
}

build_and_verify_release() {
  local release_dir="$1"
  local release_dir_q
  release_dir_q="$(shell_quote "$release_dir")"

  log "Installing, building, and verifying release"
  run_shell_as_app "cd $release_dir_q && pnpm install --frozen-lockfile && pnpm build && pnpm verify"
}

run_health_check() {
  local release_dir="$1"
  local release_dir_q bws_env_q sqlite_db_q
  release_dir_q="$(shell_quote "$release_dir")"
  bws_env_q="$(shell_quote "$BWS_ENV_FILE")"
  sqlite_db_q="$(shell_quote "$SQLITE_DB_PATH")"

  if [ "$RUN_HEALTH_CHECK" != "1" ]; then
    log "Skipping BWS health check because RUN_HEALTH_CHECK=$RUN_HEALTH_CHECK"
    return
  fi

  log "Running production health check through BWS"
  run_shell_as_app "cd $release_dir_q && set -a; . $bws_env_q; set +a; NODE_ENV=production LOG_LEVEL=info SQLITE_DB_PATH=$sqlite_db_q bws run --shell /bin/bash -- 'pnpm health-check'"
}

promote_release() {
  local release_dir="$1"

  log "Promoting release"
  sudo ln -sfn "$release_dir" "$CURRENT_LINK"
}

install_and_restart_service() {
  local release_dir="$1"

  if [ "$INSTALL_SERVICE" = "1" ]; then
    log "Installing systemd service"
    sudo install -o root -g root -m 644 \
      "$release_dir/deploy/legal-slack-app.service" \
      /etc/systemd/system/legal-slack-app.service
    sudo systemctl daemon-reload
    sudo systemctl enable legal-slack-app
  fi

  if [ "$RESTART_SERVICE" = "1" ]; then
    log "Restarting service"
    sudo systemctl restart legal-slack-app
    sudo systemctl status legal-slack-app --no-pager
  else
    log "Service restart skipped because RESTART_SERVICE=$RESTART_SERVICE"
  fi
}

main() {
  sudo -v
  validate_inputs

  local release_dir
  release_dir="$RELEASES_DIR/$RELEASE_SHA"

  clone_or_update_release "$release_dir"
  build_and_verify_release "$release_dir"
  run_health_check "$release_dir"
  promote_release "$release_dir"
  install_and_restart_service "$release_dir"

  cat <<EOF

Deploy complete.

Useful follow-up checks:

  sudo journalctl -u legal-slack-app -n 100 --no-pager
  sudo journalctl -u legal-slack-app -f

EOF
}

main "$@"
