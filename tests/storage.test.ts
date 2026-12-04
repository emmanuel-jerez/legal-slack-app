import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import type { IntakeAnalysis } from "../src/intake.js";
import {
  createSqliteSlackFileAnalysisCache,
  createSqliteLegalRequestStore,
  createSqliteProcessedSlackEventStore,
} from "../src/storage.js";

const tempDirectories: string[] = [];

const baseAnalysis: IntakeAnalysis = {
  classification: "Contract Review",
  deadline: "2026-07-01",
  department: "Marketing",
  driveAccessReminderRequired: true,
  followUpQuestions: [],
  hasDriveLink: true,
  hasSupportingMaterials: true,
  knownDetails: [{ label: "Counterparty", value: "Example Vendor" }],
  needsSupportingMaterials: true,
  requestingParty: "Jamie",
  status: "complete",
  summary: "Review a vendor contract.",
};

afterEach((): void => {
  for (const tempDirectory of tempDirectories.splice(0)) {
    rmSync(tempDirectory, { force: true, recursive: true });
  }
});

function createTempDatabasePath(): string {
  const tempDirectory = mkdtempSync(join(tmpdir(), "legal-slack-app-"));
  tempDirectories.push(tempDirectory);

  return join(tempDirectory, "nested", "legal-slack-app.sqlite");
}

