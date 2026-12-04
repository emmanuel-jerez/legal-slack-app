import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "@slack/bolt";
import type { GenericMessageEvent, MessageEvent } from "@slack/types";
import { readFile } from "node:fs/promises";
import { utils, write, type BookType, type WorkBook } from "xlsx";

import { createAsanaTaskCreator } from "../src/asana.js";
import type {
  AsanaTaskCreator,
  CreateAsanaTaskInput,
  UploadAsanaAttachmentInput,
} from "../src/asana.js";
import { createDriveWorkspaceCreator } from "../src/drive.js";
import type {
  CreateDriveWorkspaceInput,
  DriveWorkspaceCreator,
  UploadDriveFileInput,
} from "../src/drive.js";
import { intakeFallbackText } from "../src/intake.js";
import type {
  IntakeAnalysis,
  IntakeAnalysisAttachment,
  IntakeAnalyzer,
  IntakeResponseMetadata,
  SlackThreadMessage,
} from "../src/intake.js";
import {
  createSlackDirectMessageIntakeHandler,
  fetchSlackThreadMessages,
  handleSlackDirectMessageIntake,
  loadSlackAttachmentsForAnalysis,
} from "../src/slack.js";
import { createSlackFileDownloader } from "../src/slack-files.js";
import type {
  DownloadedSlackFile,
  SlackFileDownloader,
  SlackFileDownloadSource,
} from "../src/slack-files.js";
import { createSqliteSlackFileAnalysisCache } from "../src/storage.js";
import type {
  SlackFileAnalysisCache,
  LegalRequestRecord,
  LegalRequestStore,
  ProcessedSlackEventStore,
  RememberProcessedSlackEventInput,
  SlackFileAttachmentRecord,
  SlackFileAttachmentKey,
  SlackThreadKey,
  UpsertLegalRequestInput,
} from "../src/storage.js";

type CapturedSlackReply = {
  text: string;
  thread_ts: string;
};

type CapturedLog = {
  message: string;
  metadata?: Record<string, unknown>;
};

type HarnessThreadMessageSource = {
  app_id?: string;
  attachments?: unknown[];
  bot_id?: string;
  files?: unknown[];
  text?: string;
  ts?: string;
  user?: string;
};

const analysisCaches: SlackFileAnalysisCache[] = [];

afterEach((): void => {
  for (const cache of analysisCaches.splice(0)) {
    cache.close();
  }
});

function createAnalysisCache(): SlackFileAnalysisCache {
  const cache = createSqliteSlackFileAnalysisCache(":memory:");
  analysisCaches.push(cache);
  return cache;
}

type IntakeHarness = {
  analysisCache: SlackFileAnalysisCache;
  analyzer: IntakeAnalyzer;
  analyzedAttachments: IntakeAnalysisAttachment[][];
  analyzedThreads: SlackThreadMessage[][];
  asanaNoteUpdates: CreateAsanaTaskInput[];
  asanaAttachmentUploads: UploadAsanaAttachmentInput[];
  asanaTaskCreator: AsanaTaskCreator;
  asanaTasks: CreateAsanaTaskInput[];
  downloadedSlackFiles: SlackFileDownloadSource[];
  driveFileUploads: UploadDriveFileInput[];
  driveWorkspaceCreator: DriveWorkspaceCreator;
  driveWorkspaces: CreateDriveWorkspaceInput[];
  getSlackRequesterName: (options: {
    userId: string;
  }) => Promise<string | null>;
  getThreadMessages: (options: {
    channel: string;
    threadTs: string;
  }) => Promise<HarnessThreadMessageSource[]>;
  logger: {
    error(message: string, metadata?: Record<string, unknown>): void;
    info(message: string, metadata?: Record<string, unknown>): void;
  };
  logs: CapturedLog[];
  replies: CapturedSlackReply[];
  savedAsanaTaskGids: string[];
  savedSlackFileAttachments: SlackFileAttachmentRecord[];
  postedReplies: CapturedSlackReply[];
  updatedReplies: { text: string; ts: string }[];
  postThreadReply: (
    message: CapturedSlackReply,
  ) => Promise<{ ts: string | null }>;
  updateThreadReply: (message: { text: string; ts: string }) => Promise<void>;
  slackFileDownloader: SlackFileDownloader;
  storedRequests: UpsertLegalRequestInput[];
  store: LegalRequestStore;
};

const needsDeadlineAnalysis: IntakeAnalysis = {
  classification: "Contract Review",
  deadline: null,
  department: "Marketing",
  driveAccessReminderRequired: false,
  followUpQuestions: [],
  hasDriveLink: false,
  hasSupportingMaterials: false,
  knownDetails: [],
  needsSupportingMaterials: false,
  requestingParty: "Jamie",
  status: "needs_more_info",
  summary: "Review a contract.",
};

const completeContractAnalysis: IntakeAnalysis = {
  ...needsDeadlineAnalysis,
  deadline: "Friday",
  hasSupportingMaterials: true,
  status: "complete",
};

function createProcessedSlackEventStore(): ProcessedSlackEventStore {
  const eventIds = new Set<string>();

  return {
    close(): void {
      return;
    },
    deleteProcessedBefore(): Promise<number> {
      return Promise.resolve(0);
    },
    rememberIfNew(input: RememberProcessedSlackEventInput): Promise<boolean> {
      if (eventIds.has(input.eventId)) {
        return Promise.resolve(false);
      }

      eventIds.add(input.eventId);

      return Promise.resolve(true);
    },
  };
}

function createIntakeHarness(
  options: {
    analysis?: IntakeAnalysis;
    responseMetadata?: IntakeResponseMetadata;
    asanaAttachmentUploadFails?: boolean;
    asanaCreateFails?: boolean;
    asanaTaskGid?: string | null;
    asanaUpdateFails?: boolean;
    driveDocumentReady?: boolean;
    driveCreateFails?: boolean;
    driveDocumentId?: string | null;
    driveFolderId?: string | null;
    drivePermissionsReady?: boolean;
    driveTypeFolderId?: string | null;
    slackRequesterName?: string | null;
    threadMessages?: HarnessThreadMessageSource[];
  } = {},
): IntakeHarness {
  const logs: CapturedLog[] = [];
  const replies: CapturedSlackReply[] = [];
  const postedReplies: CapturedSlackReply[] = [];
  const updatedReplies: { text: string; ts: string }[] = [];
  const asanaNoteUpdates: CreateAsanaTaskInput[] = [];
  const asanaAttachmentUploads: UploadAsanaAttachmentInput[] = [];
  const asanaTasks: CreateAsanaTaskInput[] = [];
  const downloadedSlackFiles: SlackFileDownloadSource[] = [];
  const driveFileUploads: UploadDriveFileInput[] = [];
  const driveWorkspaces: CreateDriveWorkspaceInput[] = [];
  const savedAsanaTaskGids: string[] = [];
  const savedSlackFileAttachments: SlackFileAttachmentRecord[] = [];
  const storedRequests: UpsertLegalRequestInput[] = [];
  let currentAnalysis = options.analysis ?? needsDeadlineAnalysis;
  const analyzedAttachments: IntakeAnalysisAttachment[][] = [];
  const analyzedThreads: SlackThreadMessage[][] = [];
  let asanaTaskGid = options.asanaTaskGid ?? null;
  let asanaFollowersReady = false;
  let driveDocumentId = options.driveDocumentId ?? null;
  let driveDocumentReady = options.driveDocumentReady ?? false;
  let driveFolderId = options.driveFolderId ?? null;
  let drivePermissionsReady = options.drivePermissionsReady ?? false;
  let driveTypeFolderId = options.driveTypeFolderId ?? null;
  const threadMessages = options.threadMessages ?? [
    {
      text: "Can Legal review this?",
      ts: "1710000000.000000",
      user: "U123",
    },
  ];

  function buildRecord({
    slackChannelId,
    slackRequesterUserId,
    slackThreadTs,
  }: SlackThreadKey & { slackRequesterUserId: string }): LegalRequestRecord {
    return {
      asanaFollowersReady,
      asanaTaskGid,
      classification: currentAnalysis.classification,
      deadline: currentAnalysis.deadline,
      department: currentAnalysis.department,
      driveDocumentId,
      driveDocumentReady,
      driveFolderId,
      drivePermissionsReady,
      driveTypeFolderId,
      driveAccessReminderRequired: currentAnalysis.driveAccessReminderRequired,
      hasDriveLink: currentAnalysis.hasDriveLink,
      hasSupportingMaterials: currentAnalysis.hasSupportingMaterials,
      knownDetails: currentAnalysis.knownDetails,
      needsSupportingMaterials: currentAnalysis.needsSupportingMaterials,
      requestId: "LEGAL-000001",
      requestingParty: currentAnalysis.requestingParty,
      slackChannelId,
      slackRequesterUserId,
      slackThreadTs,
      status: currentAnalysis.status,
      summary: currentAnalysis.summary,
    };
  }

  return {
    analysisCache: createAnalysisCache(),
    analyzer: {
      analyze({ attachments, threadMessages, onResponse }) {
        if (options.responseMetadata !== undefined)
          onResponse?.(options.responseMetadata);
        analyzedAttachments.push(attachments ?? []);
        analyzedThreads.push(threadMessages);

        return Promise.resolve(currentAnalysis);
      },
    },
    analyzedAttachments,
    analyzedThreads,
    asanaNoteUpdates,
    asanaTaskCreator: {
      addFollower() {
        asanaFollowersReady = true;

        return Promise.resolve();
      },
      ensureTask(input: CreateAsanaTaskInput) {
        asanaTasks.push(input);

        if (options.asanaCreateFails === true) {
          return Promise.reject(new Error("Asana create failed"));
        }

        return Promise.resolve({ gid: "1201234567890" });
      },
      updateTaskNotes(input: CreateAsanaTaskInput) {
        asanaNoteUpdates.push(input);

        if (options.asanaUpdateFails === true) {
          return Promise.reject(new Error("Asana update failed"));
        }

        return Promise.resolve();
      },
      uploadAttachment(input: UploadAsanaAttachmentInput) {
        asanaAttachmentUploads.push(input);

        if (options.asanaAttachmentUploadFails === true) {
          return Promise.reject(new Error("Asana attachment upload failed"));
        }

        return Promise.resolve({ gid: "attachment-123" });
      },
    },
    asanaAttachmentUploads,
    asanaTasks,
    downloadedSlackFiles,
    driveFileUploads,
    driveWorkspaceCreator: {
      createWorkspace(input: CreateDriveWorkspaceInput) {
        driveWorkspaces.push(input);

        if (options.driveCreateFails === true) {
          return Promise.reject(new Error("Drive create failed"));
        }

        return Promise.resolve({
          documentId: "document-123",
          folderId: "folder-123",
          request: {
            ...input.request,
            driveDocumentId: "document-123",
            driveDocumentReady: true,
            driveFolderId: "folder-123",
            drivePermissionsReady: true,
            driveTypeFolderId: "type-folder-123",
          },
        });
      },
      uploadFile(input: UploadDriveFileInput) {
        driveFileUploads.push(input);

        return Promise.resolve({ id: "drive-file-123" });
      },
    },
    driveWorkspaces,
    getSlackRequesterName() {
      return Promise.resolve(options.slackRequesterName ?? null);
    },
    getThreadMessages: () => {
      return Promise.resolve(threadMessages);
    },
    logger: {
      error(message: string, metadata?: Record<string, unknown>): void {
        if (metadata === undefined) {
          logs.push({ message });
          return;
        }

        logs.push({ message, metadata });
      },
      info(message: string, metadata?: Record<string, unknown>): void {
        if (metadata === undefined) {
          logs.push({ message });
          return;
        }

        logs.push({ message, metadata });
      },
    },
    logs,
    replies,
    savedAsanaTaskGids,
    savedSlackFileAttachments,
    postedReplies,
    updatedReplies,
    postThreadReply(
      message: CapturedSlackReply,
    ): Promise<{ ts: string | null }> {
      replies.push(message);
      postedReplies.push(message);
      return Promise.resolve({ ts: replies.length.toString() });
    },
    updateThreadReply(message: { text: string; ts: string }): Promise<void> {
      const index = Number(message.ts) - 1;
      const previous = replies[index];
      if (previous === undefined) throw new Error("Unknown Slack message");
      replies[index] = { ...previous, text: message.text };
      updatedReplies.push(message);
      return Promise.resolve();
    },
    slackFileDownloader: {
      downloadFile(
        input: SlackFileDownloadSource,
      ): Promise<DownloadedSlackFile> {
        downloadedSlackFiles.push(input);

        return Promise.resolve({
          content: new Blob(["contract-content"], {
            type: input.fileName.endsWith(".pdf") ? "application/pdf" : "",
          }),
          contentType: input.fileName.endsWith(".pdf")
            ? "application/pdf"
            : null,
          fileName: input.fileName,
          fileSizeBytes: input.fileSizeBytes,
        });
      },
    },
    storedRequests,
    store: {
      close(): void {
        return;
      },
      listSlackFileAttachments(): Promise<SlackFileAttachmentRecord[]> {
        return Promise.resolve(savedSlackFileAttachments);
      },
      markAsanaFollowersReady({
        slackChannelId,
        slackThreadTs,
      }: SlackThreadKey): Promise<LegalRequestRecord> {
        asanaFollowersReady = true;

        return Promise.resolve(
          buildRecord({
            slackChannelId,
            slackRequesterUserId: "U123",
            slackThreadTs,
          }),
        );
      },
      markDriveDocumentReady({
        slackChannelId,
        slackThreadTs,
      }: SlackThreadKey): Promise<LegalRequestRecord> {
        driveDocumentReady = true;

        return Promise.resolve(
          buildRecord({
            slackChannelId,
            slackRequesterUserId: "U123",
            slackThreadTs,
          }),
        );
      },
      markDrivePermissionsReady({
        slackChannelId,
        slackThreadTs,
      }: SlackThreadKey): Promise<LegalRequestRecord> {
        drivePermissionsReady = true;

        return Promise.resolve(
          buildRecord({
            slackChannelId,
            slackRequesterUserId: "U123",
            slackThreadTs,
          }),
        );
      },
      markSlackFileAttachmentFailedForAsana({
        failureReason,
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }: SlackFileAttachmentKey & {
        failureReason: string;
      }): Promise<SlackFileAttachmentRecord> {
        const record = savedSlackFileAttachments.find(
          (attachment) =>
            attachment.slackChannelId === slackChannelId &&
            attachment.slackThreadTs === slackThreadTs &&
            attachment.slackFileId === slackFileId,
        );

        if (record === undefined) {
          return Promise.reject(new Error("Missing Slack file attachment"));
        }

        record.asana = { status: "failed", reason: failureReason };

        return Promise.resolve(record);
      },
      markSlackFileAttachmentFailedForDrive({
        failureReason,
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }: SlackFileAttachmentKey & {
        failureReason: string;
      }): Promise<SlackFileAttachmentRecord> {
        const record = savedSlackFileAttachments.find(
          (attachment) =>
            attachment.slackChannelId === slackChannelId &&
            attachment.slackThreadTs === slackThreadTs &&
            attachment.slackFileId === slackFileId,
        );

        if (record === undefined) {
          return Promise.reject(new Error("Missing Slack file attachment"));
        }

        record.drive = { status: "failed", reason: failureReason };

        return Promise.resolve(record);
      },
      markSlackFileAttachmentSkippedForAsana({
        failureReason,
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }: SlackFileAttachmentKey & {
        failureReason: string;
      }): Promise<SlackFileAttachmentRecord> {
        const record = savedSlackFileAttachments.find(
          (attachment) =>
            attachment.slackChannelId === slackChannelId &&
            attachment.slackThreadTs === slackThreadTs &&
            attachment.slackFileId === slackFileId,
        );

        if (record === undefined) {
          return Promise.reject(new Error("Missing Slack file attachment"));
        }

        record.asana = { status: "skipped", reason: failureReason };

        return Promise.resolve(record);
      },
      markSlackFileAttachmentSkippedForDrive({
        failureReason,
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }: SlackFileAttachmentKey & {
        failureReason: string;
      }): Promise<SlackFileAttachmentRecord> {
        const record = savedSlackFileAttachments.find(
          (attachment) =>
            attachment.slackChannelId === slackChannelId &&
            attachment.slackThreadTs === slackThreadTs &&
            attachment.slackFileId === slackFileId,
        );

        if (record === undefined) {
          return Promise.reject(new Error("Missing Slack file attachment"));
        }

        record.drive = { status: "skipped", reason: failureReason };

        return Promise.resolve(record);
      },
      markSlackFileAttachmentUploadedToAsana({
        asanaAttachmentGid,
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }: SlackFileAttachmentKey & {
        asanaAttachmentGid: string;
      }): Promise<SlackFileAttachmentRecord> {
        const record = savedSlackFileAttachments.find(
          (attachment) =>
            attachment.slackChannelId === slackChannelId &&
            attachment.slackThreadTs === slackThreadTs &&
            attachment.slackFileId === slackFileId,
        );

        if (record === undefined) {
          return Promise.reject(new Error("Missing Slack file attachment"));
        }

        record.asana = {
          status: "uploaded",
          attachmentGid: asanaAttachmentGid,
        };

        return Promise.resolve(record);
      },
      markSlackFileAttachmentCopiedToDrive({
        driveFileId,
        slackChannelId,
        slackFileId,
        slackThreadTs,
      }: SlackFileAttachmentKey & {
        driveFileId: string;
      }): Promise<SlackFileAttachmentRecord> {
        const record = savedSlackFileAttachments.find(
          (attachment) =>
            attachment.slackChannelId === slackChannelId &&
            attachment.slackThreadTs === slackThreadTs &&
            attachment.slackFileId === slackFileId,
        );

        if (record === undefined) {
          return Promise.reject(new Error("Missing Slack file attachment"));
        }

        record.drive = { status: "copied", fileId: driveFileId };

        return Promise.resolve(record);
      },
      saveAsanaTaskGid({
        asanaTaskGid: savedAsanaTaskGid,
        slackChannelId,
        slackThreadTs,
      }: SlackThreadKey & {
        asanaTaskGid: string;
      }): Promise<LegalRequestRecord> {
        asanaTaskGid = savedAsanaTaskGid;
        savedAsanaTaskGids.push(savedAsanaTaskGid);

        return Promise.resolve(
          buildRecord({
            slackChannelId,
            slackRequesterUserId: "U123",
            slackThreadTs,
          }),
        );
      },
      saveDriveDocumentId({
        driveDocumentId: savedDriveDocumentId,
        slackChannelId,
        slackThreadTs,
      }: SlackThreadKey & {
        driveDocumentId: string;
      }): Promise<LegalRequestRecord> {
        driveDocumentId = savedDriveDocumentId;

        return Promise.resolve(
          buildRecord({
            slackChannelId,
            slackRequesterUserId: "U123",
            slackThreadTs,
          }),
        );
      },
      saveDriveRequestFolderId({
        driveFolderId: savedDriveFolderId,
        slackChannelId,
        slackThreadTs,
      }: SlackThreadKey & {
        driveFolderId: string;
      }): Promise<LegalRequestRecord> {
        driveFolderId = savedDriveFolderId;

        return Promise.resolve(
          buildRecord({
            slackChannelId,
            slackRequesterUserId: "U123",
            slackThreadTs,
          }),
        );
      },
      saveDriveTypeFolderId({
        driveTypeFolderId: savedDriveTypeFolderId,
        slackChannelId,
        slackThreadTs,
      }: SlackThreadKey & {
        driveTypeFolderId: string;
      }): Promise<LegalRequestRecord> {
        driveTypeFolderId = savedDriveTypeFolderId;

        return Promise.resolve(
          buildRecord({
            slackChannelId,
            slackRequesterUserId: "U123",
            slackThreadTs,
          }),
        );
      },
      upsertFromIntakeAnalysis(
        input: UpsertLegalRequestInput,
      ): Promise<LegalRequestRecord> {
        storedRequests.push(input);
        currentAnalysis = input.analysis;

        return Promise.resolve(buildRecord(input));
      },
      upsertPendingSlackFileAttachments({
        files,
        slackChannelId,
        slackThreadTs,
      }): Promise<SlackFileAttachmentRecord[]> {
        for (const file of files) {
          const existingRecord = savedSlackFileAttachments.find(
            (attachment) =>
              attachment.slackChannelId === slackChannelId &&
              attachment.slackThreadTs === slackThreadTs &&
              attachment.slackFileId === file.id,
          );

          if (existingRecord === undefined) {
            savedSlackFileAttachments.push({
              asana: { status: "pending" },
              drive: { status: "pending" },
              slackChannelId,
              slackFileId: file.id,
              slackFileMimetype: file.mimetype,
              slackFileName: file.name,
              slackFileSize: file.size,
              slackThreadTs,
            });
            continue;
          }

          existingRecord.slackFileMimetype = file.mimetype;
          existingRecord.slackFileName = file.name;
          existingRecord.slackFileSize = file.size;
        }

        return Promise.resolve(savedSlackFileAttachments);
      },
    },
  };
}

