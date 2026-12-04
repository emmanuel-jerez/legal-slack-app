# Legal Slack Intake Bot Plan

## Purpose

Build an internal Slack app that helps employees submit legal requests through direct messages. The app should collect enough information for Legal to act, then create the supporting Asana and Google Drive records for the Legal team.

This plan is intentionally high level. The next Codex agent should turn each merge request into implementation-level tasks, technical design, tests, and acceptance criteria.

## User Experience

Employees message the Legal Slack app directly. The app starts a Slack thread from the employee's request message and keeps all follow-up questions and confirmations in that thread.

The employee flow is:

1. Employee sends a direct message to the Legal app.
2. The app replies in a thread attached to that message.
3. If more information is needed, the app asks follow-up questions in the thread.
4. If supporting materials are needed, the app asks the employee to attach the file in Slack or provide a Google Drive link.
5. If the employee provides a Drive link, the app reminds them to grant access to Legal, including Sasha and Taylor.
6. The employee answers in the same thread.
7. Once the request is complete, the app confirms the request has been received and assigned to Legal.

There is no `@Legal` mention workflow in the first version.

## Legal Team Workflow

Once the app has enough information, it should:

1. Classify the request type.
2. Create a unique legal request ID.
3. Create an Asana task for the Legal team.
4. Create a private Google Drive folder for the request.
5. Create a Legal intake or review document in that folder.
6. Share Drive outputs only with Sasha and Taylor by default.
7. Add the Slack thread, Drive links, and short summary to the Asana task.

Expected request types for v1:

- Privacy & Data
- Compliance
- Marketing & Ad Review
- Contract Review
- Litigation & Pre-Litigation
- Intellectual Property
- Product Reviews
- HR
- Catch All - General Legal

## Merge Request Breakdown

Merge requests should be created and updated with the `gitlab-mr` CLI tool.

### MR 1: Project Foundation - Complete

Status: complete in the codebase. Live Slack/BWS smoke testing can still be
performed when real workspace secrets are available.

Implemented:

- Node.js 24 TypeScript ESM project using `ES2024`, `NodeNext`, and strict TypeScript settings.
- `pnpm`-only workflow with exact dependency pins, package-manager metadata, lockfile guardrails, and an install-time npm/yarn blocker.
- Slack Bolt Socket Mode app that validates Slack runtime configuration and logs incoming direct user messages.
- Zod validation for `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `NODE_ENV`, and `LOG_LEVEL`.
- Vitest, ESLint, Prettier, and TypeScript verification scripts.
- Husky pre-commit hook runs lock guard, format check, lint, typecheck, and tests.
- Husky pre-push hook runs typecheck and tests.
- `.env.example`, `.gitignore`, README setup guidance, and `AGENTS.md` project rules for future Codex agents.

Current verification:

- `pnpm verify` passes.
- No `package-lock.json`, `npm-shrinkwrap.json`, or `yarn.lock` is present.

Current local run path:

- Use `pnpm` for all package scripts and dependency work.
- Inject sensitive Slack values from Bitwarden Secrets Manager.
- Direct fallback command:

```sh
set -a
. ~/.config/bws/project.env
set +a
bws run --shell /bin/bash -- 'pnpm dev'
```

Notes for later agents:

- `project-devctl gitlab-mr ...` remains the preferred GitLab MR path.
- A repo-specific `project-devctl legal-slack-app dev` command group is not currently implemented; use the direct `bws run` command unless that machine-level helper is added later.
- Later MRs will introduce additional secrets and config for the intake model, Asana, Google Drive, and SQLite.

### MR 2: Slack DM Thread Intake

Implement the employee-facing Slack intake flow.

High-level scope:

- Listen to direct messages only
- Start a thread from each new employee message
- Continue intake in the existing thread
- Ignore bot messages and unsupported Slack events
- Prevent duplicate handling of the same Slack event

Expected result:

An employee can message the app, and the app reliably keeps the request conversation inside one Slack thread.

### MR 3: AI-Powered Intake Logic - Complete

Status: complete in the codebase and smoke-tested in Slack.

Implemented:

- Slack direct-message intake fetches thread context before each intake analysis.
- Model SDK integration with validated structured output.
- Committed non-sensitive model defaults (now `OPENAI_MODEL` and `OPENAI_REASONING_EFFORT`; see MR 9).
- Sensitive API key validation for BWS-injected runtime configuration.
- Request type classification across the v1 Legal categories.
- Known detail extraction for Requesting Party, Department, Deadline, summary, supporting materials, and Drive links.
- Concise follow-up rendering when required information is missing.
- Supporting material prompts for Slack attachments or Google Drive links when needed.
- Drive access reminder that Legal, including Sasha and Taylor, must have access.
- Completion detection only after Requesting Party, Department, and Deadline are present.
- Focused Vitest coverage for structured intake analysis, reply rendering, Slack thread context handling, and config validation.

Current verification:

- `pnpm verify` passes.
- Pre-commit hook passed for the MR 3 commits.
- Pre-push hook passed when pushing the MR 3 branch.
- Live Slack smoke test passed: a top-level employee DM receives model-generated follow-up questions, and a request with Requesting Party, Department, Deadline, and contract-review context moves to the Legal assignment-ready response.

### MR 4: Request Storage and IDs

Add durable request tracking.

High-level scope:

- Store requests in SQLite
- Configure SQLite with a clear file path such as `SQLITE_DB_PATH=./data/legal-slack-app.sqlite`, not a database URL abstraction
- Add `SQLITE_DB_PATH` to committed non-sensitive config defaults
- Create the database parent directory on startup when it does not already exist
- Generate request IDs such as `LEGAL-000001`
- Back request ID generation with an auto-incrementing integer and format it with six digits
- Track Slack thread, requester, status, classification, and collected intake details
- Enforce uniqueness on Slack thread identity, such as `(slack_channel_id, slack_thread_ts)`, so repeated Slack events do not create duplicate requests
- Use temporary SQLite files in tests instead of the real local development database

Expected result:

Each Slack intake thread maps to one durable legal request record.

### MR 5: Asana Integration - Complete

Status: complete in the codebase.

Implemented:

- Asana runtime configuration validation for `ASANA_ACCESS_TOKEN`, `ASANA_PROJECT_GID`, `ASANA_ASSIGNEE_GID`, and `ASANA_COLLABORATOR_GID`.
- Committed non-sensitive Legal Intake Asana defaults for project, assignee, and collaborator GIDs.
- Asana task creation when an intake becomes complete.
- Tasks are created in the Legal Intake Asana Project, assigned to Sasha, and Taylor is added as a follower/collaborator.
- Task notes include request ID, request type, requester, department, deadline, summary, and collected details. The Slack thread link was later removed from task notes, along with the permalink lookup that fetched it.
- SQLite request storage saves the created Asana task GID and skips duplicate task creation for already-linked requests.
- Focused Vitest coverage for Asana payloads, config validation, Slack completion behavior, and storage persistence.

Current verification:

- `pnpm verify` passes.

### MR 6: Google Drive Integration - Complete

Status: complete in the codebase.

Implemented:

- Google Drive runtime configuration validation for `GOOGLE_CLIENT_ID`,
  `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`,
  `GOOGLE_DRIVE_PARENT_FOLDER_ID`, and `GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS`.
- Committed non-sensitive Drive defaults for the approved Legal recipients,
  Sasha and Taylor.
- Drive workspace creation when an intake becomes complete.
- Request workspaces are organized under the configured private Legal parent
  folder by request type and request ID.
- A Google Docs Legal intake document is created in each request folder and
  populated with request ID, request type, requester, department, deadline,
  Slack thread identity, summary, and collected details.
- The request folder is shared only with the approved Legal recipient emails.
- SQLite request storage saves the created Drive folder and document IDs and
  skips duplicate workspace creation for already-linked requests.
- Focused Vitest coverage for Drive payloads, config validation, Slack
  completion behavior, and storage persistence.

Current verification:

- `pnpm verify` passes.

### MR 7: Completion and Legal Handoff

Connect the full workflow end to end.

High-level scope:

- After intake completion, create Asana and Drive records
- Add Drive links and summary to the Asana task
- Post final confirmation in the Slack thread
- Handle integration failures with clear Slack messages and safe retry behavior

Expected result:

Employees receive confirmation only after the request has been assigned and the Legal workspace has been created.

### MR 8: Hardening and Deployment Readiness - Complete

Status: complete in the codebase.

Implemented:

- Focused regression coverage for Slack thread message summarization,
  structured-output validation, and request ID allocation across Slack threads.
- Existing focused coverage remains in place for Slack event handling, Asana
  payloads, Drive sharing, config validation, storage persistence, and handoff
  retry behavior.
- Request lifecycle logs now mark handoff readiness and final handoff readiness
  status after Drive and Asana attempts finish.
- Operational documentation for controlled launch, BWS secret setup, production
  filesystem paths, and AWS Lightsail deployment.
- A `deploy/legal-slack-app.service` systemd template for running the built
  Node.js Socket Mode process.

Current verification:

- `pnpm verify` passes.

Expected result:

The app is ready for a controlled internal launch with Legal.

### MR 9: OpenAI GPT-6.1 Sol Intake Migration

Status: implemented on `feat/openai-sol-intake`; not yet deployed.

Decisions:

- Intake analysis uses OpenAI `gpt-6.1-sol` at `low` reasoning effort,
  through the Responses API.
- Hard cutover: the previous provider's code and SDK dependency are removed.
  Rollback means pointing `/opt/legal-slack-app/current` back at the previous
  release, and keeping the previous provider's API key in BWS for two weeks
  after launch.
- Legal approved OpenAI's standard API data handling. Every request sends
  `store: false`, and the bot's OpenAI project has API call logging disabled.

Implemented:

- OpenAI analyzer using `responses.parse` with the existing Zod intake schema,
  a real `reasoning.effort` setting, a 16,000-token output budget, an explicit
  timeout and retries, and SDK logging turned off.
- Incomplete, refused, or unparsed responses fall back to the generic intake
  reply.
- PDFs and images go to OpenAI as inline data; Word, Excel, RTF, and text files
  are still converted to text locally.
- A 45 MB base64-encoded attachment budget per request, on top of the 32 MB
  per-file cap.
- Structured logs of response ID, latency, and token usage.
- `openai_auth` health check, with error details redacted.
- Config: `OPENAI_API_KEY`, `OPENAI_MODEL=gpt-6.1-sol`,
  `OPENAI_REASONING_EFFORT=low`.
- Synthetic evaluation set in `eval/`, excluded from release archives: 18
  scenarios covering all nine request types, with generated PDF (text and
  scanned), PNG, JPEG, and Word attachments. Several scenarios put a required
  field or key fact only inside the attachment.

Current verification:

- `pnpm verify` passes.
- Live evaluation against `gpt-6.1-sol` at `low`: all 18 scenarios passed every
  check, both in a single run and over three repeats (54 runs). Latency was
  3.3–8.2 s per request, and a full run cost about $0.07.

Remaining:

- Deploy, send controlled Slack DMs (including one with a PDF), and watch the
  fallback-reply rate, latency, and cost for one to two weeks.
- After the rollback window, delete the previous provider's API key from BWS.

## Open Stakeholder Decisions

These should still be confirmed with Sasha before final launch:

- Private Drive parent folder
- Whether employees should be able to ask for request status updates in the same Slack thread in a later phase

Confirmed stakeholder decisions:

- Request types are Privacy & Data, Compliance, Marketing & Ad Review, Contract Review, Litigation & Pre-Litigation, Intellectual Property, Product Reviews, HR, and Catch All - General Legal.
- Default Asana assignee is Sasha, with Taylor added as a collaborator.
- All Legal requests go into the Legal Intake Asana Project.
- Default Drive access is Sasha and Taylor.
- Required fields before completion are Requesting Party, Department, and Deadline.

Implementation identifier note:

- Stakeholder names such as Sasha and Taylor are human-readable labels. Implementation will need stable identifiers, such as Asana user GIDs for assignment/collaboration and Google account email addresses for Drive sharing.

Confirmed Legal user identifiers:

- Sasha: `sasha.reed@beautyco.example`; Asana user GID `1200000000000008`.
- Taylor: `taylor.brooks@beautyco.example`; Asana user GID `1200000000000009`.

## Setup Outside the Codebase

The codebase can document and validate configuration, but these items must be created or gathered manually.

Slack setup:

- Create the internal Slack app.
- Enable Socket Mode.
- Create an app-level token with `connections:write`; this becomes `SLACK_APP_TOKEN`.
- Add bot scopes needed for direct-message intake and replies, including `chat:write`, `im:history`, and any Slack history/read scopes required by the final implementation.
- Subscribe to direct-message events for the app.
- Install the app into the workspace.
- Gather `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, and `SLACK_SIGNING_SECRET`.