describe("createSqliteLegalRequestStore", () => {
  it("creates the parent directory and stores a request with a formatted id", async () => {
    const databasePath = createTempDatabasePath();
    const store = createSqliteLegalRequestStore(databasePath);

    try {
      const request = await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });

      expect(request).toEqual({
        asanaFollowersReady: false,
        asanaTaskGid: null,
        classification: "Contract Review",
        deadline: "2026-07-01",
        department: "Marketing",
        driveDocumentId: null,
        driveDocumentReady: false,
        driveFolderId: null,
        drivePermissionsReady: false,
        driveTypeFolderId: null,
        driveAccessReminderRequired: true,
        hasDriveLink: true,
        hasSupportingMaterials: true,
        knownDetails: [{ label: "Counterparty", value: "Example Vendor" }],
        needsSupportingMaterials: true,
        requestId: "LEGAL-000001",
        requestingParty: "Jamie",
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
        status: "complete",
        summary: "Review a vendor contract.",
      });
    } finally {
      store.close();
    }
  });

  it("updates an existing Slack thread without allocating a new request id", async () => {
    const store = createSqliteLegalRequestStore(createTempDatabasePath());

    try {
      const firstRequest = await store.upsertFromIntakeAnalysis({
        analysis: {
          ...baseAnalysis,
          deadline: null,
          status: "needs_more_info",
        },
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });
      const updatedRequest = await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });
      const nextThreadRequest = await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000100.000000",
      });

      expect(firstRequest.requestId).toBe("LEGAL-000001");
      expect(updatedRequest.requestId).toBe("LEGAL-000001");
      expect(updatedRequest.status).toBe("complete");
      expect(updatedRequest.deadline).toBe("2026-07-01");
      expect(nextThreadRequest.requestId).toBe("LEGAL-000002");
    } finally {
      store.close();
    }
  });

  it("allocates request ids independently per new Slack thread", async () => {
    const store = createSqliteLegalRequestStore(createTempDatabasePath());

    try {
      const firstChannelRequest = await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });
      const secondChannelRequest = await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D999",
        slackRequesterUserId: "U999",
        slackThreadTs: "1710000000.000000",
      });

      expect(firstChannelRequest.requestId).toBe("LEGAL-000001");
      expect(secondChannelRequest.requestId).toBe("LEGAL-000002");
    } finally {
      store.close();
    }
  });

  it("saves an Asana task gid on an existing request", async () => {
    const store = createSqliteLegalRequestStore(createTempDatabasePath());

    try {
      await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });
      const updatedRequest = await store.saveAsanaTaskGid({
        asanaTaskGid: "1201234567890",
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });

      expect(updatedRequest.asanaTaskGid).toBe("1201234567890");
      expect(updatedRequest.requestId).toBe("LEGAL-000001");
    } finally {
      store.close();
    }
  });

  it("saves Drive workspace state on an existing request", async () => {
    const store = createSqliteLegalRequestStore(createTempDatabasePath());

    try {
      await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });
      const typeFolderRequest = await store.saveDriveTypeFolderId({
        driveTypeFolderId: "type-folder-123",
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });
      const folderRequest = await store.saveDriveRequestFolderId({
        driveFolderId: "folder-123",
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });
      const documentRequest = await store.saveDriveDocumentId({
        driveDocumentId: "document-123",
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });
      const readyRequest = await store.markDriveDocumentReady({
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });
      const permissionsRequest = await store.markDrivePermissionsReady({
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });

      expect(typeFolderRequest.driveTypeFolderId).toBe("type-folder-123");
      expect(folderRequest.driveFolderId).toBe("folder-123");
      expect(documentRequest.driveDocumentId).toBe("document-123");
      expect(readyRequest.driveDocumentReady).toBe(true);
      expect(permissionsRequest.drivePermissionsReady).toBe(true);
      expect(permissionsRequest.requestId).toBe("LEGAL-000001");
    } finally {
      store.close();
    }
  });

  it("adds attachment state and the analysis cache to existing databases", async () => {
    const databasePath = createTempDatabasePath();
    mkdirSync(dirname(databasePath), { recursive: true });
    const database = new DatabaseSync(databasePath);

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
    `);
    database.close();

    const store = createSqliteLegalRequestStore(databasePath);

    const cache = createSqliteSlackFileAnalysisCache(databasePath);
    try {
      await cache.put({
        slackFileId: "FExisting",
        result: { kind: "text", text: "Migrated cache" },
        createdAt: new Date(),
      });
      expect(await cache.get("FExisting")).toEqual({
        kind: "text",
        text: "Migrated cache",
      });
      await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });

      await expect(
        store.upsertPendingSlackFileAttachments({
          files: [
            {
              id: "F123",
              isExternal: false,
              mimetype: "application/pdf",
              name: "contract.pdf",
              size: 123_456,
              title: "Contract",
              urlPrivate: null,
              urlPrivateDownload: null,
            },
          ],
          slackChannelId: "D123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toEqual([
        {
          asana: { status: "pending" },
          drive: { status: "pending" },
          slackChannelId: "D123",
          slackFileId: "F123",
          slackFileMimetype: "application/pdf",
          slackFileName: "contract.pdf",
          slackFileSize: 123_456,
          slackThreadTs: "1710000000.000000",
        },
      ]);
    } finally {
      cache.close();
      store.close();
    }
  });

  it("migrates existing Slack file attachments to store Drive file ids across reopenings", async () => {
    const databasePath = createTempDatabasePath();
    mkdirSync(dirname(databasePath), { recursive: true });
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
          asana_task_gid TEXT,
          asana_followers_ready INTEGER NOT NULL DEFAULT 0 CHECK(asana_followers_ready IN (0, 1)),
          drive_type_folder_id TEXT,
          drive_folder_id TEXT,
          drive_document_id TEXT,
          drive_document_ready INTEGER NOT NULL DEFAULT 0 CHECK(drive_document_ready IN (0, 1)),
          drive_permissions_ready INTEGER NOT NULL DEFAULT 0 CHECK(drive_permissions_ready IN (0, 1)),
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
            REFERENCES legal_requests(slack_channel_id, slack_thread_ts)
            ON DELETE CASCADE
        );

        INSERT INTO legal_requests (
          slack_channel_id, slack_thread_ts, slack_requester_user_id, status,
          known_details_json, needs_supporting_materials, has_supporting_materials,
          has_drive_link, drive_access_reminder_required, created_at, updated_at
        ) VALUES (
          'D123', '1710000000.000000', 'U123', 'complete', '[]', 1, 1, 0, 0,
          '2026-06-08T12:00:00.000Z', '2026-06-08T12:00:00.000Z'
        );

        INSERT INTO slack_file_attachments (
          slack_channel_id, slack_thread_ts, slack_file_id, slack_file_name,
          slack_file_size, slack_file_mimetype, asana_attachment_gid,
          status, failure_reason, created_at, updated_at
        ) VALUES (
          'D123', '1710000000.000000', 'F123', 'contract.pdf',
          123456, 'application/pdf', '1201234567890', 'uploaded', NULL,
          '2026-06-08T12:00:00.000Z', '2026-06-08T12:00:00.000Z'
        );
      `);
    } finally {
      database.close();
    }

    const attachmentThread = {
      slackChannelId: "D123",
      slackThreadTs: "1710000000.000000",
    };
    const legacyAttachment = {
      asana: { status: "uploaded", attachmentGid: "1201234567890" },
      drive: { status: "pending" },
      ...attachmentThread,
      slackFileId: "F123",
      slackFileMimetype: "application/pdf",
      slackFileName: "contract.pdf",
      slackFileSize: 123_456,
    };
    const copiedAttachment = {
      ...legacyAttachment,
      drive: { status: "copied", fileId: "drive-file-123" },
    };
    const store = createSqliteLegalRequestStore(databasePath);

    try {
      await expect(
        store.listSlackFileAttachments(attachmentThread),
      ).resolves.toEqual([legacyAttachment]);
      await expect(
        store.markSlackFileAttachmentCopiedToDrive({
          ...attachmentThread,
          driveFileId: "drive-file-123",
          slackFileId: "F123",
        }),
      ).resolves.toEqual(copiedAttachment);
      await expect(
        store.listSlackFileAttachments(attachmentThread),
      ).resolves.toEqual([copiedAttachment]);
    } finally {
      store.close();
    }

    const reopenedStore = createSqliteLegalRequestStore(databasePath);

    try {
      await expect(
        reopenedStore.listSlackFileAttachments(attachmentThread),
      ).resolves.toEqual([copiedAttachment]);
    } finally {
      reopenedStore.close();
    }
  });

  it("upserts Slack file attachment state idempotently", async () => {
    const store = createSqliteLegalRequestStore(createTempDatabasePath());

    try {
      await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });

      await store.upsertPendingSlackFileAttachments({
        files: [
          {
            id: "F123",
            isExternal: false,
            mimetype: "application/pdf",
            name: "contract.pdf",
            size: 123_456,
            title: "Contract",
            urlPrivate: null,
            urlPrivateDownload: null,
          },
          {
            id: "F123",
            isExternal: false,
            mimetype: "application/pdf",
            name: "duplicate.pdf",
            size: 999,
            title: "Duplicate",
            urlPrivate: null,
            urlPrivateDownload: null,
          },
        ],
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });
      const uploaded = await store.markSlackFileAttachmentUploadedToAsana({
        asanaAttachmentGid: "1201234567890",
        slackChannelId: "D123",
        slackFileId: "F123",
        slackThreadTs: "1710000000.000000",
      });
      const upsertedAgain = await store.upsertPendingSlackFileAttachments({
        files: [
          {
            id: "F123",
            isExternal: false,
            mimetype: "application/pdf",
            name: "contract-renamed.pdf",
            size: 654_321,
            title: "Renamed Contract",
            urlPrivate: null,
            urlPrivateDownload: null,
          },
        ],
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });

      expect(uploaded).toMatchObject({
        asana: { status: "uploaded", attachmentGid: "1201234567890" },
        drive: { status: "pending" },
      });
      expect(upsertedAgain).toEqual([
        {
          asana: { status: "uploaded", attachmentGid: "1201234567890" },
          drive: { status: "pending" },
          slackChannelId: "D123",
          slackFileId: "F123",
          slackFileMimetype: "application/pdf",
          slackFileName: "contract-renamed.pdf",
          slackFileSize: 654_321,
          slackThreadTs: "1710000000.000000",
        },
      ]);
    } finally {
      store.close();
    }
  });

  it("marks Slack file attachments skipped and failed", async () => {
    const store = createSqliteLegalRequestStore(createTempDatabasePath());

    try {
      await store.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });
      await store.upsertPendingSlackFileAttachments({
        files: [
          {
            id: "F123",
            isExternal: false,
            mimetype: "application/pdf",
            name: "contract.pdf",
            size: 123_456,
            title: "Contract",
            urlPrivate: null,
            urlPrivateDownload: null,
          },
          {
            id: "F456",
            isExternal: false,
            mimetype: null,
            name: "large.mov",
            size: null,
            title: null,
            urlPrivate: null,
            urlPrivateDownload: null,
          },
        ],
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });

      await expect(
        store.markSlackFileAttachmentSkippedForAsana({
          failureReason: "External file",
          slackChannelId: "D123",
          slackFileId: "F123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toMatchObject({
        asana: { status: "skipped", reason: "External file" },
      });
      await expect(
        store.markSlackFileAttachmentFailedForAsana({
          failureReason: "Slack download failed",
          slackChannelId: "D123",
          slackFileId: "F456",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toMatchObject({
        asana: { status: "failed", reason: "Slack download failed" },
      });
    } finally {
      store.close();
    }
  });

  it("remembers processed Slack event ids across store instances", async () => {
    const databasePath = createTempDatabasePath();
    const firstStore = createSqliteProcessedSlackEventStore(databasePath);

    try {
      await expect(
        firstStore.rememberIfNew({
          eventId: "Ev123",
          processedAt: new Date("2026-06-08T12:00:00.000Z"),
          slackChannelId: "D123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toBe(true);
    } finally {
      firstStore.close();
    }

    const secondStore = createSqliteProcessedSlackEventStore(databasePath);

    try {
      await expect(
        secondStore.rememberIfNew({
          eventId: "Ev123",
          processedAt: new Date("2026-06-08T12:01:00.000Z"),
          slackChannelId: "D123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toBe(false);
    } finally {
      secondStore.close();
    }
  });

  it("keeps a processed Slack event whose timestamp equals the cleanup cutoff", async () => {
    const store = createSqliteProcessedSlackEventStore(
      createTempDatabasePath(),
    );
    const cutoff = new Date("2026-06-07T12:00:00.000Z");

    try {
      await store.rememberIfNew({
        eventId: "EvAtCutoff",
        processedAt: cutoff,
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });

      await expect(store.deleteProcessedBefore(cutoff)).resolves.toBe(0);
      await expect(
        store.rememberIfNew({
          eventId: "EvAtCutoff",
          processedAt: new Date("2026-06-08T12:00:00.000Z"),
          slackChannelId: "D123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toBe(false);
    } finally {
      store.close();
    }
  });

  it("cleans up old processed Slack event ids without deleting active requests", async () => {
    const databasePath = createTempDatabasePath();
    const requestStore = createSqliteLegalRequestStore(databasePath);
    const processedEventStore =
      createSqliteProcessedSlackEventStore(databasePath);

    try {
      const request = await requestStore.upsertFromIntakeAnalysis({
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      });

      await processedEventStore.rememberIfNew({
        eventId: "EvOld",
        processedAt: new Date("2026-05-31T12:00:00.000Z"),
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });
      await processedEventStore.rememberIfNew({
        eventId: "EvRecent",
        processedAt: new Date("2026-06-08T12:00:00.000Z"),
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      });

      await expect(
        processedEventStore.rememberIfNew({
          eventId: "EvOld",
          processedAt: new Date("2026-06-08T12:01:00.000Z"),
          slackChannelId: "D123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toBe(false);

      await expect(
        processedEventStore.deleteProcessedBefore(
          new Date("2026-06-07T12:00:00.000Z"),
        ),
      ).resolves.toBe(1);
      await expect(
        processedEventStore.rememberIfNew({
          eventId: "EvOld",
          processedAt: new Date("2026-06-08T12:01:00.000Z"),
          slackChannelId: "D123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toBe(true);
      await expect(
        processedEventStore.rememberIfNew({
          eventId: "EvRecent",
          processedAt: new Date("2026-06-08T12:01:00.000Z"),
          slackChannelId: "D123",
          slackThreadTs: "1710000000.000000",
        }),
      ).resolves.toBe(false);

      const updatedRequest = await requestStore.saveAsanaTaskGid({
        asanaTaskGid: "1201234567890",
        slackChannelId: request.slackChannelId,
        slackThreadTs: request.slackThreadTs,
      });

      expect(updatedRequest.requestId).toBe("LEGAL-000001");
      expect(updatedRequest.asanaTaskGid).toBe("1201234567890");
    } finally {
      processedEventStore.close();
      requestStore.close();
    }
  });
});

describe("stored legal request classification validation", () => {
  it("rejects reading an existing request with an out-of-enum classification", async () => {
    const databasePath = createTempDatabasePath();
    const store = createSqliteLegalRequestStore(databasePath);

    try {
      const input = {
        analysis: baseAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      };
      await store.upsertFromIntakeAnalysis(input);

      const database = new DatabaseSync(databasePath);
      try {
        database
          .prepare(
            `UPDATE legal_requests SET classification = ?
             WHERE slack_channel_id = ? AND slack_thread_ts = ?`,
          )
          .run(
            "Unknown Legal Request Type",
            input.slackChannelId,
            input.slackThreadTs,
          );
      } finally {
        database.close();
      }

      await expect(async (): Promise<void> => {
        await store.upsertFromIntakeAnalysis(input);
      }).rejects.toThrow();
    } finally {
      store.close();
    }
  });
});

describe("createSqliteSlackFileAnalysisCache", () => {
  it("deletes only cache entries created before the retention cutoff", async () => {
    const cache = createSqliteSlackFileAnalysisCache(createTempDatabasePath());
    const cutoff = new Date("2026-10-01T00:00:00.000Z");
    try {
      await cache.put({
        slackFileId: "old",
        result: { kind: "text", text: "Expired" },
        createdAt: new Date(cutoff.getTime() - 1),
      });
      await cache.put({
        slackFileId: "boundary",
        result: { kind: "no_text" },
        createdAt: cutoff,
      });
      await cache.put({
        slackFileId: "new",
        result: { kind: "text", text: "Current" },
        createdAt: new Date(cutoff.getTime() + 1),
      });
      expect(await cache.deleteCreatedBefore(cutoff)).toBe(1);
      expect(await cache.get("old")).toBeNull();
      expect(await cache.get("boundary")).toEqual({ kind: "no_text" });
      expect(await cache.get("new")).toEqual({ kind: "text", text: "Current" });
    } finally {
      cache.close();
    }
  });

  it("persists extracted text and an explicit no-text outcome across reopenings", async () => {
    const databasePath = createTempDatabasePath();
    const cache = createSqliteSlackFileAnalysisCache(databasePath);
    try {
      expect(await cache.get("missing")).toBeNull();
      await cache.put({
        slackFileId: "FText",
        result: { kind: "text", text: "Vendor: Café Legal\nDeadline: Friday" },
        createdAt: new Date(),
      });
      await cache.put({
        slackFileId: "FEmpty",
        result: { kind: "no_text" },
        createdAt: new Date(),
      });
    } finally {
      cache.close();
    }
    const reopened = createSqliteSlackFileAnalysisCache(databasePath);
    try {
      expect(await reopened.get("FText")).toEqual({
        kind: "text",
        text: "Vendor: Café Legal\nDeadline: Friday",
      });
      expect(await reopened.get("FEmpty")).toEqual({ kind: "no_text" });
    } finally {
      reopened.close();
    }
  });
});