function createDirectMessage(
  options: {
    channel?: string;
    channelType?: "channel" | "im";
    threadTs?: string;
    ts?: string;
  } = {},
): GenericMessageEvent {
  const ts = options.ts ?? "1710000000.000000";

  return {
    channel: options.channel ?? "D123",
    channel_type: options.channelType ?? "im",
    event_ts: ts,
    subtype: undefined,
    text: "Can Legal review this?",
    ts,
    type: "message",
    user: "U123",
    ...(options.threadTs === undefined ? {} : { thread_ts: options.threadTs }),
  };
}

function createSlackFileThreadMessages(): HarnessThreadMessageSource[] {
  return createSlackFileThreadMessagesForFile({
    id: "F123",
    mimetype: "application/pdf",
    name: "vendor-contract.pdf",
    size: 123_456,
    title: "Vendor Contract",
  });
}

function createSlackFileThreadMessagesForFile({
  id,
  mimetype,
  name,
  size,
  title,
}: {
  id: string;
  mimetype: string;
  name: string;
  size: number;
  title: string;
}): HarnessThreadMessageSource[] {
  return [
    {
      files: [
        {
          id,
          mimetype,
          name,
          size,
          title,
          url_private: `https://files.slack.com/files-pri/T123-${id}/${name}`,
          url_private_download: `https://files.slack.com/files-pri/T123-${id}/download/${name}`,
        },
      ],
      text: "Please review this vendor agreement.",
      ts: "1710000000.000000",
      user: "U123",
    },
  ];
}

function createQueuedIntakeHarness(harness: IntakeHarness): {
  send(eventId: string, message?: MessageEvent): Promise<void>;
} {
  const handle = createSlackDirectMessageIntakeHandler();
  const processedEvents = createProcessedSlackEventStore();

  return {
    send(eventId, message = createDirectMessage()) {
      return handle({
        ...harness,
        body: { event_id: eventId },
        message,
        processedEvents,
      });
    },
  };
}

function writeSpreadsheetFixture(
  workbook: WorkBook,
  bookType: BookType,
): Buffer {
  const document: unknown = write(workbook, { bookType, type: "buffer" });

  if (!Buffer.isBuffer(document)) {
    throw new Error("Expected a spreadsheet buffer");
  }

  return document;
}

async function loadAnalysisAttachmentFixture({
  document,
  mimetype,
  name,
}: {
  document: Buffer;
  mimetype: string;
  name: string;
}): Promise<IntakeAnalysisAttachment[]> {
  const resources = await loadSlackAttachmentsForAnalysis({
    analysisCache: createAnalysisCache(),
    logger: { error: vi.fn(), info: vi.fn() },
    slackFileDownloader: {
      downloadFile(input): Promise<DownloadedSlackFile> {
        return Promise.resolve({
          content: new Blob([document], { type: mimetype }),
          contentType: mimetype,
          fileName: input.fileName,
          fileSizeBytes: document.length,
        });
      },
    },
    slackFiles: [
      {
        id: "FLimits",
        isExternal: false,
        mimetype,
        name,
        size: document.length,
        title: "Vendor Details",
        urlPrivate: "https://files.slack.com/files-pri/T123-FLimits/download",
        urlPrivateDownload: null,
      },
    ],
    threadTs: "1710000000.000000",
  });

  return resources.map((resource) => resource.attachment);
}

describe("Slack attachment extraction cache", () => {
  it.each(["download", "extraction"])(
    "retries after a %s failure without caching the error",
    async (failure) => {
      const document = await readFile(
        new URL("./fixtures/minimal-contract.docx", import.meta.url),
      );
      const mimetype =
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      const harness = createIntakeHarness({
        threadMessages: createSlackFileThreadMessagesForFile({
          id: "FFailure",
          mimetype,
          name: "contract.docx",
          size: document.length,
          title: "Contract",
        }),
      });
      let attempts = 0;
      harness.slackFileDownloader = {
        downloadFile(input): Promise<DownloadedSlackFile> {
          attempts += 1;
          if (attempts === 1 && failure === "download")
            throw new Error("Download unavailable");
          return Promise.resolve({
            content: new Blob([
              attempts === 1 ? Buffer.from("invalid docx") : document,
            ]),
            contentType: mimetype,
            fileName: input.fileName,
            fileSizeBytes: document.length,
          });
        },
      };
      const queued = createQueuedIntakeHarness(harness);
      await queued.send("first");
      expect(await harness.analysisCache.get("FFailure")).toBeNull();
      await queued.send("second");
      expect(attempts).toBe(2);
      expect(harness.analyzedAttachments).toEqual([
        [],
        [
          {
            kind: "text",
            title: "Contract",
            text: "Vendor: Café Legal\n\nDeadline: Friday",
          },
        ],
      ]);
    },
  );

  it.each([
    "get",
    "put",
    "deleteCreatedBefore",
  ] satisfies (keyof SlackFileAnalysisCache)[])(
    "continues intake after cache %s failure without logging Legal content",
    async (operation) => {
      const harness = createIntakeHarness({
        threadMessages: createSlackFileThreadMessagesForFile({
          id: "FCacheError",
          mimetype: "text/plain",
          name: "details.txt",
          size: 16,
          title: "Details",
        }),
      });
      vi.spyOn(harness.analysisCache, operation).mockRejectedValue(
        new Error("CONFIDENTIAL LEGAL CONTENT"),
      );
      await createQueuedIntakeHarness(harness).send("cache-error");
      expect(harness.downloadedSlackFiles).toHaveLength(1);
      expect(harness.analyzedAttachments).toEqual([
        [{ kind: "text", title: "Details", text: "contract-content" }],
      ]);
      const expectedMessage =
        operation === "get"
          ? "Failed to read Slack file analysis cache"
          : operation === "put"
            ? "Failed to write Slack file analysis cache"
            : "Failed to clean up Slack file analysis cache";
      expect(harness.logs.some((log) => log.message === expectedMessage)).toBe(
        true,
      );
      expect(JSON.stringify(harness.logs)).not.toContain(
        "CONFIDENTIAL LEGAL CONTENT",
      );
    },
  );

  it("downloads original bytes for Drive and Asana handoff after analyzing cached text", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "FHandoff",
        mimetype: "text/plain",
        name: "details.txt",
        size: 16,
        title: "Details",
      }),
    });
    await harness.analysisCache.put({
      slackFileId: "FHandoff",
      result: { kind: "text", text: "Cached analysis text" },
      createdAt: new Date(),
    });
    await createQueuedIntakeHarness(harness).send("handoff");
    expect(harness.analyzedAttachments).toEqual([
      [{ kind: "text", title: "Details", text: "Cached analysis text" }],
    ]);
    // Each existing copy loop fetches bytes on demand when this pass had no download.
    expect(harness.downloadedSlackFiles).toHaveLength(2);
    expect(harness.driveFileUploads).toHaveLength(1);
    expect(harness.asanaAttachmentUploads).toHaveLength(1);
    expect(await harness.driveFileUploads.at(0)?.content.text()).toBe(
      "contract-content",
    );
    expect(await harness.asanaAttachmentUploads.at(0)?.content.text()).toBe(
      "contract-content",
    );
    expect(harness.savedSlackFileAttachments.at(0)).toMatchObject({
      asana: { status: "uploaded", attachmentGid: "attachment-123" },
      drive: { status: "copied", fileId: "drive-file-123" },
    });
  });

  it.each([
    { name: "contract.pdf", mimetype: "application/pdf", kind: "document" },
    { name: "screenshot.png", mimetype: "image/png", kind: "image" },
  ])(
    "downloads $name inline every pass without storing it in the extraction cache",
    async ({ name, mimetype, kind }) => {
      const harness = createIntakeHarness({
        threadMessages: createSlackFileThreadMessagesForFile({
          id: "FBinary",
          name,
          mimetype,
          size: 16,
          title: "Binary",
        }),
      });
      const queued = createQueuedIntakeHarness(harness);
      await queued.send("first");
      await queued.send("second");
      expect(harness.downloadedSlackFiles).toHaveLength(2);
      expect(harness.analyzedAttachments).toEqual([
        [
          {
            kind,
            title: "Binary",
            mediaType: mimetype,
            dataBase64: "Y29udHJhY3QtY29udGVudA==",
          },
        ],
        [
          {
            kind,
            title: "Binary",
            mediaType: mimetype,
            dataBase64: "Y29udHJhY3QtY29udGVudA==",
          },
        ],
      ]);
      expect(await harness.analysisCache.get("FBinary")).toBeNull();
    },
  );

  it("cleans cache entries older than seven days alongside event deduplication", async () => {
    const harness = createIntakeHarness();
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1_000;
    await harness.analysisCache.put({
      slackFileId: "old",
      result: { kind: "no_text" },
      createdAt: new Date(cutoff - 1_000),
    });
    await harness.analysisCache.put({
      slackFileId: "recent",
      result: { kind: "text", text: "Keep" },
      createdAt: new Date(),
    });
    await createQueuedIntakeHarness(harness).send("cleanup");
    expect(await harness.analysisCache.get("old")).toBeNull();
    expect(await harness.analysisCache.get("recent")).toEqual({
      kind: "text",
      text: "Keep",
    });
  });

  it("remembers no extractable text so later passes neither download nor send it", async () => {
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "FEmpty",
        mimetype: "text/plain",
        name: "empty.txt",
        size: 3,
        title: "Empty",
      }),
    });
    const download = vi.fn(
      (input: SlackFileDownloadSource): Promise<DownloadedSlackFile> =>
        Promise.resolve({
          content: new Blob([" \r\n"]),
          contentType: "text/plain",
          fileName: input.fileName,
          fileSizeBytes: 3,
        }),
    );
    harness.slackFileDownloader = { downloadFile: download };
    const queued = createQueuedIntakeHarness(harness);
    await queued.send("first");
    await queued.send("second");
    expect(download).toHaveBeenCalledTimes(1);
    expect(harness.analyzedAttachments).toEqual([[], []]);
    expect(
      harness.logs.filter(
        (log) => log.message === "Skipped Slack file for intake analysis",
      ),
    ).toEqual([
      {
        message: "Skipped Slack file for intake analysis",
        metadata: {
          file_name: "empty.txt",
          reason: "Slack file did not contain extractable intake text",
          slack_file_id: "FEmpty",
          thread_ts: "1710000000.000000",
        },
      },
      {
        message: "Skipped Slack file for intake analysis",
        metadata: {
          file_name: "empty.txt",
          reason: "Slack file did not contain extractable intake text",
          slack_file_id: "FEmpty",
          thread_ts: "1710000000.000000",
        },
      },
    ]);
  });

  it.each([
    {
      name: "details.txt",
      mimetype: "text/plain",
      expectedText: "Vendor: Café Legal\nDeadline: Friday",
    },
    {
      name: "details.docx",
      mimetype:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      expectedText: "Vendor: Café Legal\n\nDeadline: Friday",
    },
    {
      name: "details.xlsx",
      mimetype:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      expectedText: "Sheet: Details\nVendor,Deadline\nCafé Legal,Friday",
    },
  ])(
    "reuses extracted $name text on the next intake pass without downloading",
    async ({ name, mimetype, expectedText }) => {
      let document: Buffer;
      if (name.endsWith(".docx")) {
        document = await readFile(
          new URL("./fixtures/minimal-contract.docx", import.meta.url),
        );
      } else if (name.endsWith(".xlsx")) {
        const workbook = utils.book_new();
        utils.book_append_sheet(
          workbook,
          utils.aoa_to_sheet([
            ["Vendor", "Deadline"],
            ["Café Legal", "Friday"],
          ]),
          "Details",
        );
        document = writeSpreadsheetFixture(workbook, "xlsx");
      } else {
        document = Buffer.from("  Vendor: Café Legal\r\nDeadline: Friday\r\n");
      }
      const harness = createIntakeHarness({
        threadMessages: createSlackFileThreadMessagesForFile({
          id: "FText",
          mimetype,
          name,
          size: document.length,
          title: "Details",
        }),
      });
      harness.slackFileDownloader = {
        downloadFile(input): Promise<DownloadedSlackFile> {
          harness.downloadedSlackFiles.push(input);
          return Promise.resolve({
            content: new Blob([document]),
            contentType: mimetype,
            fileName: input.fileName,
            fileSizeBytes: document.length,
          });
        },
      };
      const queued = createQueuedIntakeHarness(harness);
      await queued.send("first");
      await queued.send("second");
      expect(harness.downloadedSlackFiles).toHaveLength(1);
      expect(harness.analyzedAttachments).toEqual([
        [{ kind: "text", title: "Details", text: expectedText }],
        [{ kind: "text", title: "Details", text: expectedText }],
      ]);
      expect(harness.logs).toContainEqual({
        message: "Loaded Slack file from cache for intake analysis",
        metadata: {
          file_name: name,
          slack_file_id: "FText",
          thread_ts: "1710000000.000000",
        },
      });
    },
  );
});

