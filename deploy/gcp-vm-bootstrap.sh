#!/usr/bin/env bash
set -euo pipefail

APP_USER="${APP_USER:-legal-slack-app}"
APP_GROUP="${APP_GROUP:-legal-slack-app}"
APP_HOME="${APP_HOME:-/var/lib/legal-slack-app}"
APP_ROOT="${APP_ROOT:-/opt/legal-slack-app}"
CONFIG_DIR="${CONFIG_DIR:-/etc/legal-slack-app}"
BWS_ENV_FILE="${BWS_ENV_FILE:-$CONFIG_DIR/bws.env}"
BACKUP_DIR="${BACKUP_DIR:-/srv/legal-slack-app/backups/sqlite}"
NODE_VERSION="${NODE_VERSION:-24.16.0}"
PNPM_VERSION="${PNPM_VERSION:-11.5.1}"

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

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "Missing required command: $1"
}

version_at_least() {
  dpkg --compare-versions "$1" ge "$2"
}

installed_node_version() {
  if command -v node >/dev/null 2>&1; then
    node --version | sed 's/^v//'
  fi
}

check_os() {
  if [ ! -r /etc/os-release ]; then
    fail "Cannot read /etc/os-release"
  fi

  # shellcheck disable=SC1091
  . /etc/os-release

  if [ "${ID:-}" != "debian" ] || [ "${VERSION_ID:-}" != "13" ]; then
    if [ "${ALLOW_UNSUPPORTED_OS:-0}" != "1" ]; then
      fail "Expected Debian 13. Set ALLOW_UNSUPPORTED_OS=1 to continue anyway."
    fi

    warn "Continuing on unsupported OS: ${PRETTY_NAME:-unknown}"
  fi
}

record_baseline() {
  log "Recording VM baseline"
  cat /etc/os-release
  uname -m
  free -h
  df -h /
  sudo whoami
  systemctl --version
}

install_packages() {
  log "Installing Debian baseline packages"
  local packages=(
    ca-certificates
    curl
    git
    gnupg
    sqlite3
    unzip
    xz-utils
  )

  if [ "${INSTALL_JQ:-0}" = "1" ]; then
    packages+=(jq)
  fi

  sudo apt update
  sudo apt install -y "${packages[@]}"
}

node_distro() {
  case "$(dpkg --print-architecture)" in
    amd64)
      printf 'linux-x64\n'
      ;;
    arm64)
      printf 'linux-arm64\n'
      ;;
    *)
      fail "Unsupported Debian architecture: $(dpkg --print-architecture)"
      ;;
  esac
}

install_node() {
  local current_version
  current_version="$(installed_node_version || true)"

  if [ "${FORCE_NODE_INSTALL:-0}" != "1" ] &&
    [ -n "$current_version" ] &&
    version_at_least "$current_version" "$NODE_VERSION"; then
    log "Node.js $current_version already satisfies required version $NODE_VERSION"
    return
  fi

  log "Installing Node.js $NODE_VERSION from official binary tarball"
  require_command curl
  require_command sha256sum
  require_command tar

  local distro
  distro="$(node_distro)"

  local tmp_dir
  tmp_dir="$(mktemp -d)"

  (
    trap 'rm -rf "$tmp_dir"' EXIT
    cd "$tmp_dir"
    curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-$distro.tar.xz"
    curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
    grep " node-v$NODE_VERSION-$distro.tar.xz$" SHASUMS256.txt | sha256sum -c -

    sudo install -d -m 755 /opt/nodejs
    sudo tar -xJf "node-v$NODE_VERSION-$distro.tar.xz" -C /opt/nodejs
    sudo ln -sfn "/opt/nodejs/node-v$NODE_VERSION-$distro" /opt/nodejs/current
    sudo ln -sfn /opt/nodejs/current/bin/node /usr/local/bin/node
    sudo ln -sfn /opt/nodejs/current/bin/npm /usr/local/bin/npm
    sudo ln -sfn /opt/nodejs/current/bin/npx /usr/local/bin/npx
    sudo ln -sfn /opt/nodejs/current/bin/corepack /usr/local/bin/corepack
  )
}

