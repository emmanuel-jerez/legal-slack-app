#!/usr/bin/env bash
set -euo pipefail

log() {
  printf '\n==> %s\n' "$1"
}

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "Missing required command: $1"
}

require_env() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    fail "Set $name before running this script"
  fi
}

require_command gcloud
require_env PROJECT_ID
require_env INSTANCE_NAME
require_env ZONE
require_env BOOT_DISK_NAME

REGION="${REGION:-${ZONE%-*}}"
SNAPSHOT_POLICY_NAME="${SNAPSHOT_POLICY_NAME:-legal-slack-app-daily}"
SNAPSHOT_RETENTION_DAYS="${SNAPSHOT_RETENTION_DAYS:-14}"
SNAPSHOT_START_TIME="${SNAPSHOT_START_TIME:-09:00}"
SNAPSHOT_STORAGE_LOCATION="${SNAPSHOT_STORAGE_LOCATION:-US}"

log "Selecting Google Cloud project"
gcloud config set project "$PROJECT_ID"

log "Describing VM instance"
gcloud compute instances describe "$INSTANCE_NAME" \
  --zone "$ZONE" \
  --format='yaml(name,zone,status,machineType,serviceAccounts,networkInterfaces,disks)'

log "Describing boot disk"
gcloud compute disks describe "$BOOT_DISK_NAME" \
  --zone "$ZONE" \
  --format='yaml(name,zone,type,sizeGb,status,resourcePolicies,labels)'

if [ "${CREATE_SNAPSHOT_SCHEDULE:-0}" != "1" ]; then
  cat <<EOF

Snapshot schedule was not changed.
To create and attach the default daily snapshot schedule, rerun with:

  CREATE_SNAPSHOT_SCHEDULE=1 \\
  PROJECT_ID=$PROJECT_ID \\
  INSTANCE_NAME=$INSTANCE_NAME \\
  ZONE=$ZONE \\
  BOOT_DISK_NAME=$BOOT_DISK_NAME \\
  $0

EOF
  exit 0
fi

log "Ensuring daily snapshot schedule exists"
if ! gcloud compute resource-policies describe "$SNAPSHOT_POLICY_NAME" \
  --region "$REGION" >/dev/null 2>&1; then
  gcloud compute resource-policies create snapshot-schedule "$SNAPSHOT_POLICY_NAME" \
    --description "Daily snapshots for Legal Slack app VM boot disk" \
    --max-retention-days "$SNAPSHOT_RETENTION_DAYS" \
    --start-time "$SNAPSHOT_START_TIME" \
    --daily-schedule \
    --region "$REGION" \
    --on-source-disk-delete keep-auto-snapshots \
    --snapshot-labels app=legal-slack-app,env=production \
    --storage-location "$SNAPSHOT_STORAGE_LOCATION"
else
  printf 'Snapshot schedule already exists: %s\n' "$SNAPSHOT_POLICY_NAME"
fi

log "Ensuring snapshot schedule is attached to the boot disk"
attached_policies="$(
  gcloud compute disks describe "$BOOT_DISK_NAME" \
    --zone "$ZONE" \
    --format='value(resourcePolicies)'
)"

if printf '%s\n' "$attached_policies" | grep -Fq "$SNAPSHOT_POLICY_NAME"; then
  printf 'Snapshot schedule already attached to disk: %s\n' "$BOOT_DISK_NAME"
else
  gcloud compute disks add-resource-policies "$BOOT_DISK_NAME" \
    --resource-policies "$SNAPSHOT_POLICY_NAME" \
    --zone "$ZONE"
fi

log "GCP workstation checks complete"