describe("loadSlackAttachmentsForAnalysis", () => {
  it("marks delimited-text .xls sheets with more than 5,000 rows as truncated", async () => {
    const rows = [
      "early-row\t",
      ...Array.from({ length: 4_998 }, () => "x\t"),
      "\t0",
      "beyond-row-limit\t",
    ];
    const [attachment] = await loadAnalysisAttachmentFixture({
      document: Buffer.from(rows.join("\n")),
      mimetype: "application/vnd.ms-excel",
      name: "vendor-details.xls",
    });

    if (attachment?.kind !== "text") {
      throw new Error("Expected a text attachment");
    }

    expect(attachment.text).toContain("early-row,");
    expect(attachment.text).not.toContain("beyond-row-limit");
    expect(
      attachment.text.endsWith(
        ",0\n\n[Attachment text truncated for intake analysis.]",
      ),
    ).toBe(true);
  });

  it.each(["xlsx", "biff8"] satisfies BookType[])(
    "does not mark short %s sheets with oversized declared ranges as truncated",
    async (bookType) => {
      const workbook = utils.book_new();
      const worksheet = utils.aoa_to_sheet([["Vendor"], ["Ready"]]);
      worksheet["!ref"] = "A1:A10000";
      utils.book_append_sheet(workbook, worksheet, "Details");

      expect(
        await loadAnalysisAttachmentFixture({
          document: writeSpreadsheetFixture(workbook, bookType),
          mimetype:
            bookType === "xlsx"
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : "application/vnd.ms-excel",
          name:
            bookType === "xlsx" ? "vendor-details.xlsx" : "vendor-details.xls",
        }),
      ).toEqual([
        {
          kind: "text",
          text: "Sheet: Details\nVendor\nReady",
          title: "Vendor Details",
        },
      ]);
    },
  );

  it.each(["xlsx", "biff8", "biff5"] satisfies BookType[])(
    "preserves small %s spreadsheet text, dates, quoting, and blank-row skipping",
    async (bookType) => {
      const workbook = utils.book_new();
      utils.book_append_sheet(
        workbook,
        utils.aoa_to_sheet([
          ["Vendor", "Deadline", "Amount"],
          [],
          ["Acme, Inc.", new Date(2026, 0, 2), 10_000],
        ]),
        "Details",
      );
      utils.book_append_sheet(
        workbook,
        utils.aoa_to_sheet([["Status"], ["Ready"]]),
        "Approval",
      );

      expect(
        await loadAnalysisAttachmentFixture({
          document: writeSpreadsheetFixture(workbook, bookType),
          mimetype:
            bookType === "xlsx"
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : "application/vnd.ms-excel",
          name:
            bookType === "xlsx" ? "vendor-details.xlsx" : "vendor-details.xls",
        }),
      ).toEqual([
        {
          kind: "text",
          text: 'Sheet: Details\nVendor,Deadline,Amount\n"Acme, Inc.",1/2/26,10000\n\nSheet: Approval\nStatus\nReady',
          title: "Vendor Details",
        },
      ]);
    },
  );

  it.each(["xlsx", "biff8", "biff5"] satisfies BookType[])(
    "includes only the first eight %s sheet headers",
    async (bookType) => {
      const workbook = utils.book_new();
      for (let index = 1; index <= 10; index += 1) {
        utils.book_append_sheet(
          workbook,
          utils.aoa_to_sheet([[`vendor-${String(index)}`]]),
          `Details${String(index)}`,
        );
      }
      const [attachment] = await loadAnalysisAttachmentFixture({
        document: writeSpreadsheetFixture(workbook, bookType),
        mimetype:
          bookType === "xlsx"
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : "application/vnd.ms-excel",
        name:
          bookType === "xlsx" ? "vendor-details.xlsx" : "vendor-details.xls",
      });

      if (attachment?.kind !== "text") {
        throw new Error("Expected a text attachment");
      }

      expect(attachment.text.match(/^Sheet: .+$/gm)).toEqual([
        "Sheet: Details1",
        "Sheet: Details2",
        "Sheet: Details3",
        "Sheet: Details4",
        "Sheet: Details5",
        "Sheet: Details6",
        "Sheet: Details7",
        "Sheet: Details8",
      ]);
      expect(attachment.text).toContain("vendor-8");
      expect(attachment.text).not.toContain("vendor-9");
      expect(attachment.text).not.toContain("vendor-10");
    },
  );

  it.each(["xlsx", "biff8", "biff5"] satisfies BookType[])(
    "preserves the 25,000-character per-sheet truncation in %s workbooks",
    async (bookType) => {
      const workbook = utils.book_new();
      utils.book_append_sheet(
        workbook,
        utils.aoa_to_sheet(
          Array.from({ length: 1_001 }, () => ["xxxxxxxxxxxxxxxxxxxxxxxx"]),
        ),
        "Details",
      );
      utils.book_append_sheet(
        workbook,
        utils.aoa_to_sheet([["Ready"]]),
        "Approval",
      );

      expect(
        await loadAnalysisAttachmentFixture({
          document: writeSpreadsheetFixture(workbook, bookType),
          mimetype:
            bookType === "xlsx"
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : "application/vnd.ms-excel",
          name:
            bookType === "xlsx" ? "vendor-details.xlsx" : "vendor-details.xls",
        }),
      ).toEqual([
        {
          kind: "text",
          text: `Sheet: Details\n${"xxxxxxxxxxxxxxxxxxxxxxxx\n".repeat(999)}xxxxxxxxxxxxxxxxxxxxxxxx\n\n[Attachment text truncated for intake analysis.]\n\nSheet: Approval\nReady`,
          title: "Vendor Details",
        },
      ]);
    },
  );

  it.each(["xlsx", "biff8", "biff5"] satisfies BookType[])(
    "truncates %s sheets at 5,000 rows even when the CSV fits the character budget",
    async (bookType) => {
      const workbook = utils.book_new();
      const rows = [
        ["early-row"],
        ...Array.from({ length: 4_998 }, () => ["x"]),
        ["last-included-row"],
        ["beyond-row-limit"],
      ];
      utils.book_append_sheet(workbook, utils.aoa_to_sheet(rows), "Details");
      const document = writeSpreadsheetFixture(workbook, bookType);
      const [attachment] = await loadAnalysisAttachmentFixture({
        document,
        mimetype:
          bookType === "xlsx"
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : "application/vnd.ms-excel",
        name:
          bookType === "xlsx" ? "vendor-details.xlsx" : "vendor-details.xls",
      });

      if (attachment?.kind !== "text") {
        throw new Error("Expected a text attachment");
      }

      expect(attachment.text).toContain("Sheet: Details\nearly-row\n");
      expect(attachment.text).toContain("last-included-row");
      expect(attachment.text).not.toContain("beyond-row-limit");
      expect(attachment.text).toMatch(
        /\n\n\[Attachment text truncated for intake analysis\.\]$/,
      );
    },
  );

  it.each([
    {
      label: "small text",
      text: " \u0000Vendor: Café\r\nDeadline: Friday \t\r\n\r\n\r\n\r\nReady\rDone\t ",
      expected: "Vendor: Café\nDeadline: Friday\n\n\nReady\nDone",
    },
    {
      label: "text at the normalization prefix boundary",
      text: "x\u0000\u0000\u0000".repeat(120_000),
      expected: "x".repeat(120_000),
    },
  ])("preserves $label output exactly", async ({ text, expected }) => {
    expect(
      await loadAnalysisAttachmentFixture({
        document: Buffer.from(text),
        mimetype: "text/plain",
        name: "vendor-details.txt",
      }),
    ).toEqual([{ kind: "text", text: expected, title: "Vendor Details" }]);
  });

  it.each([
    { label: "dense text", text: "a".repeat(480_001), prefix: "a" },
    {
      label: "text that shrinks during normalization",
      text: `early-text\n${"\u0000".repeat(480_000)}beyond-prefix`,
      prefix: "early-text",
    },
    {
      label: "an empty normalized prefix",
      text: `${"\u0000".repeat(480_000)}beyond-prefix`,
      prefix: "",
    },
  ])(
    "marks $label beyond the normalization prefix as truncated",
    async ({ text, prefix }) => {
      const [attachment] = await loadAnalysisAttachmentFixture({
        document: Buffer.from(text),
        mimetype: "text/plain",
        name: "vendor-details.txt",
      });

      if (attachment?.kind !== "text") {
        throw new Error("Expected a text attachment");
      }

      const marker = "\n\n[Attachment text truncated for intake analysis.]";
      expect(attachment.text.startsWith(prefix)).toBe(true);
      expect(attachment.text.includes("beyond-prefix")).toBe(false);
      expect(attachment.text.endsWith(marker)).toBe(true);
      expect(attachment.text.length).toBeLessThanOrEqual(
        120_000 + marker.length,
      );
    },
  );
});

