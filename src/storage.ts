import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import { legalRequestTypeSchema } from "./intake.js";
import type {
  IntakeAnalysis,
  LegalRequestType,
  SlackFileMetadata,
} from "./intake.js";

const knownDetailSchema = z.object({
  label: z.string(),
  value: z.string(),
});

const legalRequestRowSchema = z.object({
  asana_followers_ready: z.number(),
  asana_task_gid: z.string().nullable(),
  classification: legalRequestTypeSchema.nullable(),
  deadline: z.string().nullable(),
  drive_document_ready: z.number(),
  department: z.string().nullable(),
  drive_document_id: z.string().nullable(),
  drive_permissions_ready: z.number(),
  drive_folder_id: z.string().nullable(),
  drive_type_folder_id: z.string().nullable(),
  drive_access_reminder_required: z.number(),
  has_drive_link: z.number(),
  has_supporting_materials: z.number(),
  id: z.number(),
  known_details_json: z.string(),
  needs_supporting_materials: z.number(),
  requesting_party: z.string().nullable(),
  slack_channel_id: z.string(),
  slack_requester_user_id: z.string(),
  slack_thread_ts: z.string(),
  status: z.enum(["needs_more_info", "complete"]),
  summary: z.string().nullable(),
});

const slackFileAttachmentRowSchema = z.object({
  asana_attachment_gid: z.string().nullable(),
  drive_file_id: z.string().nullable(),
  drive_status: z.string(),
  drive_failure_reason: z.string().nullable(),
  failure_reason: z.string().nullable(),
  slack_channel_id: z.string(),
  slack_file_id: z.string(),
  slack_file_mimetype: z.string().nullable(),
  slack_file_name: z.string(),
  slack_file_size: z.number().nullable(),
  slack_thread_ts: z.string(),
  status: z.string(),
});

export type SlackThreadKey = {
  slackChannelId: string;
  slackThreadTs: string;
};

export type SlackFileAttachmentKey = SlackThreadKey & {
  slackFileId: string;
};

export type KnownDetail = z.infer<typeof knownDetailSchema>;

type SlackFileAttachmentNonSuccessState =
  { status: "pending" } | { status: "skipped" | "failed"; reason: string };

export type SlackFileAttachmentRecord = SlackFileAttachmentKey & {
  asana:
    | { status: "uploaded"; attachmentGid: string }
    | SlackFileAttachmentNonSuccessState;
  drive:
    { status: "copied"; fileId: string } | SlackFileAttachmentNonSuccessState;
  slackFileMimetype: string | null;
  slackFileName: string;
  slackFileSize: number | null;
};

type RequestStageUpdate =
  | {
      stage:
        | "asana_followers_ready"
        | "drive_document_ready"
        | "drive_permissions_ready";
    }
  | {
      stage:
        | "asana_task_gid"
        | "drive_document_id"
        | "drive_folder_id"
        | "drive_type_folder_id";
      value: string;
    };

const requestStageAssignments = {
  asana_followers_ready: "asana_followers_ready = 1",
  drive_document_ready: "drive_document_ready = 1",
  drive_permissions_ready: "drive_permissions_ready = 1",
  asana_task_gid: "asana_task_gid = ?",
  drive_document_id: "drive_document_id = ?",
  drive_folder_id: "drive_folder_id = ?",
  drive_type_folder_id: "drive_type_folder_id = ?",
} as const satisfies Record<RequestStageUpdate["stage"], string>;

export type LegalRequestRecord = SlackThreadKey & {
  asanaFollowersReady: boolean;
  asanaTaskGid: string | null;
  classification: LegalRequestType | null;
  deadline: string | null;
  department: string | null;
  driveDocumentId: string | null;
  driveDocumentReady: boolean;
  driveFolderId: string | null;
  drivePermissionsReady: boolean;
  driveTypeFolderId: string | null;
  driveAccessReminderRequired: boolean;
  hasDriveLink: boolean;
  hasSupportingMaterials: boolean;
  knownDetails: KnownDetail[];
  needsSupportingMaterials: boolean;
  requestId: string;
  requestingParty: string | null;
  slackRequesterUserId: string;
  status: IntakeAnalysis["status"];
  summary: string | null;
};

export type UpsertLegalRequestInput = SlackThreadKey & {
  analysis: IntakeAnalysis;
  slackRequesterUserId: string;
};