install_pnpm() {
  log "Enabling pnpm $PNPM_VERSION through Corepack"
  require_command node
  require_command corepack

  local node_version
  node_version="$(installed_node_version)"
  version_at_least "$node_version" "$NODE_VERSION" ||
    fail "Node.js $node_version is older than required $NODE_VERSION"

  local corepack_bin
  corepack_bin="$(command -v corepack)"

  sudo "$corepack_bin" enable --install-directory /usr/local/bin pnpm
  sudo "$corepack_bin" install -g "pnpm@$PNPM_VERSION"

  local actual_pnpm_version
  actual_pnpm_version="$(pnpm --version)"
  if [ "$actual_pnpm_version" != "$PNPM_VERSION" ]; then
    fail "Expected pnpm $PNPM_VERSION, got $actual_pnpm_version"
  fi
}

install_bws_binary_if_requested() {
  if [ -z "${BWS_BINARY_PATH:-}" ]; then
    return
  fi

  [ -f "$BWS_BINARY_PATH" ] || fail "BWS_BINARY_PATH does not exist: $BWS_BINARY_PATH"

  log "Installing Bitwarden Secrets Manager CLI from BWS_BINARY_PATH"
  sudo install -m 755 "$BWS_BINARY_PATH" /usr/local/bin/bws
}

create_service_user_and_dirs() {
  log "Creating service user and production directories"

  if ! getent group "$APP_GROUP" >/dev/null; then
    sudo groupadd --system "$APP_GROUP"
  fi

  if ! id -u "$APP_USER" >/dev/null 2>&1; then
    sudo useradd --system \
      --gid "$APP_GROUP" \
      --home-dir "$APP_HOME" \
      --shell /usr/sbin/nologin \
      "$APP_USER"
  fi

  sudo install -d -o "$APP_USER" -g "$APP_GROUP" -m 755 "$APP_ROOT"
  sudo install -d -o "$APP_USER" -g "$APP_GROUP" -m 755 "$APP_ROOT/releases"
  sudo install -d -o "$APP_USER" -g "$APP_GROUP" -m 750 "$APP_HOME"
  sudo install -d -o "$APP_USER" -g "$APP_GROUP" -m 750 /var/log/legal-slack-app
  sudo install -d -o root -g "$APP_GROUP" -m 750 "$CONFIG_DIR"
  sudo install -d -o "$APP_USER" -g "$APP_GROUP" -m 750 "$BACKUP_DIR"
}

prepare_bws_env_file() {
  log "Preparing BWS bootstrap env file permissions"

  if [ ! -e "$BWS_ENV_FILE" ]; then
    sudo install -o root -g "$APP_GROUP" -m 640 /dev/null "$BWS_ENV_FILE"
    warn "Created empty $BWS_ENV_FILE. Add only BWS_ACCESS_TOKEN with sudoedit."
  else
    sudo chown "root:$APP_GROUP" "$BWS_ENV_FILE"
    sudo chmod 640 "$BWS_ENV_FILE"
  fi
}

validate_install() {
  log "Validating bootstrap result"
  git --version
  sqlite3 --version
  curl --version | head -n 1
  node --version
  corepack --version
  pnpm --version
  sudo -u "$APP_USER" bash -lc 'cd / && pnpm --version'

  if command -v bws >/dev/null 2>&1; then
    bws --version
    bws run --help >/dev/null
  else
    warn "bws is not installed yet. Install it from the approved Bitwarden source before deploying."
  fi

  id "$APP_USER"
  sudo stat -c '%U:%G %a %n' "$APP_HOME" "$BACKUP_DIR" "$CONFIG_DIR" "$BWS_ENV_FILE"
}

main() {
  sudo -v
  check_os
  record_baseline
  install_packages
  install_node
  install_pnpm
  install_bws_binary_if_requested
  create_service_user_and_dirs
  prepare_bws_env_file
  validate_install

  cat <<EOF

Bootstrap complete.

Next manual step on the VM:

  sudoedit $BWS_ENV_FILE

The file should contain only:

  BWS_ACCESS_TOKEN=<production-machine-account-token>

Then deploy a reviewed release with deploy/gcp-deploy-release.sh.
EOF
}

main "$@"