describe("fetchSlackThreadMessages", () => {
  it("keeps the first parent occurrence and all other messages in order across two pages", async () => {
    const replies = vi
      .fn<App["client"]["conversations"]["replies"]>()
      .mockResolvedValueOnce({
        ok: true,
        messages: [
          { text: "Review a contract", ts: "1", user: "U123" },
          { text: "What is the deadline?", ts: "2", bot_id: "B123" },
          { text: "Message without a timestamp", user: "U123" },
        ],
        response_metadata: { next_cursor: "page-two" },
      })
      .mockResolvedValueOnce({
        ok: true,
        messages: [
          { text: "Repeated parent from a later page", ts: "1", user: "U123" },
          { text: "Friday", ts: "3", user: "U123" },
          { text: "Message without a timestamp", user: "U123" },
        ],
      });

    const result = await fetchSlackThreadMessages(
      { conversations: { replies } },
      { channel: "D123", threadTs: "1" },
    );

    expect(result.messages).toEqual([
      { text: "Review a contract", ts: "1", user: "U123" },
      { text: "What is the deadline?", ts: "2", bot_id: "B123" },
      { text: "Message without a timestamp", user: "U123" },
      { text: "Friday", ts: "3", user: "U123" },
      { text: "Message without a timestamp", user: "U123" },
    ]);
    expect(result.pageCount).toBe(2);
    expect(result.truncated).toBe(false);
    expect(replies).toHaveBeenCalledTimes(2);
  });

  it("propagates a rejected replies call after fetching an earlier page", async () => {
    const error = new Error("Slack replies failed");
    const replies = vi
      .fn<App["client"]["conversations"]["replies"]>()
      .mockResolvedValueOnce({
        ok: true,
        messages: [{ text: "Review a contract", ts: "1", user: "U123" }],
        response_metadata: { next_cursor: "page-two" },
      })
      .mockRejectedValueOnce(error);

    await expect(
      fetchSlackThreadMessages(
        { conversations: { replies } },
        { channel: "D123", threadTs: "1" },
      ),
    ).rejects.toBe(error);
    expect(replies).toHaveBeenCalledTimes(2);
  });

  it("returns the first 2,000 messages and reports truncation after ten pages", async () => {
    const replies = vi
      .fn<App["client"]["conversations"]["replies"]>()
      .mockResolvedValue({
        ok: true,
        messages: [{ text: "Beyond the cap", ts: "2001" }],
      });
    for (let page = 0; page < 10; page += 1) {
      replies.mockResolvedValueOnce({
        ok: true,
        messages: Array.from({ length: 200 }, (_, index) => ({
          text: "Thread message",
          ts: (page * 200 + index + 1).toString(),
          user: "U123",
        })),
        response_metadata: { next_cursor: `page-${(page + 2).toString()}` },
      });
    }

    const result = await fetchSlackThreadMessages(
      { conversations: { replies } },
      { channel: "D123", threadTs: "1" },
    );

    expect(replies).toHaveBeenCalledTimes(10);
    expect(result.truncated).toBe(true);
    expect(result.pageCount).toBe(10);
    expect(result.messages).toHaveLength(2_000);
    expect(result.messages.at(0)).toEqual({
      text: "Thread message",
      ts: "1",
      user: "U123",
    });
    expect(result.messages.at(-1)).toEqual({
      text: "Thread message",
      ts: "2000",
      user: "U123",
    });
  });

  it.each([undefined, ""])(
    "stops after one page when next_cursor is %s",
    async (nextCursor) => {
      const replies = vi
        .fn<App["client"]["conversations"]["replies"]>()
        .mockRejectedValue(new Error("Unexpected extra page"))
        .mockResolvedValueOnce({
          ok: true,
          messages: [{ text: "Review a contract", ts: "1", user: "U123" }],
          ...(nextCursor === undefined
            ? {}
            : { response_metadata: { next_cursor: nextCursor } }),
        });

      const result = await fetchSlackThreadMessages(
        { conversations: { replies } },
        { channel: "D123", threadTs: "1" },
      );

      expect(result).toEqual({
        messages: [{ text: "Review a contract", ts: "1", user: "U123" }],
        pageCount: 1,
        truncated: false,
      });
      expect(replies).toHaveBeenCalledExactlyOnceWith({
        channel: "D123",
        limit: 200,
        ts: "1",
      });
    },
  );

  it("returns all three pages in order, including the newest message and files", async () => {
    const replies = vi
      .fn<App["client"]["conversations"]["replies"]>()
      .mockResolvedValueOnce({
        ok: true,
        messages: [
          { text: "Review a contract", ts: "1", user: "U123" },
          { text: "What is the deadline?", ts: "2", bot_id: "B123" },
        ],
        response_metadata: { next_cursor: "page-two" },
      })
      .mockResolvedValueOnce({
        ok: true,
        messages: [{ text: "Friday", ts: "3", user: "U123" }],
        response_metadata: { next_cursor: "page-three" },
      })
      .mockResolvedValueOnce({
        ok: true,
        messages: [
          {
            text: "Here is the latest contract",
            ts: "4",
            user: "U123",
            files: [{ id: "F123", name: "contract.pdf" }],
          },
        ],
      });

    const result = await fetchSlackThreadMessages(
      { conversations: { replies } },
      { channel: "D123", threadTs: "1" },
    );

    expect(result.messages).toEqual([
      { text: "Review a contract", ts: "1", user: "U123" },
      { text: "What is the deadline?", ts: "2", bot_id: "B123" },
      { text: "Friday", ts: "3", user: "U123" },
      {
        text: "Here is the latest contract",
        ts: "4",
        user: "U123",
        files: [{ id: "F123", name: "contract.pdf" }],
      },
    ]);
    expect(result.truncated).toBe(false);
    expect(result.pageCount).toBe(3);
    expect(replies.mock.calls).toEqual([
      [{ channel: "D123", limit: 200, ts: "1" }],
      [{ channel: "D123", cursor: "page-two", limit: 200, ts: "1" }],
      [{ channel: "D123", cursor: "page-three", limit: 200, ts: "1" }],
    ]);
  });
});