export type RememberProcessedSlackEventInput = SlackThreadKey & {
  eventId: string;
  processedAt: Date;
};

export type LegalRequestStore = {
  close(): void;
  listSlackFileAttachments(
    input: SlackThreadKey,
  ): Promise<SlackFileAttachmentRecord[]>;
  markAsanaFollowersReady(input: SlackThreadKey): Promise<LegalRequestRecord>;
  markSlackFileAttachmentFailedForAsana(
    input: SlackFileAttachmentKey & {
      failureReason: string;
    },
  ): Promise<SlackFileAttachmentRecord>;
  markSlackFileAttachmentFailedForDrive(
    input: SlackFileAttachmentKey & {
      failureReason: string;
    },
  ): Promise<SlackFileAttachmentRecord>;
  markSlackFileAttachmentSkippedForAsana(
    input: SlackFileAttachmentKey & {
      failureReason: string;
    },
  ): Promise<SlackFileAttachmentRecord>;
  markSlackFileAttachmentSkippedForDrive(
    input: SlackFileAttachmentKey & {
      failureReason: string;
    },
  ): Promise<SlackFileAttachmentRecord>;
  markSlackFileAttachmentUploadedToAsana(
    input: SlackFileAttachmentKey & {
      asanaAttachmentGid: string;
    },
  ): Promise<SlackFileAttachmentRecord>;
  markSlackFileAttachmentCopiedToDrive(
    input: SlackFileAttachmentKey & {
      driveFileId: string;
    },
  ): Promise<SlackFileAttachmentRecord>;
  markDriveDocumentReady(input: SlackThreadKey): Promise<LegalRequestRecord>;
  markDrivePermissionsReady(input: SlackThreadKey): Promise<LegalRequestRecord>;
  saveAsanaTaskGid(
    input: SlackThreadKey & {
      asanaTaskGid: string;
    },
  ): Promise<LegalRequestRecord>;
  saveDriveDocumentId(
    input: SlackThreadKey & {
      driveDocumentId: string;
    },
  ): Promise<LegalRequestRecord>;
  saveDriveRequestFolderId(
    input: SlackThreadKey & {
      driveFolderId: string;
    },
  ): Promise<LegalRequestRecord>;
  saveDriveTypeFolderId(
    input: SlackThreadKey & {
      driveTypeFolderId: string;
    },
  ): Promise<LegalRequestRecord>;
  upsertFromIntakeAnalysis(
    input: UpsertLegalRequestInput,
  ): Promise<LegalRequestRecord>;
  upsertPendingSlackFileAttachments(
    input: SlackThreadKey & {
      files: SlackFileMetadata[];
    },
  ): Promise<SlackFileAttachmentRecord[]>;
};

export type ProcessedSlackEventStore = {
  close(): void;
  deleteProcessedBefore(cutoff: Date): Promise<number>;
  rememberIfNew(input: RememberProcessedSlackEventInput): Promise<boolean>;
};

export type SlackFileAnalysisCacheResult =
  { kind: "text"; text: string } | { kind: "no_text" };

export type PutSlackFileAnalysisCacheInput = {
  slackFileId: string;
  result: SlackFileAnalysisCacheResult;
  createdAt: Date;
};

export type SlackFileAnalysisCache = {
  close(): void;
  deleteCreatedBefore(cutoff: Date): Promise<number>;
  get(slackFileId: string): Promise<SlackFileAnalysisCacheResult | null>;
  put(input: PutSlackFileAnalysisCacheInput): Promise<void>;
};

export function createSqliteSlackFileAnalysisCache(
  sqliteDbPath: string,
): SlackFileAnalysisCache {
  return new SqliteSlackFileAnalysisCache(createSqliteDatabase(sqliteDbPath));
}

export function createSqliteLegalRequestStore(
  sqliteDbPath: string,
): LegalRequestStore {
  const database = createSqliteDatabase(sqliteDbPath);

  return new SqliteLegalRequestStore(database);
}

export function createSqliteProcessedSlackEventStore(
  sqliteDbPath: string,
): ProcessedSlackEventStore {
  const database = createSqliteDatabase(sqliteDbPath);

  return new SqliteProcessedSlackEventStore(database);
}

function createSqliteDatabase(sqliteDbPath: string): DatabaseSync {
  if (sqliteDbPath !== ":memory:") {
    mkdirSync(dirname(sqliteDbPath), { recursive: true });
  }

  const database = new DatabaseSync(sqliteDbPath);
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec("PRAGMA journal_mode = WAL;");
  initializeSchema(database);

  return database;
}

