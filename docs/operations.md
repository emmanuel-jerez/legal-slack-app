# Legal Slack App Operations

This runbook covers the controlled internal launch path for the Legal Slack
intake app. The production process runs as an always-on Slack Socket Mode app,
so no inbound HTTP listener is required.

## Production Paths

- Releases: `/opt/legal-slack-app/releases/<git-sha>`
- Current release symlink: `/opt/legal-slack-app/current`
- SQLite database: `/var/lib/legal-slack-app/legal-slack-app.sqlite`
- SQLite backups: `/srv/legal-slack-app/backups/sqlite/`
- Runtime logs: `journalctl -u legal-slack-app`
- Optional exported logs: `/var/log/legal-slack-app/`
- BWS bootstrap env file: `/etc/legal-slack-app/bws.env`

The service user must own `/var/lib/legal-slack-app` and must be able to read
`/etc/legal-slack-app/bws.env`. Do not store Slack, OpenAI, Asana, or Google
secrets in the repository or in release directories.

Keep backup storage outside `/var/lib/legal-slack-app` so a database directory
mistake cannot delete the newest recovery points.

The database holds Legal request content: request summaries and details, and,
in `slack_file_analysis_cache`, text extracted from Word, Excel, CSV, text, and
RTF attachments. Each time the app handles a direct message, it deletes cache
rows written more than 7 days earlier, so with no DM traffic, older rows stay
until the next message. Backups keep whatever was in the database when they were
taken. Protect and retire backups with that in mind.

## GCP Debian VM Deployment Scripts

The `deploy/` directory includes helper scripts for the Google Cloud Debian VM
production path. They are intended to be run from a checkout of this repository
while keeping secrets and launch decisions outside of automation. Commands in
this section assume the current directory is the repository root unless another
path is shown.

Run the workstation checks from a local repository checkout on a machine with
`gcloud` authenticated:

```sh
PROJECT_ID=<gcp-project-id> \
INSTANCE_NAME=<vm-instance-name> \
ZONE=<zone> \
BOOT_DISK_NAME=<boot-disk-name> \
./deploy/gcp-workstation-checks.sh
```

To create and attach the default daily boot-disk snapshot schedule, rerun with
`CREATE_SNAPSHOT_SCHEDULE=1` after IT has approved the retention and storage
location:

```sh
CREATE_SNAPSHOT_SCHEDULE=1 \
PROJECT_ID=<gcp-project-id> \
INSTANCE_NAME=<vm-instance-name> \
ZONE=<zone> \
BOOT_DISK_NAME=<boot-disk-name> \
./deploy/gcp-workstation-checks.sh
```

On a fresh Debian VM, install only enough system tooling to clone the
repository, then run the bootstrap script from that clone:

```sh
sudo apt update
sudo apt install -y ca-certificates git
git clone git@gitlab.com:beauty-co/legal-slack-app.git
cd legal-slack-app
sudo ./deploy/gcp-vm-bootstrap.sh
```

The bootstrap script installs baseline Debian packages, installs Node.js
24.16.0 from the official binary tarball when needed, enables `pnpm@11.5.1`
through Corepack, creates the `legal-slack-app` service user and production
directories, and prepares `/etc/legal-slack-app/bws.env` with secure ownership
and mode. It does not write real secrets. Add only the BWS bootstrap token with:

```sh
sudoedit /etc/legal-slack-app/bws.env
```

Deploy the checked-out commit from the VM:

```sh
sudo ./deploy/gcp-deploy-release.sh
```

When run from a repository checkout, the deploy script defaults `RELEASE_SHA`
to the checkout's `HEAD` commit and exports that commit directly into the
release directory. This reuses the operator's authenticated checkout without
giving the service user access to Git credentials. A completed export is reused
when rerunning that same release; incomplete exports are kept separate so they
cannot block a retry. Set `REPO_URL` and `RELEASE_SHA` explicitly when running
the script outside a checkout:

```sh
REPO_URL=<git-repository-url> \
RELEASE_SHA=<reviewed-git-sha> \
sudo ./deploy/gcp-deploy-release.sh
```

