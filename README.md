# Legal Slack App

## What it is

A Slack bot that takes in requests for the Beauty Co. Legal team. Employees send it a direct message, and it gathers what Legal needs before handing the request over.

## Why it exists

Legal requests used to arrive in many ways, often missing key details. Legal then had to chase people for basics like the deadline or the contract file.

This app collects those details up front. Every request reaches Legal complete, in the same format, with its files attached and a due date set.

## Who uses it and what it produces

- **Employees** message the bot in Slack to ask Legal for help.
- **The Legal team** receives, for each finished request:
  - a task in Asana (the team's task tracker), with a due date and the files attached;
  - a private Google Drive folder with an intake document and copies of the files;
  - a request number such as `LEGAL-000001`.

## How it works

1. An employee sends the bot a direct message describing what they need.
2. The bot replies in a thread under that message. Each thread is one request.
3. An AI model reads the message and any attached files. It sorts the request into a category and works out what is still missing.
4. The bot asks follow-up questions until the request is complete. If it needs supporting files, it asks for a Slack attachment or a Google Drive link. For Drive links, it reminds the employee to give Legal access.
5. When the request is complete, the bot creates the Asana task and the Drive folder, and copies the files into both.
6. The bot confirms in Slack that Legal has received the request.

### Request categories

Privacy & Data, Compliance, Marketing & Ad Review, Contract Review, Litigation & Pre-Litigation, Intellectual Property, Product Reviews, HR, and Catch All - General Legal.

### Due dates

- Contract reviews: 7 business days.
- Everything else: 5 business days.
- Urgent requests: same day. A request counts as urgent if it uses words like "urgent", "ASAP", "immediately", or "right now".

### Files the bot can read

PDFs, Word documents (`.docx`), Excel spreadsheets, CSV, plain text, and RTF files, plus PNG and JPEG images. Older Word files (`.doc`) are copied to Drive and Asana, but the bot cannot read them.

### Privacy

- The bot logs timings and usage counts, never the content of messages or files.
- The AI provider (OpenAI) is told not to store responses.
- Text pulled from files is cached for up to 7 days, then deleted.

---

## For developers

### Status

This is the controlled-launch version. It includes threaded Slack DM intake, AI classification, request IDs stored in SQLite, the Asana handoff, Google Drive workspace creation, lifecycle logging, and deployment scripts.

- Implementation plan: [docs/plans/legal-slack-intake-bot-plan.md](docs/plans/legal-slack-intake-bot-plan.md)
- Operations runbook (deploy, paths, backups, smoke tests): [docs/operations.md](docs/operations.md)

### Stack

- Node.js 24, TypeScript (ESM, strict).
- Slack Bolt in Socket Mode. The app opens an outbound connection to Slack, so it needs no public web address.
- OpenAI Responses API for classification and follow-up questions.
- SQLite for requests, request IDs, attachment copy state, and the file-text cache.
- Zod for environment validation.
- `pnpm` only, with pinned dependencies. Husky runs checks on commit and push.

`xlsx` (SheetJS) is pinned to a tarball on `cdn.sheetjs.com`, because SheetJS no longer publishes to npm. `pnpm outdated` and `pnpm audit` do not cover it. Check https://cdn.sheetjs.com/ and the SheetJS advisories by hand when updating dependencies.

### Local setup

```sh
corepack enable pnpm
pnpm install --frozen-lockfile
```

Secrets come from Bitwarden Secrets Manager (`bws`). Load your BWS access token into the shell, then run:

```sh
bws run --shell /bin/bash -- 'pnpm dev'
```

Copy `.env.example` to `.env.local` only for non-sensitive overrides. Never put real tokens in local files that could be committed.

### Environment variables

Sensitive, injected from Bitwarden:

- `OPENAI_API_KEY`
- `ASANA_ACCESS_TOKEN`
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`
- `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`

Non-sensitive defaults, committed in `.env.example`:

- `OPENAI_MODEL`, `OPENAI_REASONING_EFFORT`
- `ASANA_PROJECT_GID`, `ASANA_ASSIGNEE_GID`, `ASANA_COLLABORATOR_GID`
- `GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS` (comma-separated; these people get access to each request folder)
- `GOOGLE_DRIVE_PARENT_FOLDER_ID`
- `SQLITE_DB_PATH` (default `./data/legal-slack-app.sqlite`; production uses `/var/lib/legal-slack-app/legal-slack-app.sqlite`)
- `NODE_ENV`, `LOG_LEVEL`

### Required permissions

- **Slack:** the bot token needs `files:read` to read and download files employees upload. After adding a scope, reinstall the app and update `SLACK_BOT_TOKEN` in Bitwarden if Slack rotates it.
- **Asana:** the token must create tasks and upload attachments in the Legal Intake project. Scoped OAuth tokens need `attachments:write`.
- **Google:** the Cloud project behind the OAuth credentials must enable the Google Drive API and the Google Docs API.

### How files are handled

Analysis (sent to the model):

- PDFs and images go to OpenAI as inline data. They are downloaded again on every turn.
- Word, Excel, CSV, text, and RTF files are converted to text locally, once. The text, or the fact that a file had none, is cached in SQLite by Slack file ID. Each DM deletes cache rows older than 7 days.
- Limits: 120,000 characters per file. For spreadsheets, the first 8 sheets, up to 5,000 rows and 25,000 characters per sheet. Truncated text ends with a note; sheets after the eighth are dropped without one.
- Size limits: 32 MB per file, 45 MB per request after base64 encoding. Every turn re-sends all files in the thread. Files over a limit are skipped and logged.
- Text files may be UTF-8, or UTF-16 little-endian with a byte-order mark. RTF loses formatting, font and color tables, and embedded pictures. Smart quotes and dashes may garble, and Unicode-escaped characters (such as non-Latin text) are dropped.
- Every request sets `store: false`. Logs record the OpenAI response ID, latency, and token usage only.

Copying (when intake is complete):

- All Slack-hosted files go to the request's Drive folder.
- PDFs, Word, Excel, CSV, text, RTF, PNG, and JPEG files of 100 MB or less also go to Asana. Other files are skipped there, and the bot asks the employee for a Drive link instead.
- External Slack file links are skipped, because Slack gives apps no downloadable content for them.
- Drive and Asana copies are tracked separately, so a file Asana rejects is still retried for Drive. Retries do not create duplicates.

### Reply behavior and timeouts

On each pass the bot posts "Thanks, I'm reviewing this now." and then edits it into the real reply, so Slack marks it as edited. If the edit fails, the reply is posted as a new message. If the model returns nothing usable (incomplete, refused, or unparsable), or the pass fails, the bot posts a generic follow-up reply. Holding messages are never sent to the model.

Time limits per outside call:

- OpenAI: 30 seconds, retried once.
- Slack Web API: 30 seconds, up to 5 retries over 5 minutes.
- Google Drive, Google Docs, and Asana API calls: 30 seconds.
- Slack file downloads and Drive or Asana uploads: 120 seconds.

A timeout fails like any other error from that service.

### Commands

```sh
pnpm dev            # run locally with file watching
pnpm build          # compile to dist/
pnpm start          # run the compiled app
pnpm health-check   # run the health check against the compiled app
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm verify         # lockfile guard + all of the above checks
```

Husky runs format, lint, typecheck, and tests on commit, and typecheck and tests on push. A guard rejects `package-lock.json`, `npm-shrinkwrap.json`, and `yarn.lock`.

### Deployment

Production runs on a Google Cloud Debian VM as a systemd service (`deploy/legal-slack-app.service`). The `deploy/` folder has scripts for workstation checks, VM bootstrap, release deployment, and a SQLite backup timer. See [docs/operations.md](docs/operations.md) for paths, logs, and Bitwarden setup.

Before turning on attachment copying, run the operations smoke test: send a complete Slack DM with one small PDF. Then confirm:

- the Drive folder and the Asana task each have exactly one copy of the file;
- the `slack_file_attachments` row has `drive_status` `copied` with a `drive_file_id`, and `status` `uploaded` with an `asana_attachment_gid`;
- a replay or retry adds no duplicate.

### Intake model evaluation

The `eval/` folder holds a synthetic test set for the intake model: fictional Slack threads with generated PDF, PNG, JPEG, and Word files. Every file is marked "SYNTHETIC TEST DOCUMENT - NOT FOR PRODUCTION USE". Some scenarios hide a required fact inside the attachment, to check that the model reads files. `.gitattributes` keeps `eval/` out of `git archive` releases, so it may be missing from archived copies.

```sh
pnpm eval:generate                         # regenerate fixtures (deterministic)
pnpm eval:intake --dry-run                 # build every request offline, no API key
pnpm eval:intake --scenario contract-docx
pnpm eval:intake --repeat 3                # live run, needs OPENAI_API_KEY
```

Live runs use the production attachment and analyzer code with `store: false`. Each run prints a table and writes a JSON report to the gitignored `eval/results/` folder. A run passes when at least 90% of scenarios get both category and status right and every urgent scenario is flagged. A full 18-scenario run costs about $0.07. Run it with Bitwarden-injected secrets, like the app.