class SqliteLegalRequestStore implements LegalRequestStore {
  readonly #database: DatabaseSync;

  constructor(database: DatabaseSync) {
    this.#database = database;
  }

  close(): void {
    this.#database.close();
  }

  listSlackFileAttachments({
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey): Promise<SlackFileAttachmentRecord[]> {
    return Promise.resolve(
      this.listSlackFileAttachmentsSync({ slackChannelId, slackThreadTs }),
    );
  }

  markAsanaFollowersReady({
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey): Promise<LegalRequestRecord> {
    return Promise.resolve(
      this.updateRequestStage({
        update: { stage: "asana_followers_ready" },
        slackChannelId,
        slackThreadTs,
      }),
    );
  }

  markSlackFileAttachmentFailedForAsana({
    failureReason,
    slackChannelId,
    slackFileId,
    slackThreadTs,
  }: SlackFileAttachmentKey & {
    failureReason: string;
  }): Promise<SlackFileAttachmentRecord> {
    this.#database
      .prepare(
        `
          UPDATE slack_file_attachments
          SET status = 'failed',
            failure_reason = ?,
            updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ? AND slack_file_id = ?;
        `,
      )
      .run(
        failureReason,
        new Date().toISOString(),
        slackChannelId,
        slackThreadTs,
        slackFileId,
      );

    return Promise.resolve(
      this.getSlackFileAttachment({
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }),
    );
  }

  markSlackFileAttachmentFailedForDrive({
    failureReason,
    slackChannelId,
    slackFileId,
    slackThreadTs,
  }: SlackFileAttachmentKey & {
    failureReason: string;
  }): Promise<SlackFileAttachmentRecord> {
    this.#database
      .prepare(
        `
          UPDATE slack_file_attachments
          SET drive_status = 'failed',
            drive_failure_reason = ?,
            updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ? AND slack_file_id = ?;
        `,
      )
      .run(
        failureReason,
        new Date().toISOString(),
        slackChannelId,
        slackThreadTs,
        slackFileId,
      );

    return Promise.resolve(
      this.getSlackFileAttachment({
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }),
    );
  }

  markSlackFileAttachmentSkippedForAsana({
    failureReason,
    slackChannelId,
    slackFileId,
    slackThreadTs,
  }: SlackFileAttachmentKey & {
    failureReason: string;
  }): Promise<SlackFileAttachmentRecord> {
    this.#database
      .prepare(
        `
          UPDATE slack_file_attachments
          SET status = 'skipped',
            failure_reason = ?,
            updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ? AND slack_file_id = ?;
        `,
      )
      .run(
        failureReason,
        new Date().toISOString(),
        slackChannelId,
        slackThreadTs,
        slackFileId,
      );

    return Promise.resolve(
      this.getSlackFileAttachment({
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }),
    );
  }

  markSlackFileAttachmentSkippedForDrive({
    failureReason,
    slackChannelId,
    slackFileId,
    slackThreadTs,
  }: SlackFileAttachmentKey & {
    failureReason: string;
  }): Promise<SlackFileAttachmentRecord> {
    this.#database
      .prepare(
        `
          UPDATE slack_file_attachments
          SET drive_status = 'skipped',
            drive_failure_reason = ?,
            updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ? AND slack_file_id = ?;
        `,
      )
      .run(
        failureReason,
        new Date().toISOString(),
        slackChannelId,
        slackThreadTs,
        slackFileId,
      );

    return Promise.resolve(
      this.getSlackFileAttachment({
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }),
    );
  }

  markSlackFileAttachmentUploadedToAsana({
    asanaAttachmentGid,
    slackChannelId,
    slackFileId,
    slackThreadTs,
  }: SlackFileAttachmentKey & {
    asanaAttachmentGid: string;
  }): Promise<SlackFileAttachmentRecord> {
    this.#database
      .prepare(
        `
          UPDATE slack_file_attachments
          SET asana_attachment_gid = ?,
            status = 'uploaded',
            failure_reason = NULL,
            updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ? AND slack_file_id = ?;
        `,
      )
      .run(
        asanaAttachmentGid,
        new Date().toISOString(),
        slackChannelId,
        slackThreadTs,
        slackFileId,
      );

    return Promise.resolve(
      this.getSlackFileAttachment({
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }),
    );
  }

  markSlackFileAttachmentCopiedToDrive({
    driveFileId,
    slackChannelId,
    slackFileId,
    slackThreadTs,
  }: SlackFileAttachmentKey & {
    driveFileId: string;
  }): Promise<SlackFileAttachmentRecord> {
    this.#database
      .prepare(
        `
          UPDATE slack_file_attachments
          SET drive_file_id = ?,
            drive_status = 'copied',
            drive_failure_reason = NULL,
            updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ? AND slack_file_id = ?;
        `,
      )
      .run(
        driveFileId,
        new Date().toISOString(),
        slackChannelId,
        slackThreadTs,
        slackFileId,
      );

    return Promise.resolve(
      this.getSlackFileAttachment({
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }),
    );
  }

  markDriveDocumentReady({
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey): Promise<LegalRequestRecord> {
    return Promise.resolve(
      this.updateRequestStage({
        update: { stage: "drive_document_ready" },
        slackChannelId,
        slackThreadTs,
      }),
    );
  }

  markDrivePermissionsReady({
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey): Promise<LegalRequestRecord> {
    return Promise.resolve(
      this.updateRequestStage({
        update: { stage: "drive_permissions_ready" },
        slackChannelId,
        slackThreadTs,
      }),
    );
  }

  saveAsanaTaskGid({
    asanaTaskGid,
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey & {
    asanaTaskGid: string;
  }): Promise<LegalRequestRecord> {
    return Promise.resolve(
      this.updateRequestStage({
        update: { stage: "asana_task_gid", value: asanaTaskGid },
        slackChannelId,
        slackThreadTs,
      }),
    );
  }

  saveDriveDocumentId({
    driveDocumentId,
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey & {
    driveDocumentId: string;
  }): Promise<LegalRequestRecord> {
    return Promise.resolve(
      this.updateRequestStage({
        update: { stage: "drive_document_id", value: driveDocumentId },
        slackChannelId,
        slackThreadTs,
      }),
    );
  }

  saveDriveRequestFolderId({
    driveFolderId,
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey & {
    driveFolderId: string;
  }): Promise<LegalRequestRecord> {
    return Promise.resolve(
      this.updateRequestStage({
        update: { stage: "drive_folder_id", value: driveFolderId },
        slackChannelId,
        slackThreadTs,
      }),
    );
  }

  saveDriveTypeFolderId({
    driveTypeFolderId,
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey & {
    driveTypeFolderId: string;
  }): Promise<LegalRequestRecord> {
    return Promise.resolve(
      this.updateRequestStage({
        update: { stage: "drive_type_folder_id", value: driveTypeFolderId },
        slackChannelId,
        slackThreadTs,
      }),
    );
  }

  upsertFromIntakeAnalysis(
    input: UpsertLegalRequestInput,
  ): Promise<LegalRequestRecord> {
    const now = new Date().toISOString();
    const knownDetailsJson = JSON.stringify(input.analysis.knownDetails);
    const existingRequest = this.getOptionalBySlackThread({
      slackChannelId: input.slackChannelId,
      slackThreadTs: input.slackThreadTs,
    });

    if (existingRequest === null) {
      this.#database
        .prepare(
          `
          INSERT INTO legal_requests (
            slack_channel_id,
            slack_thread_ts,
            slack_requester_user_id,
            status,
            classification,
            summary,
            requesting_party,
            department,
            deadline,
            known_details_json,
            needs_supporting_materials,
            has_supporting_materials,
            has_drive_link,
            drive_access_reminder_required,
            created_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        `,
        )
        .run(
          input.slackChannelId,
          input.slackThreadTs,
          input.slackRequesterUserId,
          input.analysis.status,
          input.analysis.classification,
          input.analysis.summary,
          input.analysis.requestingParty,
          input.analysis.department,
          input.analysis.deadline,
          knownDetailsJson,
          toSqliteBoolean(input.analysis.needsSupportingMaterials),
          toSqliteBoolean(input.analysis.hasSupportingMaterials),
          toSqliteBoolean(input.analysis.hasDriveLink),
          toSqliteBoolean(input.analysis.driveAccessReminderRequired),
          now,
          now,
        );
    } else {
      this.#database
        .prepare(
          `
          UPDATE legal_requests
          SET
            slack_requester_user_id = ?,
            status = ?,
            classification = ?,
            summary = ?,
            requesting_party = ?,
            department = ?,
            deadline = ?,
            known_details_json = ?,
            needs_supporting_materials = ?,
            has_supporting_materials = ?,
            has_drive_link = ?,
            drive_access_reminder_required = ?,
            updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ?;
        `,
        )
        .run(
          input.slackRequesterUserId,
          input.analysis.status,
          input.analysis.classification,
          input.analysis.summary,
          input.analysis.requestingParty,
          input.analysis.department,
          input.analysis.deadline,
          knownDetailsJson,
          toSqliteBoolean(input.analysis.needsSupportingMaterials),
          toSqliteBoolean(input.analysis.hasSupportingMaterials),
          toSqliteBoolean(input.analysis.hasDriveLink),
          toSqliteBoolean(input.analysis.driveAccessReminderRequired),
          now,
          input.slackChannelId,
          input.slackThreadTs,
        );
    }

    return Promise.resolve(
      this.getBySlackThread({
        slackChannelId: input.slackChannelId,
        slackThreadTs: input.slackThreadTs,
      }),
    );
  }

  upsertPendingSlackFileAttachments({
    files,
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey & {
    files: SlackFileMetadata[];
  }): Promise<SlackFileAttachmentRecord[]> {
    const uniqueFiles = uniqueSlackFiles(files);

    if (uniqueFiles.length === 0) {
      return Promise.resolve([]);
    }

    const now = new Date().toISOString();
    const statement = this.#database.prepare(
      `
        INSERT INTO slack_file_attachments (
          slack_channel_id,
          slack_thread_ts,
          slack_file_id,
          slack_file_name,
          slack_file_size,
          slack_file_mimetype,
          asana_attachment_gid,
          drive_file_id,
          status,
          failure_reason,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', NULL, ?, ?)
        ON CONFLICT(slack_channel_id, slack_thread_ts, slack_file_id)
        DO UPDATE SET
          slack_file_name = excluded.slack_file_name,
          slack_file_size = excluded.slack_file_size,
          slack_file_mimetype = excluded.slack_file_mimetype,
          updated_at = excluded.updated_at;
      `,
    );

    for (const file of uniqueFiles) {
      statement.run(
        slackChannelId,
        slackThreadTs,
        file.id,
        file.name,
        file.size,
        file.mimetype,
        now,
        now,
      );
    }

    return Promise.resolve(
      this.listSlackFileAttachmentsSync({ slackChannelId, slackThreadTs }),
    );
  }

  private getBySlackThread({
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey): LegalRequestRecord {
    const request = this.getOptionalBySlackThread({
      slackChannelId,
      slackThreadTs,
    });

    if (request === null) {
      throw new Error("Expected legal request row after upsert");
    }

    return request;
  }

  private updateRequestStage({
    update,
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey & {
    update: RequestStageUpdate;
  }): LegalRequestRecord {
    const assignments = requestStageAssignments[update.stage];
    const values = "value" in update ? [update.value] : [];
    this.#database
      .prepare(
        `
          UPDATE legal_requests
          SET ${assignments}, updated_at = ?
          WHERE slack_channel_id = ? AND slack_thread_ts = ?;
        `,
      )
      .run(...values, new Date().toISOString(), slackChannelId, slackThreadTs);

    return this.getBySlackThread({
      slackChannelId,
      slackThreadTs,
    });
  }

  private getOptionalBySlackThread({
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey): LegalRequestRecord | null {
    const row = this.#database
      .prepare(
        `
          SELECT
            id,
            asana_followers_ready,
            asana_task_gid,
            drive_type_folder_id,
            drive_folder_id,
            drive_document_id,
            drive_document_ready,
            drive_permissions_ready,
            slack_channel_id,
            slack_thread_ts,
            slack_requester_user_id,
            status,
            classification,
            summary,
            requesting_party,
            department,
            deadline,
            known_details_json,
            needs_supporting_materials,
            has_supporting_materials,
            has_drive_link,
            drive_access_reminder_required
          FROM legal_requests
          WHERE slack_channel_id = ? AND slack_thread_ts = ?;
        `,
      )
      .get(slackChannelId, slackThreadTs);

    if (row === undefined) {
      return null;
    }

    return toLegalRequestRecord(row);
  }

  private getSlackFileAttachment({
    slackChannelId,
    slackFileId,
    slackThreadTs,
  }: SlackFileAttachmentKey): SlackFileAttachmentRecord {
    const row = this.#database
      .prepare(
        `
          SELECT
            asana_attachment_gid,
            drive_file_id,
            drive_status,
            drive_failure_reason,
            failure_reason,
            slack_channel_id,
            slack_file_id,
            slack_file_mimetype,
            slack_file_name,
            slack_file_size,
            slack_thread_ts,
            status
          FROM slack_file_attachments
          WHERE slack_channel_id = ? AND slack_thread_ts = ? AND slack_file_id = ?;
        `,
      )
      .get(slackChannelId, slackThreadTs, slackFileId);

    if (row === undefined) {
      throw new Error("Expected Slack file attachment row after update");
    }

    return toSlackFileAttachmentRecord(row);
  }

  private listSlackFileAttachmentsSync({
    slackChannelId,
    slackThreadTs,
  }: SlackThreadKey): SlackFileAttachmentRecord[] {
    const rows = this.#database
      .prepare(
        `
          SELECT
            asana_attachment_gid,
            drive_file_id,
            drive_status,
            drive_failure_reason,
            failure_reason,
            slack_channel_id,
            slack_file_id,
            slack_file_mimetype,
            slack_file_name,
            slack_file_size,
            slack_thread_ts,
            status
          FROM slack_file_attachments
          WHERE slack_channel_id = ? AND slack_thread_ts = ?
          ORDER BY slack_file_id;
        `,
      )
      .all(slackChannelId, slackThreadTs);

    return rows.map((row) => toSlackFileAttachmentRecord(row));
  }
}

class SqliteSlackFileAnalysisCache implements SlackFileAnalysisCache {
  readonly #database: DatabaseSync;

  constructor(database: DatabaseSync) {
    this.#database = database;
  }

  close(): void {
    this.#database.close();
  }

  deleteCreatedBefore(cutoff: Date): Promise<number> {
    const result = this.#database
      .prepare("DELETE FROM slack_file_analysis_cache WHERE created_at < ?;")
      .run(cutoff.toISOString());
    return Promise.resolve(toSqliteChangeCount(result.changes));
  }

  get(slackFileId: string): Promise<SlackFileAnalysisCacheResult | null> {
    const row = this.#database
      .prepare(
        "SELECT extracted_text FROM slack_file_analysis_cache WHERE slack_file_id = ?;",
      )
      .get(slackFileId);
    if (row === undefined) {
      return Promise.resolve(null);
    }
    const parsed = z
      .object({ extracted_text: z.string().nullable() })
      .parse(row);
    return Promise.resolve(
      parsed.extracted_text === null
        ? { kind: "no_text" }
        : { kind: "text", text: parsed.extracted_text },
    );
  }

  put({
    slackFileId,
    result,
    createdAt,
  }: PutSlackFileAnalysisCacheInput): Promise<void> {
    this.#database
      .prepare(
        `
          INSERT INTO slack_file_analysis_cache (slack_file_id, extracted_text, created_at)
          VALUES (?, ?, ?)
          ON CONFLICT(slack_file_id) DO UPDATE SET
            extracted_text = excluded.extracted_text,
            created_at = excluded.created_at;
        `,
      )
      .run(
        slackFileId,
        result.kind === "text" ? result.text : null,
        createdAt.toISOString(),
      );
    return Promise.resolve();
  }
}

class SqliteProcessedSlackEventStore implements ProcessedSlackEventStore {
  readonly #database: DatabaseSync;

  constructor(database: DatabaseSync) {
    this.#database = database;
  }

  close(): void {
    this.#database.close();
  }

  deleteProcessedBefore(cutoff: Date): Promise<number> {
    const result = this.#database
      .prepare(
        `
          DELETE FROM processed_slack_events
          WHERE processed_at < ?;
        `,
      )
      .run(cutoff.toISOString());

    return Promise.resolve(toSqliteChangeCount(result.changes));
  }

  rememberIfNew({
    eventId,
    processedAt,
    slackChannelId,
    slackThreadTs,
  }: RememberProcessedSlackEventInput): Promise<boolean> {
    const result = this.#database
      .prepare(
        `
          INSERT OR IGNORE INTO processed_slack_events (
            event_id,
            slack_channel_id,
            slack_thread_ts,
            processed_at
          )
          VALUES (?, ?, ?, ?);
        `,
      )
      .run(eventId, slackChannelId, slackThreadTs, processedAt.toISOString());

    return Promise.resolve(toSqliteChangeCount(result.changes) === 1);
  }
}

function initializeSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS legal_requests (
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

    CREATE TABLE IF NOT EXISTS slack_file_analysis_cache (
      slack_file_id TEXT PRIMARY KEY,
      extracted_text TEXT, -- NULL explicitly records no extractable text.
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS processed_slack_events (
      event_id TEXT PRIMARY KEY,
      slack_channel_id TEXT NOT NULL,
      slack_thread_ts TEXT NOT NULL,
      processed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS slack_file_attachments (
      slack_channel_id TEXT NOT NULL,
      slack_thread_ts TEXT NOT NULL,
      slack_file_id TEXT NOT NULL,
      slack_file_name TEXT NOT NULL,
      slack_file_size INTEGER,
      slack_file_mimetype TEXT,
      asana_attachment_gid TEXT,
      drive_file_id TEXT,
      drive_status TEXT NOT NULL DEFAULT 'pending' CHECK(drive_status IN ('pending', 'skipped', 'failed', 'copied')),
      drive_failure_reason TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending', 'uploaded', 'skipped', 'failed')),
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(slack_channel_id, slack_thread_ts, slack_file_id),
      FOREIGN KEY(slack_channel_id, slack_thread_ts)
        REFERENCES legal_requests(slack_channel_id, slack_thread_ts)
        ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS slack_file_analysis_cache_created_at_idx
      ON slack_file_analysis_cache(created_at);

    CREATE INDEX IF NOT EXISTS processed_slack_events_processed_at_idx
      ON processed_slack_events(processed_at);

    CREATE INDEX IF NOT EXISTS slack_file_attachments_status_idx
      ON slack_file_attachments(status);
  `);
  addColumnIfMissing(database, {
    columnName: "asana_task_gid",
    tableName: "legal_requests",
    typeSql: "TEXT",
  });
  addColumnIfMissing(database, {
    columnName: "asana_followers_ready",
    tableName: "legal_requests",
    typeSql: "INTEGER NOT NULL DEFAULT 0",
  });
  addColumnIfMissing(database, {
    columnName: "drive_type_folder_id",
    tableName: "legal_requests",
    typeSql: "TEXT",
  });
  addColumnIfMissing(database, {
    columnName: "drive_folder_id",
    tableName: "legal_requests",
    typeSql: "TEXT",
  });
  addColumnIfMissing(database, {
    columnName: "drive_document_id",
    tableName: "legal_requests",
    typeSql: "TEXT",
  });
  addColumnIfMissing(database, {
    columnName: "drive_document_ready",
    tableName: "legal_requests",
    typeSql: "INTEGER NOT NULL DEFAULT 0",
  });
  addColumnIfMissing(database, {
    columnName: "drive_permissions_ready",
    tableName: "legal_requests",
    typeSql: "INTEGER NOT NULL DEFAULT 0",
  });
  addColumnIfMissing(database, {
    columnName: "drive_file_id",
    tableName: "slack_file_attachments",
    typeSql: "TEXT",
  });
  addColumnIfMissing(database, {
    columnName: "drive_status",
    tableName: "slack_file_attachments",
    typeSql:
      "TEXT NOT NULL DEFAULT 'pending' CHECK(drive_status IN ('pending', 'skipped', 'failed', 'copied'))",
  });
  addColumnIfMissing(database, {
    columnName: "drive_failure_reason",
    tableName: "slack_file_attachments",
    typeSql: "TEXT",
  });
  database.exec(`
    UPDATE slack_file_attachments
    SET drive_status = 'skipped', drive_failure_reason = failure_reason
    WHERE drive_file_id IS NULL
      AND drive_status = 'pending'
      AND failure_reason IN (
        'External Slack file links cannot be copied to Drive automatically',
        'External Slack file links cannot be copied to Asana automatically'
      );

    UPDATE slack_file_attachments
    SET drive_status = 'copied'
    WHERE drive_file_id IS NOT NULL AND drive_status <> 'copied';
  `);
}

function toLegalRequestRecord(
  row: Record<string, unknown>,
): LegalRequestRecord {
  const parsedRow = legalRequestRowSchema.parse(row);
  const knownDetails = z
    .array(knownDetailSchema)
    .parse(JSON.parse(parsedRow.known_details_json));

  return {
    asanaFollowersReady: fromSqliteBoolean(parsedRow.asana_followers_ready),
    asanaTaskGid: parsedRow.asana_task_gid,
    classification: parsedRow.classification,
    deadline: parsedRow.deadline,
    department: parsedRow.department,
    driveDocumentId: parsedRow.drive_document_id,
    driveDocumentReady: fromSqliteBoolean(parsedRow.drive_document_ready),
    driveFolderId: parsedRow.drive_folder_id,
    drivePermissionsReady: fromSqliteBoolean(parsedRow.drive_permissions_ready),
    driveTypeFolderId: parsedRow.drive_type_folder_id,
    driveAccessReminderRequired: fromSqliteBoolean(
      parsedRow.drive_access_reminder_required,
    ),
    hasDriveLink: fromSqliteBoolean(parsedRow.has_drive_link),
    hasSupportingMaterials: fromSqliteBoolean(
      parsedRow.has_supporting_materials,
    ),
    knownDetails,
    needsSupportingMaterials: fromSqliteBoolean(
      parsedRow.needs_supporting_materials,
    ),
    requestId: formatLegalRequestId(parsedRow.id),
    requestingParty: parsedRow.requesting_party,
    slackChannelId: parsedRow.slack_channel_id,
    slackRequesterUserId: parsedRow.slack_requester_user_id,
    slackThreadTs: parsedRow.slack_thread_ts,
    status: parsedRow.status,
    summary: parsedRow.summary,
  };
}

function toSlackFileAttachmentRecord(
  row: Record<string, unknown>,
): SlackFileAttachmentRecord {
  const parsedRow = slackFileAttachmentRowSchema.parse(row);

  return {
    asana:
      parsedRow.asana_attachment_gid !== null
        ? { status: "uploaded", attachmentGid: parsedRow.asana_attachment_gid }
        : toSlackFileAttachmentNonSuccessState(
            parsedRow.status,
            parsedRow.failure_reason,
          ),
    drive:
      parsedRow.drive_file_id !== null
        ? { status: "copied", fileId: parsedRow.drive_file_id }
        : toSlackFileAttachmentNonSuccessState(
            parsedRow.drive_status,
            parsedRow.drive_failure_reason,
          ),
    slackChannelId: parsedRow.slack_channel_id,
    slackFileId: parsedRow.slack_file_id,
    slackFileMimetype: parsedRow.slack_file_mimetype,
    slackFileName: parsedRow.slack_file_name,
    slackFileSize: parsedRow.slack_file_size,
    slackThreadTs: parsedRow.slack_thread_ts,
  };
}

function toSlackFileAttachmentNonSuccessState(
  status: string,
  reason: string | null,
): SlackFileAttachmentNonSuccessState {
  if ((status === "skipped" || status === "failed") && reason !== null) {
    return { status, reason };
  }

  return { status: "pending" };
}

function uniqueSlackFiles(files: SlackFileMetadata[]): SlackFileMetadata[] {
  const filesById = new Map<string, SlackFileMetadata>();

  for (const file of files) {
    if (!filesById.has(file.id)) {
      filesById.set(file.id, file);
    }
  }

  return [...filesById.values()];
}

function formatLegalRequestId(id: number): string {
  return `LEGAL-${id.toString().padStart(6, "0")}`;
}

function toSqliteBoolean(value: boolean): number {
  return value ? 1 : 0;
}

function fromSqliteBoolean(value: number): boolean {
  return value === 1;
}

function toSqliteChangeCount(value: number | bigint): number {
  if (typeof value === "number") {
    return value;
  }

  return Number(value);
}

function addColumnIfMissing(
  database: DatabaseSync,
  {
    columnName,
    tableName,
    typeSql,
  }: { columnName: string; tableName: string; typeSql: string },
): void {
  if (hasColumn(database, { columnName, tableName })) {
    return;
  }

  database.exec(
    `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${typeSql};`,
  );
}

function hasColumn(
  database: DatabaseSync,
  { columnName, tableName }: { columnName: string; tableName: string },
): boolean {
  const columns = database.prepare(`PRAGMA table_info(${tableName});`).all();

  return columns.some((column) => {
    const parsedColumn = z.object({ name: z.string() }).safeParse(column);

    return parsedColumn.success && parsedColumn.data.name === columnName;
  });
}