The deploy script exports or clones `/opt/legal-slack-app/releases/<git-sha>`,
runs `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm verify`, runs
`pnpm health-check` through `bws run`, promotes `/opt/legal-slack-app/current`,
installs `legal-slack-app.service`, and restarts the service. The service user
needs repository credentials only when using the explicit `REPO_URL` flow.

Install the SQLite backup timer after the service has created the production
database:

```sh
./deploy/install-sqlite-backup-timer.sh
```

The scripts do not replace the manual Slack, Asana, Google Drive, Bitwarden,
firewall, IAM, and production smoke-test approvals in this runbook.

## Required Secrets

Store these sensitive values in Bitwarden Secrets Manager and inject them with
`bws run`:

- `ASANA_ACCESS_TOKEN`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REFRESH_TOKEN`
- `OPENAI_API_KEY`
- `SLACK_APP_TOKEN`
- `SLACK_BOT_TOKEN`
- `SLACK_SIGNING_SECRET`

The production BWS bootstrap file should contain only the access-token setup
needed for BWS itself, for example:

```sh
BWS_ACCESS_TOKEN=<token from the deployment secret store>
```

Non-sensitive defaults may come from committed config or systemd environment
entries:

- `OPENAI_MODEL=gpt-6.1-sol`
- `OPENAI_REASONING_EFFORT=low`
- `ASANA_PROJECT_GID=1200000000000007`
- `ASANA_ASSIGNEE_GID=1200000000000008`
- `ASANA_COLLABORATOR_GID=1200000000000009`
- `GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS=sasha.reed@beautyco.example,taylor.brooks@beautyco.example`
- `GOOGLE_DRIVE_PARENT_FOLDER_ID=<private Legal parent folder ID>`
- `SQLITE_DB_PATH=/var/lib/legal-slack-app/legal-slack-app.sqlite`

The Asana token must be allowed to create tasks in the Legal Intake project and
upload task attachments. Scoped OAuth tokens need `attachments:write`; personal
access tokens need access to add attachments to tasks in the configured project.

## OpenAI Project Configuration

The bot uses a dedicated OpenAI project. Legal has approved OpenAI's standard
API data handling for this app: API data isn't used for training, and abuse
monitoring keeps it for up to 30 days. Configure the project as follows:

- `OPENAI_API_KEY` is a service-account key for the bot's project, restricted
  to Models: Read (for the health check) and Responses: Write/Request (for
  intake analysis). Every other permission is None.
- API call logging is Disabled for the bot's project, or the organization uses
  "Enabled for selected projects" without it. The app also sends
  `store: false` on every request.
- The project has a monthly spend limit.

If you see a `Missing scopes: model.request` error on a restricted key, set
Model capabilities to Request first, then remove the permissions the bot doesn't
need.

## Slack App Configuration

Production uses Slack Socket Mode. Confirm these app settings before launch and
after any Slack app reinstall:

- Socket Mode is enabled.
- The app-level token starts with `xapp-` and has the `connections:write`
  scope.
- The bot token starts with `xoxb-` and has `chat:write` for Slack replies and
  `im:history` for direct-message events and thread reads.
- The bot token has `files:read` so requester-uploaded Slack file metadata can
  be downloaded and copied to Asana task attachments.
- Event subscriptions include the `message.im` bot event for app DMs.
- Interactivity and slash commands are not required for the current production
  workflow.
- The app is installed only in the intended internal workspace.
- The app home and DM surfaces are the only intended employee entry points.

After changing Slack scopes or event subscriptions, reinstall the app to the
workspace, update the Slack tokens in Bitwarden Secrets Manager when Slack
rotates them, restart `legal-slack-app`, and run the health check.

## Credential Rotation

Rotate credentials by updating Bitwarden Secrets Manager first, then restarting
the service so `bws run` injects the new values:

```sh
sudo systemctl restart legal-slack-app
sudo systemctl status legal-slack-app
sudo journalctl -u legal-slack-app -n 100 --no-pager
```

Use these service-specific checks after each rotation:

- Slack: reinstall the Slack app if scopes or tokens changed, then confirm the
  health check passes `slack_auth` and Socket Mode reconnects.
- Google: update the OAuth client secret or refresh token, then confirm the
  health check can refresh Google OAuth and a controlled handoff can create a
  Drive document.
- Asana: update the personal access token, then confirm the health check passes
  `asana_auth` and a controlled handoff can create or update a task.
- OpenAI: create the replacement key in the bot's dedicated OpenAI project,
  update `OPENAI_API_KEY` in BWS, revoke the old key, then confirm the health
  check passes `openai_auth` and intake classification succeeds for a
  controlled DM.
- BWS: replace `/etc/legal-slack-app/bws.env` with only the new BWS bootstrap
  token, keep mode `640` and owner `root:legal-slack-app`, then restart and run
  the health check.

Do not copy rotated secrets into `.env`, release directories, shell history,
GitLab MR descriptions, or incident notes.

## AWS Lightsail Deployment

1. Provision an Ubuntu Lightsail instance with Node.js 24.16.0 or newer,
   Corepack, pnpm 11.5.1, Git, SQLite 3, and the Bitwarden Secrets Manager CLI.
2. Create the service user and production directories:

   ```sh
   sudo useradd --system --create-home --shell /usr/sbin/nologin legal-slack-app
   sudo mkdir -p /opt/legal-slack-app/releases /var/lib/legal-slack-app /var/log/legal-slack-app /etc/legal-slack-app /srv/legal-slack-app/backups/sqlite
   sudo chown -R legal-slack-app:legal-slack-app /opt/legal-slack-app /var/lib/legal-slack-app /var/log/legal-slack-app
   sudo chown -R legal-slack-app:legal-slack-app /srv/legal-slack-app/backups
   sudo chmod 750 /etc/legal-slack-app
   sudo chmod 750 /srv/legal-slack-app/backups /srv/legal-slack-app/backups/sqlite
   ```

3. Write `/etc/legal-slack-app/bws.env` with the BWS bootstrap token, then
   restrict it:

   ```sh
   sudo chown root:legal-slack-app /etc/legal-slack-app/bws.env
   sudo chmod 640 /etc/legal-slack-app/bws.env
   ```

4. Install and verify a release:

   ```sh
   export RELEASE_SHA=<git-sha>
   sudo -u legal-slack-app git clone git@gitlab.com:beauty-co/legal-slack-app.git /opt/legal-slack-app/releases/$RELEASE_SHA
   cd /opt/legal-slack-app/releases/$RELEASE_SHA
   sudo -u legal-slack-app corepack enable pnpm
   sudo -u legal-slack-app pnpm install --frozen-lockfile
   sudo -u legal-slack-app pnpm build
   sudo -u legal-slack-app pnpm verify
   sudo -u legal-slack-app bash -lc 'set -a; . /etc/legal-slack-app/bws.env; set +a; bws run --shell /bin/bash -- "pnpm health-check"'
   sudo ln -sfn /opt/legal-slack-app/releases/$RELEASE_SHA /opt/legal-slack-app/current
   ```

5. Install and start the systemd service:

   ```sh
   sudo cp /opt/legal-slack-app/current/deploy/legal-slack-app.service /etc/systemd/system/legal-slack-app.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now legal-slack-app
   sudo systemctl status legal-slack-app
   ```

6. Watch startup and request lifecycle logs:

   ```sh
   sudo journalctl -u legal-slack-app -f
   ```

## Release Checklist

Run this checklist for every production release:

- Confirm the release commit has passed review and is intended for production.
- Confirm the host provides Node.js 24.16.0 or newer and pnpm 11.5.1.
- Install dependencies with `pnpm install --frozen-lockfile`. The host needs
  outbound HTTPS to both the npm registry and `cdn.sheetjs.com`, which serves the
  pinned `xlsx` tarball.
- Run `pnpm build`.
- Run `pnpm verify`.
- Run `pnpm health-check` from the built release through `bws run`.
- Confirm `deploy/legal-slack-app.service` still matches the production paths
  in this runbook and keeps the systemd hardening settings:
  `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=full`,
  `ProtectHome=true`, and `ReadWritePaths=/var/lib/legal-slack-app /var/log/legal-slack-app`.
- Promote the release by repointing `/opt/legal-slack-app/current`.
- Restart the service and confirm Socket Mode connection logs.
- Keep the previous release directory until the new release has passed launch
  verification.

## Production Launch Runbook

Use this runbook for the first production launch and for any later release that
changes Slack event handling, intake classification, SQLite storage, Drive
handoff, Asana handoff, secrets, deployment, or backup behavior. Record the
release SHA, operator, launch start time, and launch end time in the internal
release notes.

### Before Launch

- Confirm the release checklist has passed on the production host.
- Confirm the current release SHA and the candidate release SHA are different
  and both release directories still exist under `/opt/legal-slack-app/releases`.
- Confirm `/etc/legal-slack-app/bws.env` contains only the BWS bootstrap token
  and is owned by `root:legal-slack-app` with mode `640`.
- Confirm production Bitwarden Secrets Manager entries exist for all required
  secrets in this runbook.
- Confirm the Slack app is installed only in the intended workspace, Socket Mode
  is enabled, and event subscriptions include direct messages.
- Confirm the Google Drive parent folder is the private Legal parent folder and
  the configured approved recipients are the intended Legal users.
- Confirm a recent SQLite backup exists and passes `PRAGMA quick_check`.
- Confirm a scratch restore has passed `pnpm health-check` against the restored
  database.
- Prepare controlled launch Slack DMs that use non-sensitive test facts and are
  clearly labeled as production smoke tests. Include one complete request with a
  small PDF attachment under 1 MB so the Slack-to-Asana attachment path can be
  validated without exposing real Legal matter content.

### Launch

1. Promote the candidate release:

   ```sh
   export RELEASE_SHA=<candidate-git-sha>
   sudo ln -sfn /opt/legal-slack-app/releases/$RELEASE_SHA /opt/legal-slack-app/current
   ```

2. Restart the service and confirm systemd sees it as active:

   ```sh
   sudo systemctl restart legal-slack-app
   sudo systemctl status legal-slack-app
   ```

3. Watch the startup logs until Socket Mode is connected:

   ```sh
   sudo journalctl -u legal-slack-app -f
   ```

4. Run the built health check through BWS from the promoted release:

   ```sh
   cd /opt/legal-slack-app/current
   sudo -u legal-slack-app bash -lc 'set -a; . /etc/legal-slack-app/bws.env; set +a; bws run --shell /bin/bash -- "pnpm health-check"'
   ```

5. Send the controlled complete-request Slack DM to the app with the prepared
   small PDF attached to the initial message or a thread reply. Wait for the
   app reply, then capture the Slack thread timestamp from logs.

6. Send a second controlled Slack DM that is intentionally missing required
   details. Confirm the app asks for follow-up instead of creating Drive or
   Asana handoff artifacts.

7. Reply in the follow-up thread with the missing details. Confirm the app
   completes exactly one handoff for that thread.

### Smoke-Test Verification

Use the logged `request_id` and Slack `thread_ts` values from the controlled
DMs. Keep the test data non-sensitive because the verification steps may be
copied into release notes or incident notes.

- Confirm service state:

  ```sh
  sudo systemctl is-active legal-slack-app
  sudo journalctl -u legal-slack-app -n 200 --no-pager
  ```

- Confirm the complete-request DM has one SQLite request row:

  ```sh
  sudo -u legal-slack-app sqlite3 /var/lib/legal-slack-app/legal-slack-app.sqlite \
    "SELECT id, slack_thread_ts, status, drive_folder_id, drive_document_id, asana_task_gid FROM legal_requests WHERE slack_thread_ts = '<thread-ts>';"
  ```

- Confirm the follow-up DM reused one Slack thread row and created handoff
  artifacts only after the missing details were supplied:

  ```sh
  sudo -u legal-slack-app sqlite3 /var/lib/legal-slack-app/legal-slack-app.sqlite \
    "SELECT id, slack_thread_ts, status, drive_type_folder_id, drive_folder_id, drive_document_id, drive_document_ready, drive_permissions_ready, asana_task_gid, asana_followers_ready FROM legal_requests WHERE slack_thread_ts = '<follow-up-thread-ts>';"
  ```

- Confirm no duplicate handoff records exist for either test thread:

  ```sh
  sudo -u legal-slack-app sqlite3 /var/lib/legal-slack-app/legal-slack-app.sqlite \
    "SELECT slack_thread_ts, COUNT(*) FROM legal_requests WHERE slack_thread_ts IN ('<thread-ts>', '<follow-up-thread-ts>') GROUP BY slack_thread_ts;"
  ```

- Confirm the small PDF has one persisted Slack attachment row and that it was
  copied to Drive and uploaded to Asana:

  ```sh
  sudo -u legal-slack-app sqlite3 /var/lib/legal-slack-app/legal-slack-app.sqlite \
    "SELECT slack_file_id, slack_file_name, slack_file_size, slack_file_mimetype, drive_status, drive_file_id, drive_failure_reason, status, asana_attachment_gid, failure_reason FROM slack_file_attachments WHERE slack_thread_ts = '<thread-ts>';"
  ```

  Expect one row for the smoke-test PDF with `drive_status='copied'`, a
  non-empty `drive_file_id`, an empty `drive_failure_reason`,
  `status='uploaded'`, a non-empty `asana_attachment_gid`, and an empty
  `failure_reason`. The `drive_*` columns track the Drive copy and `status`,
  `asana_attachment_gid`, and `failure_reason` track the Asana upload; a saved
  ID is what marks each copy done.

- Confirm recent Slack event dedupe rows exist for the test events:

  ```sh
  sudo -u legal-slack-app sqlite3 /var/lib/legal-slack-app/legal-slack-app.sqlite \
    "SELECT event_id, processed_at FROM processed_slack_events ORDER BY processed_at DESC LIMIT 10;"
  ```

- Confirm logs include request receipt, analysis, storage, Drive handoff, Asana
  handoff, Slack file attachment detection/download/upload, and final handoff
  status for each completed request.
- Confirm logs do not include unnecessary Legal request body details beyond the
  identifiers and operational metadata needed to troubleshoot the smoke test.
- Confirm each Drive request folder is under the configured Legal parent folder,
  contains exactly one generated request document, and is shared only with the
  configured approved recipients plus inherited parent-folder principals.
- Confirm each Asana task is in the configured project, assigned to Sasha, has
  Taylor as a follower, includes the Slack and Drive links in the notes, and has
  the expected rubric-based due date.
- Confirm the complete-request Asana task has exactly one copied PDF attachment
  from the Slack smoke test.
- Confirm a post-launch SQLite backup can be created and passes
  `PRAGMA quick_check`.

### Restart, Replay, And Attachment Retry Check

After the first successful controlled handoff, restart the worker to confirm the
production process can reconnect without local developer state:

```sh
sudo systemctl restart legal-slack-app
sudo systemctl status legal-slack-app
sudo journalctl -u legal-slack-app -n 100 --no-pager
```

Confirm Socket Mode reconnects and no new Drive folders, Drive documents, or
Asana tasks are created for the completed smoke-test Slack threads. Confirm the
Asana task still has exactly one copied PDF attachment after restart. If Slack
replays a recent event after the restart, logs should show it was skipped as a
duplicate before intake analysis or handoff.

To verify attachment retry idempotency without editing production data, reply in
the completed smoke-test Slack thread with a non-sensitive note such as
`production smoke retry check`. The app should reuse the existing Asana task and
skip the already-copied file because the `slack_file_attachments` row already
has a `drive_file_id` and an `asana_attachment_gid`.

Use these checks after the retry reply:

```sh
sudo -u legal-slack-app sqlite3 /var/lib/legal-slack-app/legal-slack-app.sqlite \
  "SELECT drive_status, drive_file_id, status, asana_attachment_gid, COUNT(*) FROM slack_file_attachments WHERE slack_thread_ts = '<thread-ts>' GROUP BY drive_status, drive_file_id, status, asana_attachment_gid;"
