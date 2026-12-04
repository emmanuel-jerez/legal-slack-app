import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createSqliteLegalRequestStore } from "../src/storage.js";

const thread = { slackChannelId: "D123", slackThreadTs: "1710000000.000000" };
const externalReason =
  "External Slack file links cannot be copied to Drive automatically";
const asanaExternalReason =
  "External Slack file links cannot be copied to Asana automatically";

function createLegacyDatabase(
  databasePath: string,
  options: { hasDriveFileId: boolean; hasDriveState: boolean },
): void {
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`
      CREATE TABLE legal_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slack_channel_id TEXT NOT NULL,
        slack_thread_ts TEXT NOT NULL,
        slack_requester_user_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('needs_more_info', 'complete')),
        classification TEXT,
        summary TEXT,
        requesting_party TEXT,
        department TEXT,
        deadline TEXT,
        known_details_json TEXT NOT NULL CHECK(json_valid(known_details_json)),
        needs_supporting_materials INTEGER NOT NULL CHECK(needs_supporting_materials IN (0, 1)),
        has_supporting_materials INTEGER NOT NULL CHECK(has_supporting_materials IN (0, 1)),
        has_drive_link INTEGER NOT NULL CHECK(has_drive_link IN (0, 1)),
        drive_access_reminder_required INTEGER NOT NULL CHECK(drive_access_reminder_required IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(slack_channel_id, slack_thread_ts)
      );
      CREATE TABLE slack_file_attachments (
        slack_channel_id TEXT NOT NULL,
        slack_thread_ts TEXT NOT NULL,
        slack_file_id TEXT NOT NULL,
        slack_file_name TEXT NOT NULL,
        slack_file_size INTEGER,
        slack_file_mimetype TEXT,
        asana_attachment_gid TEXT,
        status TEXT NOT NULL CHECK(status IN ('pending', 'uploaded', 'skipped', 'failed')),
        failure_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(slack_channel_id, slack_thread_ts, slack_file_id),
        FOREIGN KEY(slack_channel_id, slack_thread_ts)
          REFERENCES legal_requests(slack_channel_id, slack_thread_ts) ON DELETE CASCADE
      );
    `);
    if (options.hasDriveFileId) {
      database.exec(
        "ALTER TABLE slack_file_attachments ADD COLUMN drive_file_id TEXT;",
      );
    }
    if (options.hasDriveState) {
      // Simulate a crash after ALTER but before the startup backfill.
      database.exec(`
        ALTER TABLE slack_file_attachments ADD COLUMN drive_status TEXT NOT NULL DEFAULT 'pending'
          CHECK(drive_status IN ('pending', 'skipped', 'failed', 'copied'));
        ALTER TABLE slack_file_attachments ADD COLUMN drive_failure_reason TEXT;
      `);
    }
    database
      .prepare(
        `
      INSERT INTO legal_requests (
        slack_channel_id, slack_thread_ts, slack_requester_user_id, status,
        known_details_json, needs_supporting_materials, has_supporting_materials,
        has_drive_link, drive_access_reminder_required, created_at, updated_at
      ) VALUES (?, ?, 'U123', 'complete', '[]', 0, 1, 0, 0, 'legacy-created', 'legacy-updated');
    `,
      )
      .run(thread.slackChannelId, thread.slackThreadTs);
    const insert = database.prepare(`
      INSERT INTO slack_file_attachments (
        slack_channel_id, slack_thread_ts, slack_file_id, slack_file_name,
        slack_file_size, slack_file_mimetype, asana_attachment_gid,
        status, failure_reason, created_at, updated_at
      ) VALUES (?, ?, ?, 'contract.pdf', 100, 'application/pdf', ?, ?, ?, 'legacy-created', 'legacy-updated');
    `);
    for (const row of [
      { id: "external", gid: null, status: "skipped", reason: externalReason },
      {
        id: "external-asana",
        gid: null,
        status: "skipped",
        reason: asanaExternalReason,
      },
      {
        id: "uploaded",
        gid: "asana-uploaded",
        status: "uploaded",
        reason: null,
      },
      {
        id: "failed-with-gid",
        gid: "asana-succeeded",
        status: "failed",
        reason: "Drive failed",
      },
      { id: "failed", gid: null, status: "failed", reason: "Upload failed" },
      { id: "copied", gid: null, status: "pending", reason: null },
      {
        id: "uploaded-without-gid",
        gid: null,
        status: "uploaded",
        reason: null,
      },
      {
        id: "skipped-without-reason",
        gid: null,
        status: "skipped",
        reason: null,
      },
    ]) {
      insert.run(
        thread.slackChannelId,
        thread.slackThreadTs,
        row.id,
        row.gid,
        row.status,
        row.reason,
      );
    }
    if (options.hasDriveFileId) {
      database.exec(
        "UPDATE slack_file_attachments SET drive_file_id = 'drive-copied' WHERE slack_file_id = 'copied';",
      );
    }
    // Corrupt/unknown states must still map safely through the public store.
    if (options.hasDriveState) {
      insert.run(
        thread.slackChannelId,
        thread.slackThreadTs,
        "copied-without-id",
        null,
        "pending",
        null,
      );
      database.exec(`
        UPDATE slack_file_attachments SET drive_status = 'copied'
          WHERE slack_file_id = 'copied-without-id';
        UPDATE slack_file_attachments SET drive_status = 'failed', drive_failure_reason = 'Prior Drive failure'
          WHERE slack_file_id = 'copied';
      `);
      database.exec("PRAGMA ignore_check_constraints = ON;");
      insert.run(
        thread.slackChannelId,
        thread.slackThreadTs,
        "unknown",
        null,
        "unexpected",
        "Legacy reason",
      );
      database.exec(
        "UPDATE slack_file_attachments SET drive_status = 'unexpected' WHERE slack_file_id = 'unknown';",
      );
    }
  } finally {
    database.close();
  }
}