describe("queued Slack direct message intake", () => {
  it("excludes exact bot holding text from earlier passes while retaining other bot and employee messages", async () => {
    const harness = createIntakeHarness({
      threadMessages: [
        {
          user: "U123",
          ts: "1710000000.000000",
          text: "Can Legal review this?",
        },
        {
          bot_id: "B123",
          ts: "old-holding-ts",
          text: "Thanks, I'm reviewing this now.",
        },
        {
          app_id: "A123",
          ts: "another-holding-ts",
          text: "Thanks, I'm reviewing this now.",
        },
        { bot_id: "B123", ts: "bot-reply-ts", text: "What is the Deadline?" },
        {
          bot_id: "B123",
          ts: "similar-bot-ts",
          text: "Thanks, I'm reviewing this now. Extra detail.",
        },
        {
          user: "U123",
          ts: "employee-ts",
          text: "Thanks, I'm reviewing this now.",
        },
      ],
    });
    await createQueuedIntakeHarness(harness).send("EvHistory");
    expect(
      harness.analyzedThreads
        .flat()
        .map((message) => ({ sender: message.sender, text: message.text })),
    ).toEqual([
      { sender: "employee", text: "Can Legal review this?" },
      { sender: "bot", text: "What is the Deadline?" },
      { sender: "bot", text: "Thanks, I'm reviewing this now. Extra detail." },
      { sender: "employee", text: "Thanks, I'm reviewing this now." },
    ]);
  });

  it.each(["resolves", "rejects"])(
    "starts analysis while the holding post is pending and delivers the final reply when it %s",
    async (outcome) => {
      const harness = createIntakeHarness();
      const holding = Promise.withResolvers<{ ts: string | null }>();
      const releaseAnalysis = Promise.withResolvers<undefined>();
      const analyze = harness.analyzer.analyze.bind(harness.analyzer);
      harness.analyzer = {
        async analyze(input): Promise<IntakeAnalysis> {
          const analysis = await analyze(input);
          await releaseAnalysis.promise;
          return analysis;
        },
      };
      const postThreadReply = vi
        .fn<typeof harness.postThreadReply>()
        .mockImplementationOnce(() => holding.promise)
        .mockResolvedValue({ ts: "final-ts" });
      const updateThreadReply = vi
        .fn<typeof harness.updateThreadReply>()
        .mockResolvedValue(undefined);
      const pass = handleSlackDirectMessageIntake({
        ...harness,
        body: { event_id: "EvPendingHolding" },
        message: createDirectMessage(),
        processedEvents: createProcessedSlackEventStore(),
        postThreadReply,
        updateThreadReply,
      });
      try {
        await vi.waitFor(
          () => {
            expect(harness.analyzedThreads).toHaveLength(1);
          },
          { timeout: 250, interval: 10 },
        );
        expect(updateThreadReply).not.toHaveBeenCalled();
        expect(postThreadReply).toHaveBeenCalledTimes(1);
        if (outcome === "resolves") holding.resolve({ ts: "holding-ts" });
        else {
          holding.reject(new Error("Holding unavailable"));
          await vi.waitFor(
            () => {
              expect(harness.logs).toContainEqual({
                message: "Failed to post legal intake holding reply",
                metadata: {
                  error: "Holding unavailable",
                  event_id: "EvPendingHolding",
                  thread_ts: "1710000000.000000",
                },
              });
            },
            { timeout: 250, interval: 10 },
          );
        }
        expect(updateThreadReply).not.toHaveBeenCalled();
        expect(postThreadReply).toHaveBeenCalledTimes(1);
        releaseAnalysis.resolve(undefined);
        await pass;
        if (outcome === "resolves") {
          expect(updateThreadReply).toHaveBeenCalledExactlyOnceWith({
            text: "What is the Deadline?",
            ts: "holding-ts",
          });
          expect(postThreadReply).toHaveBeenCalledTimes(1);
        } else {
          expect(updateThreadReply).not.toHaveBeenCalled();
          expect(postThreadReply.mock.calls).toEqual([
            [
              {
                text: "Thanks, I'm reviewing this now.",
                thread_ts: "1710000000.000000",
              },
            ],
            [{ text: "What is the Deadline?", thread_ts: "1710000000.000000" }],
          ]);
          expect(harness.logs).toContainEqual({
            message: "Failed to post legal intake holding reply",
            metadata: {
              error: "Holding unavailable",
              event_id: "EvPendingHolding",
              thread_ts: "1710000000.000000",
            },
          });
        }
      } finally {
        holding.resolve({ ts: "holding-ts" });
        releaseAnalysis.resolve(undefined);
        await pass;
      }
    },
  );

  it.each(["update", "failed update", "no timestamp", "failed delivery"])(
    "recovers a thrown pass with fallback via %s and preserves the outer error log",
    async (recovery) => {
      const harness = createIntakeHarness();
      harness.store.upsertFromIntakeAnalysis = vi
        .fn<LegalRequestStore["upsertFromIntakeAnalysis"]>()
        .mockRejectedValue(new Error("Storage unavailable"));
      const postThreadReply = vi
        .fn<typeof harness.postThreadReply>()
        .mockResolvedValueOnce({
          ts: recovery === "no timestamp" ? null : "holding-ts",
        })
        .mockResolvedValue({ ts: "fallback-ts" });
      const updateThreadReply = vi
        .fn<typeof harness.updateThreadReply>()
        .mockResolvedValue(undefined);
      if (recovery === "failed update" || recovery === "failed delivery") {
        updateThreadReply.mockRejectedValue(new Error("Update unavailable"));
      }
      if (recovery === "failed delivery") {
        postThreadReply.mockRejectedValue(
          new Error("Fallback post unavailable"),
        );
      }
      harness.postThreadReply = postThreadReply;
      harness.updateThreadReply = updateThreadReply;
      await expect(
        createQueuedIntakeHarness(harness).send("EvThrownPass"),
      ).resolves.toBeUndefined();
      expect(harness.logs).toContainEqual({
        message: "Failed to process direct message for legal intake",
        metadata: {
          error: "Storage unavailable",
          event_id: "EvThrownPass",
          thread_ts: "1710000000.000000",
        },
      });
      if (recovery === "no timestamp") {
        expect(updateThreadReply).not.toHaveBeenCalled();
      } else {
        expect(updateThreadReply).toHaveBeenCalledExactlyOnceWith({
          text: intakeFallbackText,
          ts: "holding-ts",
        });
      }
      expect(postThreadReply.mock.calls).toEqual([
        [
          {
            text: "Thanks, I'm reviewing this now.",
            thread_ts: "1710000000.000000",
          },
        ],
        ...(recovery === "update"
          ? []
          : [[{ text: intakeFallbackText, thread_ts: "1710000000.000000" }]]),
      ]);
      if (recovery === "failed update" || recovery === "failed delivery") {
        expect(harness.logs).toContainEqual({
          message: "Failed to update legal intake holding reply",
          metadata: {
            error: "Update unavailable",
            event_id: "EvThrownPass",
            thread_ts: "1710000000.000000",
          },
        });
      }
      if (recovery === "failed delivery") {
        expect(harness.logs).toContainEqual({
          message: "Failed to send legal intake fallback reply",
          metadata: {
            error: "Fallback post unavailable",
            event_id: "EvThrownPass",
            thread_ts: "1710000000.000000",
          },
        });
      }
      expect(JSON.stringify(harness.logs)).not.toContain(
        "Thanks, I'm reviewing this now.",
      );
      expect(JSON.stringify(harness.logs)).not.toContain(intakeFallbackText);
    },
  );

  it("rethrows the original pass error even when fallback delivery also throws", async () => {
    const harness = createIntakeHarness();
    const originalError = new Error("Storage unavailable");
    harness.store.upsertFromIntakeAnalysis = vi
      .fn<LegalRequestStore["upsertFromIntakeAnalysis"]>()
      .mockRejectedValue(originalError);
    const postThreadReply = vi
      .fn<typeof harness.postThreadReply>()
      .mockResolvedValueOnce({ ts: "holding-ts" })
      .mockRejectedValue(new Error("Fallback post unavailable"));
    const updateThreadReply = vi
      .fn<typeof harness.updateThreadReply>()
      .mockRejectedValue(new Error("Update unavailable"));
    await expect(
      handleSlackDirectMessageIntake({
        ...harness,
        body: { event_id: "EvOriginalError" },
        message: createDirectMessage(),
        processedEvents: createProcessedSlackEventStore(),
        postThreadReply,
        updateThreadReply,
      }),
    ).rejects.toBe(originalError);
    expect(postThreadReply).toHaveBeenLastCalledWith({
      text: intakeFallbackText,
      thread_ts: "1710000000.000000",
    });
  });

  it("posts the final reply when Slack returns no timestamp for the holding post", async () => {
    const harness = createIntakeHarness();
    const postThreadReply = vi
      .fn<typeof harness.postThreadReply>()
      .mockResolvedValue({ ts: null });
    const updateThreadReply = vi.fn<typeof harness.updateThreadReply>();
    await handleSlackDirectMessageIntake({
      ...harness,
      body: { event_id: "EvNoTimestamp" },
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply,
      updateThreadReply,
    });
    expect(postThreadReply.mock.calls).toEqual([
      [
        {
          text: "Thanks, I'm reviewing this now.",
          thread_ts: "1710000000.000000",
        },
      ],
      [{ text: "What is the Deadline?", thread_ts: "1710000000.000000" }],
    ]);
    expect(updateThreadReply).not.toHaveBeenCalled();
  });

  it("posts the final reply as a new thread message when updating the holding message fails", async () => {
    const harness = createIntakeHarness();
    const postThreadReply = vi
      .fn<typeof harness.postThreadReply>()
      .mockResolvedValueOnce({ ts: "holding-ts" })
      .mockResolvedValueOnce({ ts: "final-ts" });
    const updateThreadReply = vi
      .fn<typeof harness.updateThreadReply>()
      .mockRejectedValue(new Error("Update unavailable"));
    await handleSlackDirectMessageIntake({
      ...harness,
      body: { event_id: "EvUpdateFailure" },
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply,
      updateThreadReply,
    });
    expect(updateThreadReply).toHaveBeenCalledExactlyOnceWith({
      text: "What is the Deadline?",
      ts: "holding-ts",
    });
    expect(postThreadReply.mock.calls).toEqual([
      [
        {
          text: "Thanks, I'm reviewing this now.",
          thread_ts: "1710000000.000000",
        },
      ],
      [{ text: "What is the Deadline?", thread_ts: "1710000000.000000" }],
    ]);
    expect(harness.logs).toContainEqual({
      message: "Failed to update legal intake holding reply",
      metadata: {
        error: "Update unavailable",
        event_id: "EvUpdateFailure",
        thread_ts: "1710000000.000000",
      },
    });
    expect(JSON.stringify(harness.logs)).not.toContain("Thanks, I'm reviewing");
    expect(JSON.stringify(harness.logs)).not.toContain("What is the Deadline?");
  });

  it("continues analysis and posts the final reply when the holding post fails", async () => {
    const harness = createIntakeHarness();
    const postThreadReply = vi
      .fn<typeof harness.postThreadReply>()
      .mockRejectedValueOnce(new Error("Slack unavailable"))
      .mockResolvedValueOnce({ ts: "final-ts" });
    const updateThreadReply = vi.fn<typeof harness.updateThreadReply>();
    await handleSlackDirectMessageIntake({
      ...harness,
      body: { event_id: "EvHoldingFailure" },
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply,
      updateThreadReply,
    });
    expect(harness.analyzedThreads).toHaveLength(1);
    expect(postThreadReply.mock.calls).toEqual([
      [
        {
          text: "Thanks, I'm reviewing this now.",
          thread_ts: "1710000000.000000",
        },
      ],
      [{ text: "What is the Deadline?", thread_ts: "1710000000.000000" }],
    ]);
    expect(updateThreadReply).not.toHaveBeenCalled();
    expect(harness.logs).toContainEqual({
      message: "Failed to post legal intake holding reply",
      metadata: {
        error: "Slack unavailable",
        event_id: "EvHoldingFailure",
        thread_ts: "1710000000.000000",
      },
    });
    expect(JSON.stringify(harness.logs)).not.toContain("Thanks, I'm reviewing");
    expect(JSON.stringify(harness.logs)).not.toContain("What is the Deadline?");
  });

  it("starts the holding post before loading history, then updates it with the final reply", async () => {
    const harness = createIntakeHarness();
    const actions: string[] = [];
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const postThreadReply = vi.fn(
      (reply: CapturedSlackReply): Promise<{ ts: string | null }> => {
        actions.push("post");
        expect(reply).toEqual({
          text: "Thanks, I'm reviewing this now.",
          thread_ts: "1710000000.000000",
        });
        return Promise.resolve({ ts: "holding-ts" });
      },
    );
    const updateThreadReply = vi.fn((): Promise<void> => {
      actions.push("update");
      return Promise.resolve();
    });
    const pass = handleSlackDirectMessageIntake({
      ...harness,
      body: { event_id: "Ev1" },
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply,
      updateThreadReply,
      getThreadMessages: async (input) => {
        actions.push("history");
        entered.resolve(undefined);
        await release.promise;
        return [
          ...(await harness.getThreadMessages(input)),
          {
            bot_id: "B123",
            ts: "holding-ts",
            text: "Thanks, I'm reviewing this now.",
          },
        ];
      },
    });
    await entered.promise;
    expect(actions).toEqual(["post", "history"]);
    release.resolve(undefined);
    await pass;
    expect(actions).toEqual(["post", "history", "update"]);
    expect(
      harness.analyzedThreads.flat().map((message) => message.text),
    ).toEqual(["Can Legal review this?"]);
    expect(updateThreadReply).toHaveBeenCalledExactlyOnceWith({
      ts: "holding-ts",
      text: "What is the Deadline?",
    });
    expect(postThreadReply).toHaveBeenCalledTimes(1);
  });

  it.each([
    { channel: "D123", threadTs: "1710000010.000000" },
    { channel: "D456", threadTs: "1710000000.000000" },
  ])(
    "allows independent threads to analyze concurrently: $channel/$threadTs",
    async (otherThread) => {
      const harness = createIntakeHarness();
      const enteredFirst = Promise.withResolvers<undefined>();
      const enteredSecond = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const analyze = harness.analyzer.analyze.bind(harness.analyzer);
      let entries = 0;
      let active = 0;
      let maxActive = 0;
      harness.analyzer = {
        async analyze(input) {
          entries += 1;
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (entries === 1) enteredFirst.resolve(undefined);
          else enteredSecond.resolve(undefined);
          await release.promise;
          active -= 1;
          return analyze(input);
        },
      };
      const queue = createQueuedIntakeHarness(harness);
      const first = queue.send("Ev1");
      await enteredFirst.promise;
      const second = queue.send("Ev2", createDirectMessage(otherThread));
      await enteredSecond.promise;
      expect(maxActive).toBe(2);
      release.resolve(undefined);
      await Promise.all([first, second]);
      expect(harness.replies.map((reply) => reply.thread_ts)).toEqual([
        "1710000000.000000",
        otherThread.threadTs,
      ]);
    },
  );

  it("filters duplicate and non-DM deliveries before they can request a follow-up", async () => {
    const harness = createIntakeHarness();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const analyze = harness.analyzer.analyze.bind(harness.analyzer);
    harness.analyzer = {
      async analyze(input) {
        entered.resolve(undefined);
        await release.promise;
        return analyze(input);
      },
    };
    const queue = createQueuedIntakeHarness(harness);
    const first = queue.send("Ev1");
    await entered.promise;
    await queue.send("Ev1");
    await queue.send("Ev2", createDirectMessage({ channelType: "channel" }));
    release.resolve(undefined);
    await first;
    expect(harness.analyzedThreads).toHaveLength(1);
    expect(
      harness.logs.some((log) => log.message.startsWith("Coalesced")),
    ).toBe(false);
    expect(
      harness.logs.some(
        (log) =>
          log.message ===
          "Skipped duplicate direct message event for legal intake",
      ),
    ).toBe(true);
    // An ignored non-DM delivery must not claim its event ID either.
    await queue.send("Ev2");
    expect(harness.analyzedThreads).toHaveLength(2);
  });

  it("coalesces another burst during the follow-up and keeps the latest accepted context", async () => {
    const harness = createIntakeHarness();
    const enteredFirst = Promise.withResolvers<undefined>();
    const enteredFollowUp = Promise.withResolvers<undefined>();
    const releaseFirst = Promise.withResolvers<undefined>();
    const releaseFollowUp = Promise.withResolvers<undefined>();
    const analyze = harness.analyzer.analyze.bind(harness.analyzer);
    let passes = 0;
    harness.analyzer = {
      async analyze(input) {
        passes += 1;
        if (passes === 1) {
          enteredFirst.resolve(undefined);
          await releaseFirst.promise;
        } else if (passes === 2) {
          enteredFollowUp.resolve(undefined);
          await releaseFollowUp.promise;
        }
        return analyze(input);
      },
    };
    const queue = createQueuedIntakeHarness(harness);
    const first = queue.send("Ev1");
    await enteredFirst.promise;
    await queue.send("Ev2");
    releaseFirst.resolve(undefined);
    await enteredFollowUp.promise;
    await queue.send("Ev3");
    await queue.send("Ev4", { ...createDirectMessage(), user: "U456" });
    await queue.send("Ev4");
    await queue.send("Ev5", createDirectMessage({ channelType: "channel" }));
    releaseFollowUp.resolve(undefined);
    await first;
    expect(passes).toBe(3);
    expect(
      harness.storedRequests.map((input) => input.slackRequesterUserId),
    ).toEqual(["U123", "U123", "U456"]);
  });

  it("holds the thread slot until Asana handoff finishes", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        deadline: "Friday",
        status: "complete",
      },
    });
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const ensureTask = harness.asanaTaskCreator.ensureTask.bind(
      harness.asanaTaskCreator,
    );
    harness.asanaTaskCreator.ensureTask = async (input) => {
      entered.resolve(undefined);
      await release.promise;
      return ensureTask(input);
    };
    const queue = createQueuedIntakeHarness(harness);
    const first = queue.send("Ev1");
    await entered.promise;
    await queue.send("Ev2");
    expect(harness.analyzedThreads).toHaveLength(1);
    release.resolve(undefined);
    await first;
    expect(harness.analyzedThreads).toHaveLength(2);
    expect(harness.asanaTasks).toHaveLength(1);
  });

  it("continues a pending pass after a thrown run and accepts work after going idle", async () => {
    const harness = createIntakeHarness();
    const entered = Promise.withResolvers<undefined>();
    const failure = Promise.withResolvers<undefined>();
    const upsert = harness.store.upsertFromIntakeAnalysis.bind(harness.store);
    let attempts = 0;
    harness.store.upsertFromIntakeAnalysis = async (input) => {
      attempts += 1;
      if (attempts === 1) {
        entered.resolve(undefined);
        await failure.promise;
        throw new Error("Storage unavailable");
      }
      return upsert(input);
    };
    const queue = createQueuedIntakeHarness(harness);
    const first = queue.send("Ev1");
    await entered.promise;
    await queue.send("Ev2");
    failure.resolve(undefined);

    await expect(first).resolves.toBeUndefined();
    expect(harness.analyzedThreads).toHaveLength(2);
    expect(harness.replies).toHaveLength(2);
    expect(harness.updatedReplies).toHaveLength(2);
    expect(harness.replies.at(0)).toEqual({
      text: intakeFallbackText,
      thread_ts: "1710000000.000000",
    });
    expect(harness.logs).toContainEqual({
      message: "Failed to process direct message for legal intake",
      metadata: {
        error: "Storage unavailable",
        event_id: "Ev1",
        thread_ts: "1710000000.000000",
      },
    });

    await queue.send("Ev3");
    expect(harness.analyzedThreads).toHaveLength(3);
    expect(harness.replies).toHaveLength(3);
    expect(harness.updatedReplies).toHaveLength(3);
  });

  it.each([2, 4])(
    "serializes %i overlapping events into two passes and creates one Asana task",
    async (eventCount) => {
      const threadMessages: HarnessThreadMessageSource[] = [
        { text: "Review a contract", ts: "1710000000.000000", user: "U123" },
      ];
      const harness = createIntakeHarness({
        analysis: {
          ...needsDeadlineAnalysis,
          deadline: "Friday",
          status: "complete",
        },
        threadMessages,
      });
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const analyze = harness.analyzer.analyze.bind(harness.analyzer);
      let active = 0;
      let maxActive = 0;
      const analyzer = vi.fn<IntakeAnalyzer["analyze"]>(async (input) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const result = await analyze(input);
        if (harness.analyzedThreads.length === 1) {
          entered.resolve(undefined);
          await release.promise;
        }
        active -= 1;
        return result;
      });
      harness.analyzer = { analyze: analyzer };
      const queue = createQueuedIntakeHarness(harness);
      const first = queue.send("Ev1");
      await entered.promise;

      for (let event = 2; event <= eventCount; event += 1) {
        threadMessages.push({
          text: `Update ${event.toString()}`,
          ts: `171000000${event.toString()}.000000`,
          user: "U123",
        });
        await queue.send(`Ev${event.toString()}`, {
          ...createDirectMessage({
            threadTs: "1710000000.000000",
            ts: `171000000${event.toString()}.000000`,
          }),
          user: `U${event.toString()}`,
        });
      }

      expect(analyzer).toHaveBeenCalledTimes(1);
      expect(harness.postedReplies).toEqual([
        {
          text: "Thanks, I'm reviewing this now.",
          thread_ts: "1710000000.000000",
        },
      ]);
      release.resolve(undefined);
      await first;

      expect(maxActive).toBe(1);
      expect(analyzer).toHaveBeenCalledTimes(2);
      expect(harness.postedReplies).toEqual([
        {
          text: "Thanks, I'm reviewing this now.",
          thread_ts: "1710000000.000000",
        },
        {
          text: "Thanks, I'm reviewing this now.",
          thread_ts: "1710000000.000000",
        },
      ]);
      expect(harness.updatedReplies).toHaveLength(2);
      expect(
        harness.analyzedThreads.map((messages) => messages.length),
      ).toEqual([1, eventCount]);
      expect(
        harness.storedRequests.map((input) => input.slackRequesterUserId),
      ).toEqual(["U123", `U${eventCount.toString()}`]);
      expect(harness.asanaTasks).toHaveLength(1);
      expect(
        harness.logs.filter(
          (log) =>
            log.message ===
            "Coalesced direct message event into pending legal intake pass",
        ),
      ).toEqual(
        Array.from({ length: eventCount - 1 }, (_, index) => ({
          message:
            "Coalesced direct message event into pending legal intake pass",
          metadata: {
            event_id: `Ev${(index + 2).toString()}`,
            thread_ts: "1710000000.000000",
          },
        })),
      );
    },
  );
});