```

The query should still report one attachment row for the PDF, copied to Drive
and uploaded to Asana. The
Asana task should still show exactly one copied PDF attachment, not a duplicate.
Logs should include `slack_file_attachment_skipped` with the saved
`asana_attachment_gid`.

### Go Or No-Go

The launch can continue when all of these are true:

- `pnpm verify` and `pnpm health-check` pass for the promoted release.
- The service is active under systemd and connected in Socket Mode.
- Controlled complete and follow-up DMs produce exactly one durable SQLite row
  per Slack thread.
- Completed smoke-test requests create exactly one Drive request folder, one
  generated Drive document, and one Asana task per Slack thread.
- Completed small-PDF smoke tests create exactly one uploaded
  `slack_file_attachments` row and exactly one copied Asana attachment.
- Restarting or retrying the service does not duplicate completed handoff
  artifacts or Asana attachments.
- Logs show enough request lifecycle metadata to trace each smoke-test request
  without exposing unnecessary Legal matter details.
- A post-launch SQLite backup passes validation.

Roll back when any launch gate fails and the issue cannot be corrected quickly
without changing the release. Keep the failed release directory and logs for
investigation.

Rollback does not move or restore the SQLite database. To roll back code only:

```sh
export PREVIOUS_SHA=<previous-good-git-sha>
sudo ln -sfn /opt/legal-slack-app/releases/$PREVIOUS_SHA /opt/legal-slack-app/current
sudo systemctl restart legal-slack-app
sudo systemctl status legal-slack-app
sudo journalctl -u legal-slack-app -n 100 --no-pager
```

## Health Check

Run the health check from a built release before symlink promotion and any time
operators need to confirm production readiness without sending Slack messages:

```sh
cd /opt/legal-slack-app/current
set -a; . /etc/legal-slack-app/bws.env; set +a
bws run --shell /bin/bash -- "pnpm health-check"
```

The command validates runtime configuration, opens the configured SQLite
database for a read probe, and performs no-write auth checks against Slack
`auth.test`, Asana `users/me`, Google OAuth token refresh, and OpenAI model
listing (`GET /v1/models`). Slack answers `auth.test` with HTTP 200 even for a bad token. The
Slack check passes only when the response is successful and its body is JSON
with `"ok": true`. Any other body fails the check, including one that is not
JSON. When Slack reports an error code, such as `invalid_auth`, the check's
detail includes it. The command prints a JSON report and exits non-zero when
any check fails.

Example successful checks:

```json
{
  "ok": true,
  "checks": [
    {
      "check": "config",
      "ok": true,
      "detail": "Runtime configuration is valid"
    },
    { "check": "sqlite", "ok": true, "detail": "SQLite database is readable" },
    {
      "check": "slack_auth",
      "ok": true,
      "detail": "Outbound auth probe succeeded"
    }
  ]
}
```

Failures name the failing dependency in `check` and include the upstream status
or local error in `detail`. For `openai_auth`, `detail` holds only the HTTP
status and OpenAI's `error.type` and `error.code`, never the response body,
which can echo part of the key. Health output also redacts any `sk-...` value.

## SQLite Backup

Use SQLite's online backup command so a running service can keep processing
requests while the backup is created:

```sh
sudo -u legal-slack-app bash -lc '
set -euo pipefail
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
database=/var/lib/legal-slack-app/legal-slack-app.sqlite
backup_dir=/srv/legal-slack-app/backups/sqlite
backup_path="$backup_dir/legal-slack-app-$timestamp.sqlite"
sqlite3 "$database" ".backup '\''$backup_path'\''"
sqlite3 "$backup_path" "PRAGMA quick_check;"
chmod 640 "$backup_path"
'
```

Backups should be readable only by production operators and the service user.
Retain at least 30 daily backups unless Legal or Security sets a stricter
retention policy. If backups are copied off-host, use encrypted storage with
access limited to production operators.

The canonical systemd backup units are checked in at
`deploy/legal-slack-app-backup.service` and
`deploy/legal-slack-app-backup.timer`. Install and inspect them with:

```sh
./deploy/install-sqlite-backup-timer.sh
```

## Restore Procedure

Practice restores into a scratch path before production launch and after any
schema-changing release. Do not overwrite the production database until the
backup has passed validation.

1. Pick a backup and validate it:

   ```sh
   export BACKUP_PATH=/srv/legal-slack-app/backups/sqlite/legal-slack-app-<timestamp>.sqlite
   sudo -u legal-slack-app sqlite3 "$BACKUP_PATH" "PRAGMA quick_check;"
   sudo -u legal-slack-app sqlite3 "$BACKUP_PATH" "SELECT COUNT(*) FROM legal_requests;"
   ```

2. Restore into a scratch path and run the application health check against it:

   ```sh
   sudo -u legal-slack-app install -m 640 "$BACKUP_PATH" /var/lib/legal-slack-app/restore-test.sqlite
   cd /opt/legal-slack-app/current
   sudo -u legal-slack-app bash -lc 'set -a; . /etc/legal-slack-app/bws.env; set +a; SQLITE_DB_PATH=/var/lib/legal-slack-app/restore-test.sqlite bws run --shell /bin/bash -- "pnpm health-check"'
   ```

3. Inspect request continuity in the scratch database:

   ```sh
   sudo -u legal-slack-app sqlite3 /var/lib/legal-slack-app/restore-test.sqlite \
     "SELECT id, slack_thread_ts, drive_folder_id, drive_document_id, asana_task_gid FROM legal_requests ORDER BY id DESC LIMIT 10;"
   ```

4. For a production restore, stop the service, preserve the failed database, and
   install the validated backup:

   ```sh
   sudo systemctl stop legal-slack-app
   sudo install -o legal-slack-app -g legal-slack-app -m 640 \
     /var/lib/legal-slack-app/legal-slack-app.sqlite \
     /var/lib/legal-slack-app/legal-slack-app.sqlite.failed.$(date -u +%Y%m%dT%H%M%SZ)
   sudo install -o legal-slack-app -g legal-slack-app -m 640 \
     "$BACKUP_PATH" /var/lib/legal-slack-app/legal-slack-app.sqlite
   sudo systemctl start legal-slack-app
   sudo systemctl status legal-slack-app
   ```

5. Confirm logs show Socket Mode reconnection and that new controlled intake
   uses the restored request sequence without duplicating Drive or Asana
   handoff records.

## Log Patterns

Startup is healthy when logs show:

- `Legal Slack intake app startup started` with `node_env=production` and the
  configured `sqlite_db_path`.
- `Legal Slack intake app is connected in Socket Mode`.

Normal request processing includes:

- `Received direct message for legal intake` with Slack `event_id`,
  `thread_ts`, message `ts`, channel, and user.
- `Analyzed legal intake thread` with classification and status.
- `Stored legal intake request` with `request_id`, status, and `thread_ts`.
- `Legal intake request is ready for handoff` with
  `handoff_stage=handoff_started`.
- Drive and Asana logs with `request_id`, `thread_ts`, external IDs, and
  `handoff_stage` values such as `drive_permissions_ready`,
  `asana_task_ready`, and `asana_followers_ready`.
- Slack file attachment logs with `request_id`, `thread_ts`, `slack_file_id`,
  `file_name`, and `handoff_stage` values such as
  `slack_file_attachments_detected`, `slack_file_attachment_downloaded`,
  `slack_file_attachment_uploaded`, and `slack_file_attachment_skipped`.
- `Loaded Slack file from cache for intake analysis` with `file_name`,
  `slack_file_id`, and `thread_ts` when a Word, Excel, CSV, text, or RTF file
  is reused from the extraction cache instead of downloaded again.
- `Cleaned up expired Slack file analysis cache records` with
  `deleted_entries` and `retention_cutoff`.
- `Legal intake handoff finished` with `drive_ready`, `asana_ready`, and
  `handoff_stage=handoff_finished`.

Expected retry and failure signals include:

- `Skipped duplicate direct message event for legal intake` for replayed Slack
  events.
- `Coalesced direct message event into pending legal intake pass` with
  `event_id` and `thread_ts` when a requester sends another message while the
  app is still processing the same thread. The app handles one pass per thread
  at a time, then runs one more pass that rereads the whole thread, so a burst
  of messages gets a single reply.
- `Failed to process direct message for legal intake` with `event_id` and
  `thread_ts` when a pass throws unexpectedly. The thread is released, and a
  pending follow-up pass still runs.
- `Slack thread exceeded the intake history limit` with `thread_ts` and
  `page_count` when a thread is longer than the app reads: 10 pages of 200,
  or about 2,000 messages. The app analyzes the oldest messages up to that
  limit, so the newest messages in that thread are not seen; ask the requester
  to start a new DM thread.
- `Failed to load Slack thread for legal intake` when Slack replies cannot be
  read; the app falls back to the current message text.
- `Failed to read Slack file analysis cache`,
  `Failed to write Slack file analysis cache`, or
  `Failed to clean up Slack file analysis cache` with file or event metadata
  only. Intake continues: the app downloads and converts the file as if it were
  not cached.
- `Failed to ensure Drive workspace for legal intake request` with
  `handoff_stage=drive_workspace_ready`.
- `Failed to ensure Asana task for legal intake request` or
  `Failed to update Asana task notes for legal intake request` with
  `handoff_stage=asana_task_ready`.
- `Failed to upload Slack file to Asana task for legal intake request` with
  `handoff_stage=slack_file_attachment_failed`; the employee-facing Slack reply
  should ask the requester to reply in the thread so the handoff can be retried.
- `Skipped Slack file attachment for legal intake request` with
  `handoff_stage=slack_file_attachment_skipped` when the file was already
  uploaded, is unsupported, is external to Slack, or is larger than Asana's
  100 MB attachment limit.
- `Failed to post legal intake holding reply` or
  `Failed to update legal intake holding reply` with `event_id` and
  `thread_ts`. The pass continues, and the final reply is posted as a new
  thread message.
- `Failed to send legal intake fallback reply` with `event_id` and `thread_ts`
  when a pass failed and the app also couldn't replace its holding message with
  the generic follow-up reply. The thread may still show
  "Thanks, I'm reviewing this now."; ask the requester to reply in the thread.
- Errors such as `Google Drive request timed out`, `Asana request timed out`,
  or `Slack file download request timed out` inside the failure logs above,
  when an outside service doesn't answer within its time limit (see the
  README). The requester gets the usual retry-later reply.

Shutdown is graceful when systemd sends `SIGTERM` and logs show
`Legal Slack intake app shutdown started` followed by
`Legal Slack intake app shutdown finished`. During shutdown the app stops the
Slack Socket Mode client and closes both SQLite stores.

## Launch Verification

- `pnpm verify` passes for the release commit before deployment.
- `pnpm health-check` passes from the built release under `bws run`.
- The SQLite backup command has produced a backup that passes
  `PRAGMA quick_check`.
- A scratch restore has confirmed request IDs, Slack thread mappings, Drive
  IDs, and Asana task IDs are readable.
- `systemctl status legal-slack-app` reports the service as active.
- Logs include `Legal Slack intake app is connected in Socket Mode`.
- A controlled Slack DM creates one `LEGAL-000001` style request in SQLite.
- Completion logs include request storage, handoff readiness, Drive workspace
  creation or skip, Asana task creation or update, Slack file attachment copy,
  and final handoff status.
- The Asana task is assigned to Sasha, Taylor is added as a follower, and notes
  include Slack and Drive links.
- The small-PDF smoke test has one `slack_file_attachments` row with
  `drive_status='copied'`, a saved `drive_file_id`, `status='uploaded'`, and a
  saved `asana_attachment_gid`.
- Retrying the smoke-test Slack thread does not add a duplicate copied
  attachment to the Asana task.
- The Google Drive request folder is under the private Legal parent folder and
  shared only with Sasha and Taylor by default.
- The production launch runbook has been completed with release notes covering
  the release SHA, smoke-test Slack thread timestamps, database request IDs,
  Drive folder links, Asana task links, backup path, and any rollback decision.