describe("Slack attachment state additive migration", () => {
  it.each(["fresh", "legacy"])(
    "writes human-readable success statuses and clears only the target reason in a %s database",
    async (schema) => {
      const directory = mkdtempSync(
        join(process.cwd(), ".attachment-migration-"),
      );
      const databasePath = join(directory, "success.sqlite");
      try {
        if (schema === "legacy") {
          createLegacyDatabase(databasePath, {
            hasDriveFileId: false,
            hasDriveState: false,
          });
        }
        const store = createSqliteLegalRequestStore(databasePath);
        const database = new DatabaseSync(databasePath);
        const attachment = { ...thread, slackFileId: "success" };
        try {
          await store.upsertFromIntakeAnalysis({
            ...thread,
            slackRequesterUserId: "U123",
            analysis: {
              classification: "Contract Review",
              deadline: "Friday",
              department: "Marketing",
              driveAccessReminderRequired: false,
              followUpQuestions: [],
              hasDriveLink: false,
              hasSupportingMaterials: true,
              knownDetails: [],
              needsSupportingMaterials: true,
              requestingParty: "Jamie",
              status: "complete",
              summary: "Review a vendor contract.",
            },
          });
          await store.upsertPendingSlackFileAttachments({
            ...thread,
            files: [
              {
                id: attachment.slackFileId,
                isExternal: false,
                mimetype: "application/pdf",
                name: "contract.pdf",
                size: 100,
                title: null,
                urlPrivate: null,
                urlPrivateDownload: null,
              },
            ],
          });
          await store.markSlackFileAttachmentFailedForAsana({
            ...attachment,
            failureReason: "Asana failed",
          });
          await store.markSlackFileAttachmentFailedForDrive({
            ...attachment,
            failureReason: "Drive failed",
          });
          await store.markSlackFileAttachmentCopiedToDrive({
            ...attachment,
            driveFileId: "drive-success",
          });
          const query = database.prepare(`
            SELECT status, failure_reason, asana_attachment_gid,
              drive_status, drive_failure_reason, drive_file_id
            FROM slack_file_attachments WHERE slack_file_id = 'success';
          `);
          expect(query.get()).toEqual({
            status: "failed",
            failure_reason: "Asana failed",
            asana_attachment_gid: null,
            drive_status: "copied",
            drive_failure_reason: null,
            drive_file_id: "drive-success",
          });
          await store.markSlackFileAttachmentUploadedToAsana({
            ...attachment,
            asanaAttachmentGid: "asana-success",
          });
          expect(query.get()).toEqual({
            status: "uploaded",
            failure_reason: null,
            asana_attachment_gid: "asana-success",
            drive_status: "copied",
            drive_failure_reason: null,
            drive_file_id: "drive-success",
          });
        } finally {
          database.close();
          store.close();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    {
      name: "without drive_file_id",
      hasDriveFileId: false,
      hasDriveState: false,
    },
    { name: "with Drive copies", hasDriveFileId: true, hasDriveState: false },
    {
      name: "after ALTER before backfill",
      hasDriveFileId: true,
      hasDriveState: true,
    },
  ])("maps legacy rows and is idempotent $name", async (options) => {
    const directory = mkdtempSync(
      join(process.cwd(), ".attachment-migration-"),
    );
    const databasePath = join(directory, "legacy.sqlite");
    try {
      createLegacyDatabase(databasePath, options);
      for (let opening = 0; opening < 2; opening += 1) {
        const store = createSqliteLegalRequestStore(databasePath);
        try {
          const rows = await store.listSlackFileAttachments(thread);
          expect(
            rows.map(({ slackFileId, asana, drive }) => ({
              slackFileId,
              asana,
              drive,
            })),
          ).toEqual([
            {
              slackFileId: "copied",
              asana: { status: "pending" },
              drive: options.hasDriveFileId
                ? { status: "copied", fileId: "drive-copied" }
                : { status: "pending" },
            },
            ...(options.hasDriveState
              ? [
                  {
                    slackFileId: "copied-without-id",
                    asana: { status: "pending" },
                    drive: { status: "pending" },
                  },
                ]
              : []),
            {
              slackFileId: "external",
              asana: { status: "skipped", reason: externalReason },
              drive: { status: "skipped", reason: externalReason },
            },
            {
              slackFileId: "external-asana",
              asana: { status: "skipped", reason: asanaExternalReason },
              drive: { status: "skipped", reason: asanaExternalReason },
            },
            {
              slackFileId: "failed",
              asana: { status: "failed", reason: "Upload failed" },
              drive: { status: "pending" },
            },
            {
              slackFileId: "failed-with-gid",
              asana: { status: "uploaded", attachmentGid: "asana-succeeded" },
              drive: { status: "pending" },
            },
            {
              slackFileId: "skipped-without-reason",
              asana: { status: "pending" },
              drive: { status: "pending" },
            },
            ...(options.hasDriveState
              ? [
                  {
                    slackFileId: "unknown",
                    asana: { status: "pending" },
                    drive: { status: "pending" },
                  },
                ]
              : []),
            {
              slackFileId: "uploaded",
              asana: { status: "uploaded", attachmentGid: "asana-uploaded" },
              drive: { status: "pending" },
            },
            {
              slackFileId: "uploaded-without-gid",
              asana: { status: "pending" },
              drive: { status: "pending" },
            },
          ]);
        } finally {
          store.close();
        }
        const database = new DatabaseSync(databasePath);
        try {
          // These SQL columns are part of the operations query contract.
          expect(
            database
              .prepare(
                `
            SELECT slack_file_id, status, failure_reason, drive_status
            FROM slack_file_attachments
            WHERE slack_file_id IN ('copied', 'external', 'external-asana', 'failed-with-gid')
            ORDER BY slack_file_id;
          `,
              )
              .all(),
          ).toEqual([
            {
              slack_file_id: "copied",
              status: "pending",
              failure_reason: null,
              drive_status: options.hasDriveFileId ? "copied" : "pending",
            },
            {
              slack_file_id: "external",
              status: "skipped",
              failure_reason: externalReason,
              drive_status: "skipped",
            },
            {
              slack_file_id: "external-asana",
              status: "skipped",
              failure_reason: asanaExternalReason,
              drive_status: "skipped",
            },
            {
              slack_file_id: "failed-with-gid",
              status: "failed",
              failure_reason: "Drive failed",
              drive_status: "pending",
            },
          ]);
        } finally {
          database.close();
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