OpenAI setup:

- Create a dedicated OpenAI project for this bot, with a monthly spend limit and API call logging disabled.
- Generate a restricted service-account API key (Models: Read, Responses: Write/Request); this becomes `OPENAI_API_KEY`.
- Use `gpt-6.1-sol` as the production model; this becomes committed non-sensitive config `OPENAI_MODEL`.
- Use low reasoning effort for intake; this becomes committed non-sensitive config `OPENAI_REASONING_EFFORT=low`.
- Company approval for sending Slack request content to OpenAI: approved.

Asana setup:

- Create or identify the Legal Intake Asana project.
- Use Legal Intake Asana project GID: `1200000000000007`.
- Use Sasha as the default Legal assignee: `1200000000000008`.
- Use Taylor as the collaborator: `1200000000000009`.
- Generate a service-user or Legal automation personal access token.
- Gather `ASANA_ACCESS_TOKEN`, `ASANA_PROJECT_GID`, `ASANA_ASSIGNEE_GID`, and `ASANA_COLLABORATOR_GID`.

Google Drive setup:

- Create or identify the private Legal parent folder.
- Create or identify the dedicated Legal automation Google user.
- Enable both the Google Drive API and Google Docs API for the Google Cloud project.
- Configure OAuth credentials for the automation user.
- Generate the refresh token needed for server-side Drive access.
- Gather `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, and `GOOGLE_DRIVE_PARENT_FOLDER_ID`.
- Use Sasha and Taylor's emails for Drive sharing: `sasha.reed@beautyco.example,taylor.brooks@beautyco.example`. This becomes `GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS`.

Deployment and operations setup:

- Use AWS Lightsail as the v1 production host unless stakeholder or IT requirements change.
- Provision an Ubuntu LTS Lightsail instance for the always-on Socket Mode process.
- Start with a 1 GB RAM instance at minimum; prefer 2 GB RAM for operational breathing room.
- Ensure Node.js 24 and `pnpm` are available in that environment.
- Run the built app with `systemd`, restarting automatically on failure.
- Use `/opt/legal-slack-app/current` for the active app release.
- Set `SQLITE_DB_PATH=/var/lib/legal-slack-app/legal-slack-app.sqlite` in production.
- Enable Lightsail automatic snapshots as the baseline backup mechanism; add SQLite-specific backup guidance if retention or restore requirements exceed snapshot coverage.
- Choose between Bitwarden Secrets Manager and AWS Systems Manager Parameter Store `SecureString` values for production secret injection.
- Confirm who receives operational alerts if Slack, OpenAI, Asana, or Drive calls fail.

## V1 Defaults

Use these defaults unless stakeholder feedback changes them:

- Employees interact with the app by direct message only.
- Each new top-level direct message starts one legal request.
- Follow-up happens in the thread attached to the original direct message.
- SQLite is sufficient for v1 request tracking.
- The local SQLite default path is `./data/legal-slack-app.sqlite`; production should override `SQLITE_DB_PATH` to a persistent mounted location.
- The v1 production target is AWS Lightsail on Ubuntu LTS with `systemd`, a persistent SQLite file under `/var/lib/legal-slack-app`, and automatic Lightsail snapshots.
- Asana uses a dedicated automation or Legal service-user token.
- Asana tasks are created in the Legal Intake Asana Project, assigned to Sasha, with Taylor as a collaborator.
- Google Drive uses a dedicated Legal automation user.
- Drive outputs are private and shared only with Sasha and Taylor by default.