describe("handleSlackDirectMessageIntake", () => {
  it.each([
    {
      target: "Drive",
      service: "Google Drive",
      reply:
        "I have the details Legal needs, but I couldn't create the Legal workspace yet. Please reply in this thread and I'll retry the handoff.",
    },
    {
      target: "Asana",
      service: "Asana",
      reply:
        "I have the details Legal needs and the Legal workspace is ready, but I couldn't assign the Asana task yet. Please reply in this thread and I'll retry the handoff.",
    },
    {
      target: "Slack download",
      service: "Slack file download",
      reply:
        "I have the details Legal needs and the Legal workspace is ready, but I couldn't attach all uploaded Slack files yet. Please reply in this thread and I'll retry the handoff.",
    },
    {
      target: "Drive upload",
      service: "Google Drive",
      reply:
        "I have the details Legal needs and the Legal workspace is ready, but I couldn't attach all uploaded Slack files yet. Please reply in this thread and I'll retry the handoff.",
    },
    {
      target: "Asana upload",
      service: "Asana",
      reply:
        "I have the details Legal needs and the Legal workspace is ready, but I couldn't attach all uploaded Slack files yet. Please reply in this thread and I'll retry the handoff.",
    },
  ])(
    "keeps $target timeouts retryable through the intake pass",
    async ({ target, service, reply }) => {
      const includesFile =
        target.includes("upload") || target === "Slack download";
      const harness = createIntakeHarness({
        analysis: completeContractAnalysis,
        ...(includesFile
          ? { threadMessages: createSlackFileThreadMessages() }
          : {}),
      });
      function rejectTimedOutRequest(): Promise<never> {
        return Promise.reject(
          new DOMException("private-token response-body", "TimeoutError"),
        );
      }
      if (target.startsWith("Drive")) {
        const creator = createDriveWorkspaceCreator(
          {
            GOOGLE_CLIENT_ID: "id",
            GOOGLE_CLIENT_SECRET: "secret",
            GOOGLE_REFRESH_TOKEN: "refresh-token",
            GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: [],
            GOOGLE_DRIVE_PARENT_FOLDER_ID: "parent",
          },
          rejectTimedOutRequest,
        );
        if (target === "Drive") harness.driveWorkspaceCreator = creator;
        else
          harness.driveWorkspaceCreator.uploadFile =
            creator.uploadFile.bind(creator);
      } else if (target.startsWith("Asana")) {
        const creator = createAsanaTaskCreator(
          {
            ASANA_ACCESS_TOKEN: "token",
            ASANA_ASSIGNEE_GID: "assignee",
            ASANA_COLLABORATOR_GID: "collaborator",
            ASANA_PROJECT_GID: "project",
          },
          rejectTimedOutRequest,
        );
        if (target === "Asana") harness.asanaTaskCreator = creator;
        else
          harness.asanaTaskCreator.uploadAttachment =
            creator.uploadAttachment.bind(creator);
      } else {
        harness.slackFileDownloader = createSlackFileDownloader(
          { SLACK_BOT_TOKEN: "token" },
          rejectTimedOutRequest,
        );
      }
      await handleSlackDirectMessageIntake({
        ...harness,
        body: { event_id: "EvTimeout" },
        message: createDirectMessage(),
        processedEvents: createProcessedSlackEventStore(),
      });
      expect(harness.replies).toEqual([
        { text: reply, thread_ts: "1710000000.000000" },
      ]);
      expect(
        harness.logs.some(
          (log) => log.metadata?.["error"] === `${service} request timed out`,
        ),
      ).toBe(true);
      expect(JSON.stringify(harness.logs)).not.toContain("private-token");
      expect(JSON.stringify(harness.logs)).not.toContain("response-body");
      if (target === "Drive upload") {
        expect(harness.savedSlackFileAttachments).toEqual([
          expect.objectContaining({
            drive: {
              status: "failed",
              reason: "Google Drive request timed out",
            },
            asana: { status: "uploaded", attachmentGid: "attachment-123" },
          }),
        ]);
      } else if (includesFile) {
        expect(harness.savedSlackFileAttachments).toEqual([
          expect.objectContaining({
            asana: { status: "failed", reason: `${service} request timed out` },
          }),
        ]);
      }
    },
  );

  it("logs response metadata alongside classification without prompt or attachment content", async () => {
    const harness = createIntakeHarness({
      responseMetadata: {
        responseId: "resp_synthetic",
        latencyMs: 1234,
        usage: {
          input_tokens: 120,
          input_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
          output_tokens: 80,
          output_tokens_details: { reasoning_tokens: 50 },
          total_tokens: 200,
        },
      },
    });
    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvMetadata" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });
    expect(
      harness.logs.find(
        (log) => log.message === "Analyzed legal intake thread",
      ),
    ).toEqual({
      message: "Analyzed legal intake thread",
      metadata: {
        classification: "Contract Review",
        status: "needs_more_info",
        thread_ts: "1710000000.000000",
        response_id: "resp_synthetic",
        latency_ms: 1234,
        input_tokens: 120,
        cached_input_tokens: 40,
        output_tokens: 80,
        reasoning_tokens: 50,
      },
    });
  });

  it("replies in the intake thread without storing a request when intake analysis throws", async () => {
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessages(),
    });
    const analyze = vi.fn((): Promise<IntakeAnalysis> => {
      throw new Error("intake analysis failed");
    });
    const getThreadMessages = vi.fn(harness.getThreadMessages);

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: { analyze },
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvAnalysisFailure" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage({
        channel: "D456",
        threadTs: "1710000000.000000",
        ts: "1710000010.000000",
      }),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(analyze).toHaveBeenCalledTimes(1);
    expect(getThreadMessages).toHaveBeenCalledExactlyOnceWith({
      channel: "D456",
      threadTs: "1710000000.000000",
    });
    expect(harness.replies).toEqual([
      {
        text: "Thanks for the update. Please keep any Legal request details in this thread, and I'll continue the intake from here.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.storedRequests).toEqual([]);
    expect(harness.savedSlackFileAttachments).toEqual([]);
    expect(harness.driveWorkspaces).toEqual([]);
    expect(harness.asanaTasks).toEqual([]);
  });

  it("starts a thread for new direct messages", async () => {
    const harness = createIntakeHarness();
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev123" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.replies).toEqual([
      {
        text: "What is the Deadline?",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.logs).toEqual([
      {
        message: "Received direct message for legal intake",
        metadata: {
          channel: "D123",
          event_id: "Ev123",
          thread_ts: "1710000000.000000",
          ts: "1710000000.000000",
          user: "U123",
        },
      },
      {
        message: "Analyzed legal intake thread",
        metadata: {
          classification: "Contract Review",
          status: "needs_more_info",
          thread_ts: "1710000000.000000",
        },
      },
      {
        message: "Stored legal intake request",
        metadata: {
          request_id: "LEGAL-000001",
          status: "needs_more_info",
          thread_ts: "1710000000.000000",
        },
      },
    ]);
    expect(harness.storedRequests).toEqual([
      {
        analysis: needsDeadlineAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      },
    ]);
  });

  it("uses Slack user information as the requesting party", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        followUpQuestions: ["Who is requesting this?"],
        requestingParty: null,
      },
      slackRequesterName: "Sasha Reed",
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev133" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getSlackRequesterName: harness.getSlackRequesterName,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.replies).toEqual([
      {
        text: "What is the Deadline?",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.storedRequests).toEqual([
      {
        analysis: {
          ...needsDeadlineAnalysis,
          followUpQuestions: [],
          requestingParty: "Sasha Reed",
        },
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      },
    ]);
  });

  it("logs a formatted requester lookup failure and continues intake", async () => {
    const harness = createIntakeHarness();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvLookupFailure" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getSlackRequesterName: () =>
        Promise.reject(
          new Error("Slack user lookup failed", {
            cause: new Error("Connection refused"),
          }),
        ),
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.logs).toContainEqual({
      message: "Failed to load Slack requester profile for legal intake",
      metadata: {
        error: "Slack user lookup failed (cause: Connection refused)",
        event_id: "EvLookupFailure",
        thread_ts: "1710000000.000000",
        ts: "1710000000.000000",
        user: "U123",
      },
    });
    expect(harness.replies).toEqual([
      {
        text: "What is the Deadline?",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.storedRequests).toEqual([
      {
        analysis: {
          classification: "Contract Review",
          deadline: null,
          department: "Marketing",
          driveAccessReminderRequired: false,
          followUpQuestions: [],
          hasDriveLink: false,
          hasSupportingMaterials: false,
          knownDetails: [],
          needsSupportingMaterials: false,
          requestingParty: "Jamie",
          status: "needs_more_info",
          summary: "Review a contract.",
        },
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      },
    ]);
  });

  it("continues intake in the existing thread", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        deadline: "Friday",
        status: "complete",
      },
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev124" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage({
        threadTs: "1710000000.000000",
        ts: "1710000010.000000",
      }),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.replies).toEqual([
      {
        text: "Thanks, I have the details Legal needs. Request LEGAL-000001 has been assigned to Legal and the workspace has been created.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.asanaTasks).toMatchObject([
      {
        request: {
          asanaTaskGid: null,
          classification: "Contract Review",
          deadline: "Friday",
          department: "Marketing",
          driveDocumentId: "document-123",
          driveFolderId: "folder-123",
          driveAccessReminderRequired: false,
          hasDriveLink: false,
          hasSupportingMaterials: false,
          knownDetails: [],
          needsSupportingMaterials: false,
          requestId: "LEGAL-000001",
          requestingParty: "Jamie",
          slackChannelId: "D123",
          slackRequesterUserId: "U123",
          slackThreadTs: "1710000000.000000",
          status: "complete",
          summary: "Review a contract.",
        },
      },
    ]);
    expect(harness.savedAsanaTaskGids).toEqual(["1201234567890"]);
    expect(harness.driveWorkspaces).toMatchObject([
      {
        request: {
          asanaTaskGid: null,
          classification: "Contract Review",
          deadline: "Friday",
          department: "Marketing",
          driveDocumentId: null,
          driveFolderId: null,
          driveAccessReminderRequired: false,
          hasDriveLink: false,
          hasSupportingMaterials: false,
          knownDetails: [],
          needsSupportingMaterials: false,
          requestId: "LEGAL-000001",
          requestingParty: "Jamie",
          slackChannelId: "D123",
          slackRequesterUserId: "U123",
          slackThreadTs: "1710000000.000000",
          status: "complete",
          summary: "Review a contract.",
        },
      },
    ]);
    expect(harness.asanaNoteUpdates).toEqual([]);
    expect(harness.downloadedSlackFiles).toEqual([]);
    expect(harness.asanaAttachmentUploads).toEqual([]);
    expect(harness.logs).toContainEqual({
      message: "Ensured Asana task for legal intake request",
      metadata: {
        asana_task_gid: "1201234567890",
        handoff_stage: "asana_task_ready",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
    expect(harness.logs).toContainEqual({
      message: "Ensured Drive workspace for legal intake request",
      metadata: {
        drive_document_id: "document-123",
        drive_folder_id: "folder-123",
        handoff_stage: "drive_permissions_ready",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
    expect(harness.logs).toContainEqual({
      message: "Legal intake request is ready for handoff",
      metadata: {
        handoff_stage: "handoff_started",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
    expect(harness.logs).toContainEqual({
      message: "Legal intake handoff finished",
      metadata: {
        asana_ready: true,
        drive_ready: true,
        handoff_stage: "handoff_finished",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("starts intake from a direct message with a file upload", async () => {
    const harness = createIntakeHarness({
      threadMessages: [
        {
          files: [
            {
              id: "F123",
              is_external: false,
              mimetype: "application/pdf",
              name: "vendor-contract.pdf",
              size: 123_456,
              title: "Vendor Contract",
            },
          ],
          text: "Sasha Reed is the requesting party. I am in the legal department.",
          ts: "1710000000.000000",
          user: "U123",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev133" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: {
        channel: "D123",
        channel_type: "im",
        event_ts: "1710000000.000000",
        subtype: "file_share",
        text: "Sasha Reed is the requesting party. I am in the legal department.",
        ts: "1710000000.000000",
        type: "message",
        user: "U123",
      },
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.analyzedThreads).toEqual([
      [
        {
          attachmentsCount: 0,
          files: [
            {
              id: "F123",
              isExternal: false,
              mimetype: "application/pdf",
              name: "vendor-contract.pdf",
              size: 123_456,
              title: "Vendor Contract",
              urlPrivate: null,
              urlPrivateDownload: null,
            },
          ],
          filesCount: 1,
          sender: "employee",
          text: "Sasha Reed is the requesting party. I am in the legal department.",
          ts: "1710000000.000000",
        },
      ],
    ]);
    expect(harness.replies).toEqual([
      {
        text: "What is the Deadline?",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.storedRequests).toEqual([
      {
        analysis: needsDeadlineAnalysis,
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      },
    ]);
    expect(harness.savedSlackFileAttachments).toEqual([
      {
        asana: { status: "pending" },
        drive: { status: "pending" },
        slackChannelId: "D123",
        slackFileId: "F123",
        slackFileMimetype: "application/pdf",
        slackFileName: "vendor-contract.pdf",
        slackFileSize: 123_456,
        slackThreadTs: "1710000000.000000",
      },
    ]);
  });

  it("asks for the referenced attachment when Slack has no uploaded file", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      threadMessages: [
        {
          text: "Please review the attached vendor services agreement for Acme Analytics.",
          ts: "1710000000.000000",
          user: "U123",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev134" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.replies).toEqual([
      {
        text: "Please attach the referenced supporting materials in Slack or share a Google Drive link.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.storedRequests).toEqual([
      {
        analysis: {
          ...completeContractAnalysis,
          followUpQuestions: [
            "Please attach the referenced supporting materials in Slack or share a Google Drive link.",
          ],
          hasSupportingMaterials: false,
          needsSupportingMaterials: true,
          status: "needs_more_info",
        },
        slackChannelId: "D123",
        slackRequesterUserId: "U123",
        slackThreadTs: "1710000000.000000",
      },
    ]);
    expect(harness.driveWorkspaces).toEqual([]);
    expect(harness.asanaTasks).toEqual([]);
  });

  it("passes readable Slack PDFs to intake analysis", async () => {
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessages(),
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev135" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.downloadedSlackFiles).toEqual([
      {
        fileName: "vendor-contract.pdf",
        fileSizeBytes: 123_456,
        urlPrivate:
          "https://files.slack.com/files-pri/T123-F123/vendor-contract.pdf",
        urlPrivateDownload:
          "https://files.slack.com/files-pri/T123-F123/download/vendor-contract.pdf",
      },
    ]);
    expect(harness.analyzedAttachments).toEqual([
      [
        {
          dataBase64: "Y29udHJhY3QtY29udGVudA==",
          kind: "document",
          mediaType: "application/pdf",
          title: "Vendor Contract",
        },
      ],
    ]);
    expect(harness.logs).toContainEqual({
      message: "Loaded Slack file for intake analysis",
      metadata: {
        file_name: "vendor-contract.pdf",
        file_size_bytes: 123_456,
        file_kind: "pdf",
        slack_file_id: "F123",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("passes readable Slack images to intake analysis", async () => {
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "F124",
        mimetype: "image/png",
        name: "vendor-screenshot.png",
        size: 42_000,
        title: "Vendor Screenshot",
      }),
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev136" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          dataBase64: "Y29udHJhY3QtY29udGVudA==",
          kind: "image",
          mediaType: "image/png",
          title: "Vendor Screenshot",
        },
      ],
    ]);
    expect(harness.logs).toContainEqual({
      message: "Loaded Slack file for intake analysis",
      metadata: {
        file_name: "vendor-screenshot.png",
        file_size_bytes: 42_000,
        file_kind: "image",
        slack_file_id: "F124",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("extracts readable Slack text files for intake analysis", async () => {
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "F125",
        mimetype: "text/csv",
        name: "vendor-details.csv",
        size: 10_000,
        title: "Vendor Details",
      }),
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev137" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          kind: "text",
          text: "contract-content",
          title: "Vendor Details",
        },
      ],
    ]);
    expect(harness.logs).toContainEqual({
      message: "Loaded Slack file for intake analysis",
      metadata: {
        file_name: "vendor-details.csv",
        file_size_bytes: 10_000,
        file_kind: "text",
        slack_file_id: "F125",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("decodes Slack UTF-16 LE text files with a BOM for intake analysis", async () => {
    const document = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("Vendor: Café Legal — 東京\r\nDeadline: Friday", "utf16le"),
    ]);
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "FUtf16",
        mimetype: "text/plain",
        name: "vendor-details.txt",
        size: document.length,
        title: "Vendor Details",
      }),
    });

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvUtf16" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: {
        downloadFile(input): Promise<DownloadedSlackFile> {
          return Promise.resolve({
            content: new Blob([document], { type: "text/plain" }),
            contentType: "text/plain",
            fileName: input.fileName,
            fileSizeBytes: document.length,
          });
        },
      },
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          kind: "text",
          text: "Vendor: Café Legal — 東京\nDeadline: Friday",
          title: "Vendor Details",
        },
      ],
    ]);
  });

  it("extracts plain text from Slack RTF files for intake analysis", async () => {
    const document = Buffer.from(
      String.raw`{\rtf1\ansi Vendor: {\b Caf\'e9 Legal}\par Deadline:\tab Friday\line Budget: $10,000}`,
      "utf8",
    );
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "FRtf",
        mimetype: "application/rtf",
        name: "vendor-contract.rtf",
        size: document.length,
        title: "Vendor Agreement",
      }),
    });

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvRtf" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: {
        downloadFile(input): Promise<DownloadedSlackFile> {
          return Promise.resolve({
            content: new Blob([document], { type: "application/rtf" }),
            contentType: "application/rtf",
            fileName: input.fileName,
            fileSizeBytes: document.length,
          });
        },
      },
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          kind: "text",
          text: "Vendor: Café Legal\nDeadline:\tFriday\nBudget: $10,000",
          title: "Vendor Agreement",
        },
      ],
    ]);
  });

  it("extracts TextEdit RTF text without formatting metadata for intake analysis", async () => {
    const document = Buffer.from(
      String.raw`{\rtf1\ansi\ansicpg1252\cocoartf2761
\cocoatextscaling0\cocoaplatform0{\fonttbl\f0\fswiss\fcharset0 Helvetica;}
{\colortbl;\red255\green255\blue255;}
{\*\expandedcolortbl;;}
\margl1440\margr1440\vieww11520\viewh8400\viewkind0
\pard\tx720\tx1440\pardirnatural\partightenfactor0

\f0\fs24 \cf0 Vendor: Acme\
Deadline: Friday}`,
      "utf8",
    );
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "FTextEditRtf",
        mimetype: "application/rtf",
        name: "vendor-contract.rtf",
        size: document.length,
        title: "Vendor Agreement",
      }),
    });

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvTextEditRtf" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: {
        downloadFile(input): Promise<DownloadedSlackFile> {
          return Promise.resolve({
            content: new Blob([document], { type: "application/rtf" }),
            contentType: "application/rtf",
            fileName: input.fileName,
            fileSizeBytes: document.length,
          });
        },
      },
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          kind: "text",
          text: "Vendor: Acme\nDeadline: Friday",
          title: "Vendor Agreement",
        },
      ],
    ]);
  });

  it("preserves literal RTF text around nested destination groups for intake analysis", async () => {
    const document = Buffer.from(
      [
        String.raw`{\rtf1\ansi Vendor: Acme`,
        String.raw`{\fonttbl{\f0 Hidden font;} Hidden font table;}`,
        String.raw`{\colortbl{\red255 Hidden color;} Hidden color table;}`,
        String.raw`{\stylesheet{\s0 Hidden style;} Hidden style sheet;}`,
        String.raw`{\info{\title Hidden title;} Hidden info;}`,
        String.raw`{\pict{\pngblip Hidden image;} Hidden picture;}`,
        String.raw`{\*\custom{\b Hidden nested text;} Hidden destination;}`,
        String.raw`\fs-24\tx+720\pard\par Path: C:\\Legal\\\{Draft\}\tab Approved\line Hex: \'e9}`,
      ].join("\r\n"),
      "utf8",
    );
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "FNestedRtf",
        mimetype: "application/rtf",
        name: "vendor-contract.rtf",
        size: document.length,
        title: "Vendor Agreement",
      }),
    });

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvNestedRtf" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: {
        downloadFile(input): Promise<DownloadedSlackFile> {
          return Promise.resolve({
            content: new Blob([document], { type: "application/rtf" }),
            contentType: "application/rtf",
            fileName: input.fileName,
            fileSizeBytes: document.length,
          });
        },
      },
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          kind: "text",
          text: "Vendor: Acme\nPath: C:\\Legal\\{Draft}\tApproved\nHex: é",
          title: "Vendor Agreement",
        },
      ],
    ]);
  });

  it("extracts real Slack DOCX text for intake analysis", async () => {
    const document = await readFile(
      new URL("./fixtures/minimal-contract.docx", import.meta.url),
    );
    const mimetype =
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "FDocx",
        mimetype,
        name: "vendor-contract.docx",
        size: document.length,
        title: "Vendor Agreement",
      }),
    });

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvDocx" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: {
        downloadFile(input): Promise<DownloadedSlackFile> {
          return Promise.resolve({
            content: new Blob([document], { type: mimetype }),
            contentType: mimetype,
            fileName: input.fileName,
            fileSizeBytes: document.length,
          });
        },
      },
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          kind: "text",
          text: "Vendor: Café Legal\n\nDeadline: Friday",
          title: "Vendor Agreement",
        },
      ],
    ]);
  });

  it("decodes CP1251 BIFF5 Slack spreadsheets for intake analysis", async () => {
    // Hand-built BIFF5 records: workbook BOF, CP1251 CODEPAGE, BOUNDSHEET,
    // EOF, worksheet BOF, DIMENSIONS (A1), LABEL (CP1251 bytes), EOF.
    // The worksheet starts at byte 39; A1 contains "Привет аб".
    const workbook = Buffer.from(
      [
        "090808000005050000000000",
        "42000200e304",
        "85000d0027000000000006536865657431",
        "0a000000",
        "090808000005100000000000",
        "00020a0000000100000001000000",
        "040211000000000000000900cff0e8e2e5f220e0e1",
        "0a000000",
      ].join(""),
      "hex",
    );
    const harness = createIntakeHarness({
      threadMessages: createSlackFileThreadMessagesForFile({
        id: "F126",
        mimetype: "application/vnd.ms-excel",
        name: "vendor-details.xls",
        size: workbook.length,
        title: "Vendor Details",
      }),
    });

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev138" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents: createProcessedSlackEventStore(),
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: {
        downloadFile(input): Promise<DownloadedSlackFile> {
          return Promise.resolve({
            content: new Blob([workbook]),
            contentType: "application/vnd.ms-excel",
            fileName: input.fileName,
            fileSizeBytes: workbook.length,
          });
        },
      },
      store: harness.store,
    });

    expect(harness.analyzedAttachments).toEqual([
      [
        {
          kind: "text",
          text: "Sheet: Sheet1\nПривет аб",
          title: "Vendor Details",
        },
      ],
    ]);
  });

  it("summarizes Slack thread messages for intake analysis", async () => {
    const harness = createIntakeHarness({
      threadMessages: [
        {
          files: [
            {
              id: "F123",
              is_external: false,
              mimetype: "application/pdf",
              name: "vendor-contract.pdf",
              size: 123_456,
              title: "Vendor Contract",
            },
          ],
          text: "Please review this vendor agreement.",
          ts: "1710000000.000000",
          user: "U123",
        },
        {
          app_id: "A123",
          text: "What is the deadline?",
          ts: "1710000001.000000",
        },
        {
          attachments: [{ fallback: "Drive link" }],
          text: "Here is the Drive link.",
          ts: "1710000002.000000",
          user: "U999",
        },
        {
          text: "Missing timestamp",
          user: "U123",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev132" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.analyzedThreads).toEqual([
      [
        {
          attachmentsCount: 0,
          files: [
            {
              id: "F123",
              isExternal: false,
              mimetype: "application/pdf",
              name: "vendor-contract.pdf",
              size: 123_456,
              title: "Vendor Contract",
              urlPrivate: null,
              urlPrivateDownload: null,
            },
          ],
          filesCount: 1,
          sender: "employee",
          text: "Please review this vendor agreement.",
          ts: "1710000000.000000",
        },
        {
          attachmentsCount: 0,
          files: [],
          filesCount: 0,
          sender: "bot",
          text: "What is the deadline?",
          ts: "1710000001.000000",
        },
        {
          attachmentsCount: 1,
          files: [],
          filesCount: 0,
          sender: "unknown",
          text: "Here is the Drive link.",
          ts: "1710000002.000000",
        },
      ],
    ]);
  });

  it("stores external employee Slack files for skipped attachment state", async () => {
    const harness = createIntakeHarness({
      threadMessages: [
        {
          files: [
            {
              id: "FExternal",
              is_external: true,
              mimetype: "application/pdf",
              name: "external.pdf",
              size: 100,
              title: "External",
            },
          ],
          text: "Here is an external file.",
          ts: "1710000000.000000",
          user: "U123",
        },
        {
          bot_id: "B123",
          files: [
            {
              id: "FBot",
              mimetype: "application/pdf",
              name: "bot.pdf",
              size: 100,
              title: "Bot",
            },
          ],
          text: "Bot file.",
          ts: "1710000001.000000",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev134" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.analyzedThreads).toEqual([
      [
        {
          attachmentsCount: 0,
          files: [
            {
              id: "FExternal",
              isExternal: true,
              mimetype: "application/pdf",
              name: "external.pdf",
              size: 100,
              title: "External",
              urlPrivate: null,
              urlPrivateDownload: null,
            },
          ],
          filesCount: 1,
          sender: "employee",
          text: "Here is an external file.",
          ts: "1710000000.000000",
        },
        {
          attachmentsCount: 0,
          files: [],
          filesCount: 0,
          sender: "bot",
          text: "Bot file.",
          ts: "1710000001.000000",
        },
      ],
    ]);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        slackFileId: "FExternal",
        asana: { status: "pending" },
      },
    ]);
  });

  it("ignores duplicate Slack events", async () => {
    const harness = createIntakeHarness();
    const processedEvents = createProcessedSlackEventStore();
    const message = createDirectMessage();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev125" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message,
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });
    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev125" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message,
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.replies).toHaveLength(1);
    expect(harness.storedRequests).toHaveLength(1);
    expect(harness.logs).toContainEqual({
      message: "Skipped duplicate direct message event for legal intake",
      metadata: {
        event_id: "Ev125",
        thread_ts: "1710000000.000000",
        ts: "1710000000.000000",
      },
    });
  });

  // Include a top-level user to isolate the subtype guard from the user guard.
  const editedMessage: MessageEvent & { user: string } = {
    channel: "D123",
    channel_type: "im",
    event_ts: "1710000010.000000",
    hidden: true,
    message: {
      ...createDirectMessage(),
      edited: { user: "U123", ts: "1710000010.000000" },
      text: "Can Legal review this updated contract?",
    },
    previous_message: createDirectMessage(),
    subtype: "message_changed",
    ts: "1710000010.000000",
    type: "message",
    user: "U123",
  };

  it("ignores a direct message without a user ID", async () => {
    const harness = createIntakeHarness();
    const processedEvents = createProcessedSlackEventStore();
    const message = createDirectMessage();
    // Slack's types require a user, so remove it to model a malformed event.
    Reflect.deleteProperty(message, "user");

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "EvMissingUser" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message,
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.analyzedThreads).toEqual([]);
    expect(harness.replies).toEqual([]);
    expect(harness.storedRequests).toEqual([]);
    expect(harness.savedSlackFileAttachments).toEqual([]);
    expect(harness.driveWorkspaces).toEqual([]);
    expect(harness.asanaTasks).toEqual([]);
    await expect(
      processedEvents.rememberIfNew({
        eventId: "EvMissingUser",
        processedAt: new Date(),
        slackChannelId: "D123",
        slackThreadTs: "1710000000.000000",
      }),
    ).resolves.toBe(true);
  });

  it.each([
    {
      scenario: "non-DM messages",
      message: createDirectMessage({
        channel: "C123",
        channelType: "channel",
      }),
    },
    {
      scenario: "message edits in an IM",
      message: editedMessage,
    },
    {
      scenario: "bot replies with a user and no subtype",
      message: {
        ...createDirectMessage(),
        bot_id: "B123",
        text: "Bot echo",
      },
    },
  ] satisfies { scenario: string; message: MessageEvent }[])(
    "ignores $scenario without marking them processed",
    async ({ message }) => {
      const harness = createIntakeHarness();
      const processedEvents = createProcessedSlackEventStore();

      await handleSlackDirectMessageIntake({
        analysisCache: harness.analysisCache,
        analyzer: harness.analyzer,
        asanaTaskCreator: harness.asanaTaskCreator,
        body: { event_id: "Ev126" },
        driveWorkspaceCreator: harness.driveWorkspaceCreator,
        getThreadMessages: harness.getThreadMessages,
        logger: harness.logger,
        message,
        processedEvents,
        postThreadReply: harness.postThreadReply,
        updateThreadReply: harness.updateThreadReply,
        slackFileDownloader: harness.slackFileDownloader,
        store: harness.store,
      });

      expect(harness.replies).toEqual([]);
      expect(harness.storedRequests).toEqual([]);
      expect(harness.logs).toEqual([]);

      await handleSlackDirectMessageIntake({
        analysisCache: harness.analysisCache,
        analyzer: harness.analyzer,
        asanaTaskCreator: harness.asanaTaskCreator,
        body: { event_id: "Ev126" },
        driveWorkspaceCreator: harness.driveWorkspaceCreator,
        getThreadMessages: harness.getThreadMessages,
        logger: harness.logger,
        message: createDirectMessage(),
        processedEvents,
        postThreadReply: harness.postThreadReply,
        updateThreadReply: harness.updateThreadReply,
        slackFileDownloader: harness.slackFileDownloader,
        store: harness.store,
      });

      expect(harness.replies).toEqual([
        {
          text: "What is the Deadline?",
          thread_ts: "1710000000.000000",
        },
      ]);
      expect(harness.storedRequests).toHaveLength(1);
      expect(harness.logs).toHaveLength(3);
      expect(harness.logs.at(0)?.message).toBe(
        "Received direct message for legal intake",
      );
    },
  );

  it("does not create another Asana task after one is saved", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        deadline: "Friday",
        status: "complete",
      },
      asanaTaskGid: "1201234567890",
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev127" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.asanaTasks).toEqual([]);
    expect(harness.savedAsanaTaskGids).toEqual([]);
    expect(harness.driveWorkspaces).toHaveLength(1);
    expect(harness.asanaNoteUpdates).toMatchObject([
      {
        request: {
          asanaTaskGid: "1201234567890",
          classification: "Contract Review",
          deadline: "Friday",
          department: "Marketing",
          driveDocumentId: "document-123",
          driveFolderId: "folder-123",
          driveAccessReminderRequired: false,
          hasDriveLink: false,
          hasSupportingMaterials: false,
          knownDetails: [],
          needsSupportingMaterials: false,
          requestId: "LEGAL-000001",
          requestingParty: "Jamie",
          slackChannelId: "D123",
          slackRequesterUserId: "U123",
          slackThreadTs: "1710000000.000000",
          status: "complete",
          summary: "Review a contract.",
        },
      },
    ]);
    expect(harness.logs).toContainEqual({
      message: "Skipped Asana task creation for legal intake request",
      metadata: {
        asana_task_gid: "1201234567890",
        handoff_stage: "asana_task_ready",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("does not create another Drive workspace after one is saved", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        deadline: "Friday",
        status: "complete",
      },
      asanaTaskGid: "1201234567890",
      driveDocumentId: "document-123",
      driveDocumentReady: true,
      driveFolderId: "folder-123",
      drivePermissionsReady: true,
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev128" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.asanaTasks).toEqual([]);
    expect(harness.driveWorkspaces).toEqual([]);
    expect(harness.asanaNoteUpdates).toHaveLength(1);
    expect(harness.logs).toContainEqual({
      message: "Skipped Drive workspace creation for legal intake request",
      metadata: {
        drive_document_id: "document-123",
        drive_folder_id: "folder-123",
        handoff_stage: "drive_permissions_ready",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("does not create an Asana task or send final confirmation when Drive fails", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        deadline: "Friday",
        status: "complete",
      },
      driveCreateFails: true,
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev129" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.driveWorkspaces).toHaveLength(1);
    expect(harness.asanaTasks).toEqual([]);
    expect(harness.savedAsanaTaskGids).toEqual([]);
    expect(harness.replies).toEqual([
      {
        text: "I have the details Legal needs, but I couldn't create the Legal workspace yet. Please reply in this thread and I'll retry the handoff.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.logs).toContainEqual({
      message: "Failed to ensure Drive workspace for legal intake request",
      metadata: {
        error: "Drive create failed",
        handoff_stage: "drive_workspace_ready",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("logs Asana creation failure and withholds final confirmation", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        deadline: "Friday",
        status: "complete",
      },
      asanaCreateFails: true,
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev130" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.savedAsanaTaskGids).toEqual([]);
    expect(harness.replies).toEqual([
      {
        text: "I have the details Legal needs and the Legal workspace is ready, but I couldn't assign the Asana task yet. Please reply in this thread and I'll retry the handoff.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.logs).toContainEqual({
      message: "Failed to ensure Asana task for legal intake request",
      metadata: {
        error: "Asana create failed",
        handoff_stage: "asana_task_ready",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("withholds final confirmation when an existing Asana task cannot be enriched", async () => {
    const harness = createIntakeHarness({
      analysis: {
        ...needsDeadlineAnalysis,
        deadline: "Friday",
        status: "complete",
      },
      asanaTaskGid: "1201234567890",
      asanaUpdateFails: true,
      driveDocumentId: "document-123",
      driveDocumentReady: true,
      driveFolderId: "folder-123",
      drivePermissionsReady: true,
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev131" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.asanaNoteUpdates).toHaveLength(1);
    expect(harness.replies).toEqual([
      {
        text: "I have the details Legal needs and the Legal workspace is ready, but I couldn't assign the Asana task yet. Please reply in this thread and I'll retry the handoff.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.logs).toContainEqual({
      message: "Failed to update Asana task notes for legal intake request",
      metadata: {
        error: "Asana update failed",
        handoff_stage: "asana_task_ready",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("copies uploaded Slack files to Asana after the task is ready", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      threadMessages: createSlackFileThreadMessages(),
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev135" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.downloadedSlackFiles).toEqual([
      {
        fileName: "vendor-contract.pdf",
        fileSizeBytes: 123_456,
        urlPrivate:
          "https://files.slack.com/files-pri/T123-F123/vendor-contract.pdf",
        urlPrivateDownload:
          "https://files.slack.com/files-pri/T123-F123/download/vendor-contract.pdf",
      },
    ]);
    expect(harness.asanaAttachmentUploads).toMatchObject([
      {
        contentType: "application/pdf",
        fileName: "vendor-contract.pdf",
        fileSizeBytes: 123_456,
        taskGid: "1201234567890",
      },
    ]);
    await expect(
      harness.asanaAttachmentUploads[0]?.content.text(),
    ).resolves.toBe("contract-content");
    expect(harness.savedSlackFileAttachments).toEqual([
      {
        asana: { status: "uploaded", attachmentGid: "attachment-123" },
        drive: { status: "copied", fileId: "drive-file-123" },
        slackChannelId: "D123",
        slackFileId: "F123",
        slackFileMimetype: "application/pdf",
        slackFileName: "vendor-contract.pdf",
        slackFileSize: 123_456,
        slackThreadTs: "1710000000.000000",
      },
    ]);
    expect(harness.replies).toEqual([
      {
        text: "Thanks, I have the details Legal needs. Request LEGAL-000001 has been assigned to Legal and the workspace has been created.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.logs).toContainEqual({
      message: "Detected Slack files for legal intake request",
      metadata: {
        file_count: 1,
        handoff_stage: "slack_file_attachments_detected",
        request_id: "LEGAL-000001",
        thread_ts: "1710000000.000000",
      },
    });
    expect(harness.logs).toContainEqual({
      message: "Downloaded Slack file for legal intake request",
      metadata: {
        file_name: "vendor-contract.pdf",
        file_size_bytes: 123_456,
        handoff_stage: "slack_file_downloaded",
        request_id: "LEGAL-000001",
        slack_file_id: "F123",
        thread_ts: "1710000000.000000",
      },
    });
    expect(harness.logs).toContainEqual({
      message: "Uploaded Slack file to Asana task for legal intake request",
      metadata: {
        asana_attachment_gid: "attachment-123",
        asana_task_gid: "1201234567890",
        file_name: "vendor-contract.pdf",
        handoff_stage: "slack_file_attachment_uploaded",
        request_id: "LEGAL-000001",
        slack_file_id: "F123",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("skips already-uploaded Slack files on handoff retry", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      threadMessages: createSlackFileThreadMessages(),
    });
    const processedEvents = createProcessedSlackEventStore();
    const message = createDirectMessage();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev136" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message,
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });
    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev137" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message,
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.downloadedSlackFiles).toHaveLength(2);
    expect(harness.asanaAttachmentUploads).toHaveLength(1);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        asana: { status: "uploaded", attachmentGid: "attachment-123" },
      },
    ]);
    expect(harness.logs).toContainEqual({
      message: "Skipped Slack file attachment for legal intake request",
      metadata: {
        asana_attachment_gid: "attachment-123",
        file_name: "vendor-contract.pdf",
        handoff_stage: "slack_file_attachment_skipped",
        request_id: "LEGAL-000001",
        slack_file_id: "F123",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("does not copy Slack files when Drive handoff fails", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      driveCreateFails: true,
      threadMessages: createSlackFileThreadMessages(),
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev138" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.asanaTasks).toEqual([]);
    expect(harness.downloadedSlackFiles).toEqual([
      {
        fileName: "vendor-contract.pdf",
        fileSizeBytes: 123_456,
        urlPrivate:
          "https://files.slack.com/files-pri/T123-F123/vendor-contract.pdf",
        urlPrivateDownload:
          "https://files.slack.com/files-pri/T123-F123/download/vendor-contract.pdf",
      },
    ]);
    expect(harness.asanaAttachmentUploads).toEqual([]);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        asana: { status: "pending" },
      },
    ]);
  });

  it("copies Slack files to Drive and withholds Asana attachments when task creation fails", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      asanaCreateFails: true,
      threadMessages: createSlackFileThreadMessages(),
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev139" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.savedAsanaTaskGids).toEqual([]);
    expect(harness.downloadedSlackFiles).toEqual([
      {
        fileName: "vendor-contract.pdf",
        fileSizeBytes: 123_456,
        urlPrivate:
          "https://files.slack.com/files-pri/T123-F123/vendor-contract.pdf",
        urlPrivateDownload:
          "https://files.slack.com/files-pri/T123-F123/download/vendor-contract.pdf",
      },
    ]);
    expect(harness.driveFileUploads).toHaveLength(1);
    expect(harness.asanaAttachmentUploads).toEqual([]);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        asana: { status: "pending" },
        drive: { status: "copied", fileId: "drive-file-123" },
      },
    ]);
  });

  it("returns retryable messaging when Slack file attachment upload fails", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      asanaAttachmentUploadFails: true,
      threadMessages: createSlackFileThreadMessages(),
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev140" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.savedAsanaTaskGids).toEqual(["1201234567890"]);
    expect(harness.downloadedSlackFiles).toHaveLength(1);
    expect(harness.asanaAttachmentUploads).toHaveLength(1);
    expect(harness.savedSlackFileAttachments).toEqual([
      {
        asana: { status: "failed", reason: "Asana attachment upload failed" },
        drive: { status: "copied", fileId: "drive-file-123" },
        slackChannelId: "D123",
        slackFileId: "F123",
        slackFileMimetype: "application/pdf",
        slackFileName: "vendor-contract.pdf",
        slackFileSize: 123_456,
        slackThreadTs: "1710000000.000000",
      },
    ]);
    expect(harness.replies).toEqual([
      {
        text: "I have the details Legal needs and the Legal workspace is ready, but I couldn't attach all uploaded Slack files yet. Please reply in this thread and I'll retry the handoff.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.logs).toContainEqual({
      message:
        "Failed to upload Slack file to Asana task for legal intake request",
      metadata: {
        error: "Asana attachment upload failed",
        file_name: "vendor-contract.pdf",
        handoff_stage: "slack_file_attachment_failed",
        request_id: "LEGAL-000001",
        slack_file_id: "F123",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("skips unsupported Slack file types without blocking handoff", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      threadMessages: [
        {
          files: [
            {
              id: "FUnsupported",
              mimetype: "video/quicktime",
              name: "product-demo.mov",
              size: 10_000,
              title: "Product Demo",
              url_private:
                "https://files.slack.com/files-pri/T123-FUnsupported/product-demo.mov",
            },
          ],
          text: "Please review this vendor demo.",
          ts: "1710000000.000000",
          user: "U123",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev141" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.downloadedSlackFiles).toEqual([
      {
        fileName: "product-demo.mov",
        fileSizeBytes: 10_000,
        urlPrivate:
          "https://files.slack.com/files-pri/T123-FUnsupported/product-demo.mov",
        urlPrivateDownload: null,
      },
    ]);
    expect(harness.driveFileUploads).toMatchObject([
      {
        contentType: null,
        fileName: "product-demo.mov",
        folderId: "folder-123",
      },
    ]);
    expect(harness.asanaAttachmentUploads).toEqual([]);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        asana: {
          status: "skipped",
          reason: "Slack file type is not supported for automatic Asana upload",
        },
        drive: { status: "copied", fileId: "drive-file-123" },
        slackFileId: "FUnsupported",
      },
    ]);
    expect(harness.replies).toEqual([
      {
        text: "Thanks, I have the details Legal needs. Request LEGAL-000001 has been assigned to Legal and the workspace has been created. I couldn't copy product-demo.mov to Asana, so please add a Google Drive link in this thread if Legal needs it.",
        thread_ts: "1710000000.000000",
      },
    ]);
    expect(harness.logs).toContainEqual({
      message: "Skipped Slack file attachment for legal intake request",
      metadata: {
        file_name: "product-demo.mov",
        handoff_stage: "slack_file_attachment_skipped",
        reason: "Slack file type is not supported for automatic Asana upload",
        request_id: "LEGAL-000001",
        slack_file_id: "FUnsupported",
        thread_ts: "1710000000.000000",
      },
    });
  });

  it("skips external Slack files with persisted state during handoff", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      threadMessages: [
        {
          files: [
            {
              id: "FExternal",
              is_external: true,
              mimetype: "application/pdf",
              name: "external.pdf",
              size: 10_000,
              title: "External",
            },
          ],
          text: "Please review this external file.",
          ts: "1710000000.000000",
          user: "U123",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev142" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.downloadedSlackFiles).toEqual([]);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        asana: {
          status: "skipped",
          reason:
            "External Slack file links cannot be copied to Asana automatically",
        },
        drive: {
          status: "skipped",
          reason:
            "External Slack file links cannot be copied to Drive automatically",
        },
        slackFileId: "FExternal",
      },
    ]);
    expect(harness.replies[0]?.text).toContain(
      "I couldn't copy external.pdf to Asana",
    );
  });

  it("skips oversized Slack files with employee-facing guidance", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      threadMessages: [
        {
          files: [
            {
              id: "FLarge",
              mimetype: "application/pdf",
              name: "large-contract.pdf",
              size: 100 * 1_024 * 1_024 + 1,
              title: "Large Contract",
              url_private:
                "https://files.slack.com/files-pri/T123-FLarge/large-contract.pdf",
            },
          ],
          text: "Please review this large agreement.",
          ts: "1710000000.000000",
          user: "U123",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev143" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.downloadedSlackFiles).toEqual([
      {
        fileName: "large-contract.pdf",
        fileSizeBytes: 104_857_601,
        urlPrivate:
          "https://files.slack.com/files-pri/T123-FLarge/large-contract.pdf",
        urlPrivateDownload: null,
      },
    ]);
    expect(harness.driveFileUploads).toMatchObject([
      {
        contentType: "application/pdf",
        fileName: "large-contract.pdf",
        folderId: "folder-123",
      },
    ]);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        asana: {
          status: "skipped",
          reason: "Slack file is larger than Asana's 100 MB attachment limit",
        },
        drive: { status: "copied", fileId: "drive-file-123" },
        slackFileId: "FLarge",
      },
    ]);
    expect(harness.replies).toEqual([
      {
        text: "Thanks, I have the details Legal needs. Request LEGAL-000001 has been assigned to Legal and the workspace has been created. I couldn't copy large-contract.pdf to Asana, so please add a Google Drive link in this thread if Legal needs it.",
        thread_ts: "1710000000.000000",
      },
    ]);
  });

  it("keeps multi-file handoff retryable when one supported upload fails", async () => {
    const harness = createIntakeHarness({
      analysis: completeContractAnalysis,
      asanaAttachmentUploadFails: true,
      threadMessages: [
        {
          files: [
            {
              id: "FSupported",
              mimetype: "application/pdf",
              name: "contract.pdf",
              size: 123_456,
              title: "Contract",
              url_private:
                "https://files.slack.com/files-pri/T123-FSupported/contract.pdf",
            },
            {
              id: "FUnsupported",
              mimetype: "application/zip",
              name: "archive.zip",
              size: 100,
              title: "Archive",
              url_private:
                "https://files.slack.com/files-pri/T123-FUnsupported/archive.zip",
            },
          ],
          text: "Please review these files.",
          ts: "1710000000.000000",
          user: "U123",
        },
      ],
    });
    const processedEvents = createProcessedSlackEventStore();

    await handleSlackDirectMessageIntake({
      analysisCache: harness.analysisCache,
      analyzer: harness.analyzer,
      asanaTaskCreator: harness.asanaTaskCreator,
      body: { event_id: "Ev144" },
      driveWorkspaceCreator: harness.driveWorkspaceCreator,
      getThreadMessages: harness.getThreadMessages,
      logger: harness.logger,
      message: createDirectMessage(),
      processedEvents,
      postThreadReply: harness.postThreadReply,
      updateThreadReply: harness.updateThreadReply,
      slackFileDownloader: harness.slackFileDownloader,
      store: harness.store,
    });

    expect(harness.downloadedSlackFiles).toHaveLength(2);
    expect(harness.asanaAttachmentUploads).toHaveLength(1);
    expect(harness.savedSlackFileAttachments).toMatchObject([
      {
        asana: { status: "failed", reason: "Asana attachment upload failed" },
        drive: { status: "copied", fileId: "drive-file-123" },
        slackFileId: "FSupported",
      },
      {
        asana: {
          status: "skipped",
          reason: "Slack file type is not supported for automatic Asana upload",
        },
        drive: { status: "copied", fileId: "drive-file-123" },
        slackFileId: "FUnsupported",
      },
    ]);
    expect(harness.replies).toEqual([
      {
        text: "I have the details Legal needs and the Legal workspace is ready, but I couldn't attach all uploaded Slack files yet. Please reply in this thread and I'll retry the handoff.",
        thread_ts: "1710000000.000000",
      },
    ]);
  });
});
