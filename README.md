# Legal Slack App

Internal Slack app for Legal request intake.

The first planned version lets employees message the Legal Slack app directly. The app keeps each request in a Slack thread, asks follow-up questions when required, and creates the supporting Legal workflow records once the intake is complete.

## Current Status

This repository contains the controlled-launch version of the Legal Slack
intake bot: threaded Slack DM intake, OpenAI-powered classification, SQLite
request IDs, Asana handoff, Google Drive workspace creation, lifecycle logging,
and deployment guidance. The implementation plan is in:

- [docs/plans/legal-slack-intake-bot-plan.md](docs/plans/legal-slack-intake-bot-plan.md)

Operational deployment guidance is in:

- [docs/operations.md](docs/operations.md)

## Planned Workflow

1. Employee sends a direct message to the Legal Slack app.
2. The app replies in a thread attached to that message.
3. The app asks follow-up questions until the request is complete.
4. If supporting materials are needed, the app asks for a Slack attachment or Google Drive link.
5. If a Drive link is provided, the app reminds the employee to grant Legal access.
6. Once complete, the app creates Legal handoff records in Asana and Google Drive.
7. The app confirms in Slack that the request has been received and assigned.

## Foundation Expectations

- Node.js 24
- TypeScript ESM
- Slack Bolt in Socket Mode
- `pnpm` only
- Pinned dependencies. `xlsx` (SheetJS) is pinned to a tarball URL on
  `cdn.sheetjs.com`, because SheetJS no longer publishes to npm. `pnpm outdated`
  doesn't report new SheetJS releases and `pnpm audit` doesn't check it, so
  check https://cdn.sheetjs.com/ and the SheetJS advisories by hand when
  updating dependencies.
- Strict TypeScript configuration
- Zod-based environment validation
- OpenAI-powered intake classification and follow-up questions (GPT-6.1 Sol
  through the Responses API)
- SQLite request tracking with stable `LEGAL-000001` request IDs
- Husky checks on commit and push
- Sensitive secrets stored in Bitwarden Secrets Manager
- Non-sensitive committed defaults live in `.env.example`
- Non-sensitive local overrides may use uncommitted local env files such as `.env.local`

## Local Setup

Install dependencies with `pnpm` only:

```sh
corepack enable pnpm
pnpm install --frozen-lockfile
```

Copy `.env.example` to `.env.local` only if you need non-sensitive local
overrides. Do not put real Slack tokens or signing secrets in local files that
could be committed.

Required sensitive values are injected from Bitwarden Secrets Manager:

- `ASANA_ACCESS_TOKEN`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REFRESH_TOKEN`
- `OPENAI_API_KEY`
- `SLACK_APP_TOKEN`
- `SLACK_BOT_TOKEN`
- `SLACK_SIGNING_SECRET`

The Google Cloud project behind the OAuth credentials must have both the Google
Drive API and Google Docs API enabled.

Non-sensitive OpenAI intake, Asana, and Google Drive defaults are committed in
`.env.example`:

- `OPENAI_MODEL=gpt-6.1-sol`
- `OPENAI_REASONING_EFFORT=low`
- `ASANA_PROJECT_GID=1200000000000007`
- `ASANA_ASSIGNEE_GID=1200000000000008`
- `ASANA_COLLABORATOR_GID=1200000000000009`
- `GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS=sasha.reed@beautyco.example,taylor.brooks@beautyco.example`
- `GOOGLE_DRIVE_PARENT_FOLDER_ID=example-legal-parent-folder-id`

The local SQLite request database defaults to:

- `SQLITE_DB_PATH=./data/legal-slack-app.sqlite`

In a new shell that calls `bws` directly, load the BWS access token first:

```sh
set -a
. ~/.config/bws/project.env
set +a
```

Run the app locally with BWS-injected Slack secrets:

```sh
bws run --shell /bin/bash -- 'pnpm dev'
```

When the machine `project-devctl` command group is available for this project,
prefer:

```sh
project-devctl legal-slack-app dev
```

The app connects to Slack Socket Mode, keeps Legal intake in direct-message
threads, fetches thread context, and uses OpenAI to classify requests, ask
follow-up questions, stores each Slack thread as one durable Legal request,
creates an Asana task when intake is complete, and saves the Asana task ID.
The Slack bot token must include `files:read` so the app can identify
requester-uploaded Slack file metadata and download supported Slack-hosted files
for intake analysis and later attachment copying; reinstall the Slack app after
adding this scope and update the BWS-backed `SLACK_BOT_TOKEN` if Slack rotates
it.
The configured Asana token must be able to create tasks in the Legal Intake
project and upload task attachments. Scoped OAuth tokens need
`attachments:write`; personal access tokens need permission to add attachments
to tasks in the configured project.
During intake, the model can use Slack-hosted PDFs, DOCX files, Excel spreadsheets,
CSV/text/RTF files, and PNG/JPEG images as analysis context. Text files can be
UTF-8, or UTF-16 little-endian with a byte-order mark. From RTF files, including
ones saved by macOS TextEdit, the model receives the document text with formatting,
font and color tables, and embedded pictures removed. Smart quotes and dashes
can come through garbled, and characters RTF stores as Unicode escapes, such as
non-Latin text, are dropped. Legacy `.doc` files are copied to the Drive case
folder and Asana when intake is complete but are not analyzed directly without
a document-conversion service.
Intake analysis sends PDFs and images to OpenAI as inline data. Word, Excel,
CSV, text, and RTF files are converted to text locally first. The model sees up
to 120,000 characters of each converted file. For spreadsheets, it sees the
first 8 sheets, up to 5,000 rows and 25,000 characters per sheet. Text cut at
the character or row limits ends with a note saying it was truncated; sheets
after the eighth are left out without a note. Every request sets
`store: false`, so OpenAI doesn't keep the response as stored application state.
Each analyzed file can be up to 32 MB. All files in one request together can be
up to 45 MB after base64 encoding, and every turn re-sends all files in the
thread. Files over either limit are skipped and logged. Word, Excel, CSV, text,
and RTF files are downloaded and converted once: the converted text, or the
fact that a file had no usable text, is cached in SQLite by Slack file ID and
reused on later turns. Each direct message removes cache entries older than 7
days. PDFs and images are downloaded again on every
turn, and Drive and Asana always receive the original file. When the model returns
no usable result, the app posts a generic follow-up reply instead, for example
when the response is incomplete, refused, or unparsed. Logs record the OpenAI
response ID, latency, and token usage, but never prompt or attachment content.
On every pass the app posts "Thanks, I'm reviewing this now." in the thread
while it starts work, then edits that message into its real reply, so Slack
shows the reply as edited. If the edit fails, the reply is posted as a new
message. If the pass fails unexpectedly, the holding message is edited into the
generic follow-up reply instead. Holding messages are never shown to the model. Each call to
an outside service has a time limit:

- OpenAI: 30 seconds, retried once.
- Slack Web API: 30 seconds, with up to 5 retries over 5 minutes.
- Google Drive, Google Docs, and Asana API calls: 30 seconds.
- Slack file downloads and Drive or Asana file uploads: 120 seconds.

A call that times out fails like any other error from that service.
At launch, the app copies Slack-hosted files into the request's Google Drive
case folder. It also copies PDFs, Word documents, Excel spreadsheets,
CSV/text/RTF files, and PNG/JPEG images to Asana when each file is 100 MB or
smaller. External Slack file links are skipped because Slack does not provide
downloadable app-hosted content for them. Files that cannot be copied to Asana
are skipped there with a Slack reply asking the employee to provide a Google
Drive link if Legal needs that material.
Asana tasks receive due dates based on Legal's rubric: contract reviews are due
in 7 business days, other requests are due in 5 business days, and urgent
requests are due the same day. It also creates a private Google Drive workspace
for each completed request, organized under the configured Legal parent folder
by request type and request ID, creates a Legal intake document, shares the
request folder with the approved Legal recipients, and saves the Drive folder
and document IDs.

Production deployment uses the `deploy/legal-slack-app.service` systemd
template. Google Cloud Debian VM helper scripts live in `deploy/` for
workstation checks, VM bootstrap, release deployment, and SQLite backup timer
installation from a repository checkout. The expected production SQLite path is
`/var/lib/legal-slack-app/legal-slack-app.sqlite`; release, log, and BWS setup
paths are documented in the operations runbook.

Before enabling Slack file attachment copying in a controlled launch, run the
operations smoke test for a complete Slack DM with one small PDF attachment.
Confirm the generated Drive case folder and Asana task each have exactly one
copied attachment, the `slack_file_attachments` SQLite row has `drive_status`
`copied` with a `drive_file_id` and `status` `uploaded` with an
`asana_attachment_gid`, and a replay or retry does not add a duplicate Drive
file or Asana attachment. Drive and Asana copies are tracked separately, so a
file Asana cannot accept (over 100 MB or an unsupported type) is still retried
for Drive.

## Development Commands

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm verify
```

Husky runs format, lint, typecheck, and tests on commit. It runs typecheck and
tests on push. The project also guards against unsupported package manager
lockfiles: `package-lock.json`, `npm-shrinkwrap.json`, and `yarn.lock`.

## Intake Model Evaluation

`eval/` holds a synthetic evaluation set for the intake model: fictional Slack
threads with generated PDF, PNG, JPEG, and Word attachments. Every generated
file is marked "SYNTHETIC TEST DOCUMENT - NOT FOR PRODUCTION USE". Several
scenarios put a required field or key fact only inside the attachment, which
checks that the model reads the file. `.gitattributes` keeps `eval/` out of
`git archive` releases, so production servers don't receive these files.

```sh
pnpm eval:generate                       # regenerate fixtures (deterministic)
pnpm eval:intake --dry-run               # build every request offline, no API key
pnpm eval:intake --scenario contract-docx
pnpm eval:intake --repeat 3              # live run, needs OPENAI_API_KEY
```

Live runs go through the production attachment loading and analyzer code with
`store: false`. Each run prints a table and writes a JSON report to the
gitignored `eval/results/` directory. The run passes when classification and
status are both correct for at least 90% of scenarios and every urgent scenario
is flagged; otherwise it exits non-zero. A full 18-scenario run costs about
$0.07. Run it with BWS-injected secrets, the same way as the app.

## Merge Requests

Work should be split into multiple GitLab merge requests. Use the `gitlab-mr` CLI tool, normally through:

```sh
project-devctl gitlab-mr ...
```

See the plan document for the proposed MR breakdown.
