import { App, LogLevel, webApi } from "@slack/bolt";
import type {
  FileShareMessageEvent,
  GenericMessageEvent,
  MessageEvent,
} from "@slack/types";
import mammoth from "mammoth";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { read, set_cptable, utils } from "xlsx";
import * as cptable from "xlsx/dist/cpexcel.full.mjs";

import { createAsanaTaskCreator, type AsanaTaskCreator } from "./asana.js";
import type { RuntimeConfig } from "./config.js";
import { formatUnknownError } from "./errors.js";
import {
  createDriveWorkspaceCreator,
  type DriveWorkspaceCreator,
} from "./drive.js";
import {
  createSlackFileDownloader,
  type DownloadedSlackFile,
  type SlackFileDownloader,
} from "./slack-files.js";
import {
  createOpenAIIntakeAnalyzer,
  intakeFallbackText,
  intakeHoldingText,
  mentionsRequester,
  mentionsSupportingMaterials,
  renderIntakeReply,
  type IntakeAnalysis,
  type IntakeAnalysisAttachment,
  type IntakeAnalyzer,
  type IntakeResponseMetadata,
  type SlackFileMetadata,
  type SlackThreadMessage,
} from "./intake.js";
import {
  createSqliteSlackFileAnalysisCache,
  type SlackFileAnalysisCache,
  createSqliteProcessedSlackEventStore,
  createSqliteLegalRequestStore,
  type LegalRequestRecord,
  type LegalRequestStore,
  type ProcessedSlackEventStore,
  type SlackFileAttachmentKey,
} from "./storage.js";

set_cptable(cptable);

const SLACK_API_TIMEOUT_MS = 30_000;
const SLACK_API_MAX_RETRY_TIME_MS = 5 * 60 * 1_000;

const processedSlackEventRetentionMs = 7 * 24 * 60 * 60 * 1_000;
const maxSlackThreadHistoryPages = 10;
const slackThreadHistoryPageSize = 200;
const maxIntakeAnalysisAttachmentBytes = 32 * 1_024 * 1_024;
const maxExtractedAttachmentTextChars = 120_000;
const maxAttachmentTextCharsBeforeNormalization =
  4 * maxExtractedAttachmentTextChars;
const maxSpreadsheetSheetsForAnalysis = 8;
const maxSpreadsheetSheetCharsForAnalysis = 25_000;
// Rows past 5,000 are not read; data in row 5,000 triggers the truncation note,
// including sheets with exactly 5,000 data rows. Very short rows can yield fewer
// than 25,000 characters for analysis.
const maxSpreadsheetRowsForAnalysis = 5_000;
const attachmentTextTruncationMarker =
  "\n\n[Attachment text truncated for intake analysis.]";
const maxAsanaAttachmentBytes = 100 * 1_024 * 1_024;
const missingReferencedAttachmentFollowUpText =
  "Please attach the referenced supporting materials in Slack or share a Google Drive link.";
const supportedSlackFileExtensions = new Set([
  ".csv",
  ".doc",
  ".docx",
  ".jpeg",
  ".jpg",
  ".pdf",
  ".png",
  ".rtf",
  ".txt",
  ".xls",
  ".xlsx",
]);
const supportedSlackFileMimeTypes = new Set([
  "application/msword",
  "application/pdf",
  "application/rtf",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/jpeg",
  "image/png",
  "text/csv",
  "text/plain",
  "text/rtf",
]);

const logLevelByConfig = {
  debug: LogLevel.DEBUG,
  info: LogLevel.INFO,
  warn: LogLevel.WARN,
  error: LogLevel.ERROR,
} as const satisfies Record<RuntimeConfig["LOG_LEVEL"], LogLevel>;

type SlackEventEnvelope = {
  event_id: string;
};

type SlackThreadReply = {
  text: string;
  thread_ts: string;
};

type SlackThreadMessageSource = {
  app_id?: string;
  attachments?: unknown[];
  bot_id?: string;
  files?: unknown[];
  text?: string;
  ts?: string;
  user?: string;
};

type LoadedSlackThreadMessage = SlackThreadMessage & {
  files: SlackFileMetadata[];
};

const slackRequesterUserSchema = z.looseObject({
  name: z.string().optional(),
  profile: z
    .looseObject({
      display_name: z.string().optional(),
      real_name: z.string().optional(),
    })
    .optional(),
  real_name: z.string().optional(),
});

const slackFileObjectSchema = z.looseObject({
  id: z.string().min(1),
  is_external: z.boolean().optional(),
  mimetype: z.string().optional(),
  mode: z.string().optional(),
  name: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  title: z.string().optional(),
  url_private: z.string().optional(),
  url_private_download: z.string().optional(),
});

type SlackIntakeLogger = {
  error(message: string, metadata?: Record<string, unknown>): void;
  info(message: string, metadata?: Record<string, unknown>): void;
};

type DirectUserMessage = (GenericMessageEvent | FileShareMessageEvent) & {
  channel_type: "im";
  user: string;
};

export type LegalSlackAppRuntime = {
  app: App;
  close(): void;
};

type HandleSlackDirectMessageIntakeOptions = {
  analysisCache: SlackFileAnalysisCache;
  analyzer: IntakeAnalyzer;
  asanaTaskCreator: AsanaTaskCreator;
  body: SlackEventEnvelope;
  driveWorkspaceCreator: DriveWorkspaceCreator;
  getSlackRequesterName?: (options: {
    userId: string;
  }) => Promise<string | null>;
  getThreadMessages: (options: {
    channel: string;
    threadTs: string;
  }) => Promise<SlackThreadMessageSource[]>;
  logger: SlackIntakeLogger;
  message: MessageEvent;
  processedEvents: ProcessedSlackEventStore;
  postThreadReply: (
    message: SlackThreadReply,
  ) => Promise<{ ts: string | null }>;
  updateThreadReply: (message: { text: string; ts: string }) => Promise<void>;
  slackFileDownloader: SlackFileDownloader;
  store: LegalRequestStore;
};

function isDirectUserMessage(
  message: MessageEvent,
): message is DirectUserMessage {
  return (
    (message.subtype === undefined || message.subtype === "file_share") &&
    message.channel_type === "im" &&
    typeof message.user === "string" &&
    !("bot_id" in message)
  );
}

type AcceptedSlackIntakeOptions = HandleSlackDirectMessageIntakeOptions & {
  message: DirectUserMessage;
};

type SlackThreadIntakeState = {
  pending: AcceptedSlackIntakeOptions | null;
};

export function createSlackDirectMessageIntakeHandler(): (
  options: HandleSlackDirectMessageIntakeOptions,
) => Promise<void> {
  const threads = new Map<string, SlackThreadIntakeState>();

  return async (options) => {
    const accepted = await acceptSlackDirectMessageIntake(options);
    if (accepted === null) {
      return;
    }

    const threadTs = accepted.message.thread_ts ?? accepted.message.ts;
    const key = JSON.stringify([accepted.message.channel, threadTs]);
    const active = threads.get(key);
    if (active !== undefined) {
      active.pending = accepted;
      accepted.logger.info(
        "Coalesced direct message event into pending legal intake pass",
        { event_id: accepted.body.event_id, thread_ts: threadTs },
      );
      return;
    }

    const state: SlackThreadIntakeState = { pending: null };
    threads.set(key, state);
    let current: AcceptedSlackIntakeOptions | null = accepted;
    try {
      while (current !== null) {
        try {
          await processSlackDirectMessageIntake(current);
        } catch (error: unknown) {
          current.logger.error(
            "Failed to process direct message for legal intake",
            {
              error: formatUnknownError(error),
              event_id: current.body.event_id,
              thread_ts: threadTs,
            },
          );
        }
        current = state.pending;
        state.pending = null;
      }
    } finally {
      threads.delete(key);
    }
  };
}

export async function handleSlackDirectMessageIntake(
  options: HandleSlackDirectMessageIntakeOptions,
): Promise<void> {
  const accepted = await acceptSlackDirectMessageIntake(options);
  if (accepted !== null) {
    await processSlackDirectMessageIntake(accepted);
  }
}

async function acceptSlackDirectMessageIntake(
  options: HandleSlackDirectMessageIntakeOptions,
): Promise<AcceptedSlackIntakeOptions | null> {
  const { analysisCache, body, logger, message, processedEvents } = options;
  if (!isDirectUserMessage(message)) {
    return null;
  }

  const threadTs = message.thread_ts ?? message.ts;
  const logContext = {
    event_id: body.event_id,
    thread_ts: threadTs,
    ts: message.ts,
  };
  const processedAt = new Date();
  const retentionCutoff = new Date(
    processedAt.getTime() - processedSlackEventRetentionMs,
  );
  const deletedEvents =
    await processedEvents.deleteProcessedBefore(retentionCutoff);

  if (deletedEvents > 0) {
    logger.info("Cleaned up expired Slack event dedupe records", {
      deleted_events: deletedEvents,
      retention_cutoff: retentionCutoff.toISOString(),
      ...logContext,
    });
  }

  try {
    const deletedEntries =
      await analysisCache.deleteCreatedBefore(retentionCutoff);
    if (deletedEntries > 0) {
      logger.info("Cleaned up expired Slack file analysis cache records", {
        deleted_entries: deletedEntries,
        retention_cutoff: retentionCutoff.toISOString(),
        ...logContext,
      });
    }
  } catch (error: unknown) {
    logger.error("Failed to clean up Slack file analysis cache", {
      error_type: error instanceof Error ? "Error" : typeof error,
      ...logContext,
    });
  }

  const isNewEvent = await processedEvents.rememberIfNew({
    eventId: body.event_id,
    processedAt,
    slackChannelId: message.channel,
    slackThreadTs: threadTs,
  });

  if (!isNewEvent) {
    logger.info("Skipped duplicate direct message event for legal intake", {
      ...logContext,
    });
    return null;
  }

  logger.info("Received direct message for legal intake", {
    channel: message.channel,
    ...logContext,
    user: message.user,
  });

  return { ...options, message };
}

async function processSlackDirectMessageIntake({
  analysisCache,
  analyzer,
  asanaTaskCreator,
  body,
  driveWorkspaceCreator,
  getSlackRequesterName,
  getThreadMessages,
  logger,
  message,
  postThreadReply,
  updateThreadReply,
  slackFileDownloader,
  store,
}: AcceptedSlackIntakeOptions): Promise<void> {
  const threadTs = message.thread_ts ?? message.ts;
  const logContext = {
    event_id: body.event_id,
    thread_ts: threadTs,
    ts: message.ts,
  };

  const holdingReply = postHoldingReply().catch((error: unknown) => {
    logger.error("Failed to post legal intake holding reply", {
      error: formatUnknownError(error),
      event_id: body.event_id,
      thread_ts: threadTs,
    });
    return null;
  });

  try {
    const threadMessages = (
      await loadThreadMessages({
        channel: message.channel,
        getThreadMessages,
        logger,
        message,
        threadTs,
      })
    ).filter(
      (threadMessage) =>
        threadMessage.sender !== "bot" ||
        threadMessage.text !== intakeHoldingText,
    );
    const slackFiles = collectSlackFileMetadata(threadMessages);
    const analysisResources = await loadSlackAttachmentsForAnalysis({
      analysisCache,
      logger,
      slackFileDownloader,
      slackFiles,
      threadTs,
    });
    const attachments = analysisResources.map(
      (resource) => resource.attachment,
    );
    const analysisResult = await analyzeThreadForReply({
      analyzer,
      attachments,
      logger,
      threadMessages,
      threadTs,
    });
    let replyText = analysisResult.replyText;

    if (analysisResult.analysis !== null) {
      const slackRequesterName = await loadSlackRequesterName({
        getSlackRequesterName,
        logger,
        userId: message.user,
        ...logContext,
      });
      const analysis = applySlackRequesterNameToAnalysis({
        analysis: analysisResult.analysis,
        slackRequesterName,
      });
      const intakeAnalysis = applySlackAttachmentAvailabilityToAnalysis({
        analysis,
        threadMessages,
      });

      replyText = renderIntakeReply(intakeAnalysis);

      const request = await store.upsertFromIntakeAnalysis({
        analysis: intakeAnalysis,
        slackChannelId: message.channel,
        slackRequesterUserId: message.user,
        slackThreadTs: threadTs,
      });
      if (slackFiles.length > 0) {
        const attachments = await store.upsertPendingSlackFileAttachments({
          files: slackFiles,
          slackChannelId: message.channel,
          slackThreadTs: threadTs,
        });

        logger.info("Stored Slack file attachment metadata", {
          file_count: attachments.length,
          request_id: request.requestId,
          thread_ts: request.slackThreadTs,
        });
      }

      logger.info("Stored legal intake request", {
        request_id: request.requestId,
        status: request.status,
        thread_ts: request.slackThreadTs,
      });

      if (request.status === "complete") {
        logger.info("Legal intake request is ready for handoff", {
          handoff_stage: "handoff_started",
          request_id: request.requestId,
          thread_ts: request.slackThreadTs,
        });

        const handoff = await completeLegalHandoff({
          asanaTaskCreator,
          cachedSlackFiles: new Map(
            analysisResources.flatMap((resource) =>
              resource.downloadedFile === undefined
                ? []
                : [[resource.slackFileId, resource.downloadedFile]],
            ),
          ),
          driveWorkspaceCreator,
          logger,
          request,
          slackFiles,
          slackFileDownloader,
          store,
        });

        logger.info("Legal intake handoff finished", {
          asana_ready: handoff.asanaReady,
          drive_ready: handoff.driveReady,
          handoff_stage: "handoff_finished",
          request_id: handoff.request.requestId,
          thread_ts: handoff.request.slackThreadTs,
        });

        replyText = renderLegalHandoffReply(handoff);
      }
    }

    await replyToIntake(replyText);
  } catch (error: unknown) {
    try {
      await replyToIntake(intakeFallbackText);
    } catch (replyError: unknown) {
      logger.error("Failed to send legal intake fallback reply", {
        error: formatUnknownError(replyError),
        event_id: body.event_id,
        thread_ts: threadTs,
      });
    }
    throw error;
  }

  async function postHoldingReply(): Promise<string | null> {
    const response = await postThreadReply({
      text: intakeHoldingText,
      thread_ts: threadTs,
    });
    return response.ts;
  }

  async function replyToIntake(text: string): Promise<void> {
    const holdingTs = await holdingReply;
    if (holdingTs !== null) {
      try {
        await updateThreadReply({ text, ts: holdingTs });
        return;
      } catch (error: unknown) {
        logger.error("Failed to update legal intake holding reply", {
          error: formatUnknownError(error),
          event_id: body.event_id,
          thread_ts: threadTs,
        });
      }
    }

    await postThreadReply({
      text,
      thread_ts: threadTs,
    });
  }
}

type SlackThreadRepliesClient = {
  conversations: Pick<App["client"]["conversations"], "replies">;
};

type SlackThreadMessagesResult = {
  messages: SlackThreadMessageSource[];
  pageCount: number;
  truncated: boolean;
};

export async function fetchSlackThreadMessages(
  client: SlackThreadRepliesClient,
  { channel, threadTs }: { channel: string; threadTs: string },
): Promise<SlackThreadMessagesResult> {
  const messages: SlackThreadMessageSource[] = [];
  const collectedTimestamps = new Set<string>();
  let cursor: string | undefined;
  let pageCount = 0;

  while (pageCount < maxSlackThreadHistoryPages) {
    const response = await client.conversations.replies({
      channel,
      ...(cursor === undefined ? {} : { cursor }),
      limit: slackThreadHistoryPageSize,
      ts: threadTs,
    });
    for (const message of response.messages ?? []) {
      if (message.ts !== undefined) {
        if (collectedTimestamps.has(message.ts)) {
          continue;
        }
        collectedTimestamps.add(message.ts);
      }
      messages.push(message);
    }
    pageCount += 1;
    cursor = response.response_metadata?.next_cursor;

    if (cursor === undefined || cursor.length === 0) {
      return { messages, pageCount, truncated: false };
    }
  }

  return { messages, pageCount, truncated: true };
}

export function createSlackClientOptions(): webApi.WebClientOptions {
  return {
    timeout: SLACK_API_TIMEOUT_MS,
    retryConfig: {
      ...webApi.retryPolicies.fiveRetriesInFiveMinutes,
      maxRetryTime: SLACK_API_MAX_RETRY_TIME_MS,
    },
  };
}

export function createLegalSlackAppRuntime(
  config: RuntimeConfig,
): LegalSlackAppRuntime {
  const app = new App({
    appToken: config.SLACK_APP_TOKEN,
    clientOptions: createSlackClientOptions(),
    logLevel: logLevelByConfig[config.LOG_LEVEL],
    signingSecret: config.SLACK_SIGNING_SECRET,
    socketMode: true,
    token: config.SLACK_BOT_TOKEN,
  });
  const analyzer = createOpenAIIntakeAnalyzer(config);
  const asanaTaskCreator = createAsanaTaskCreator(config);
  const driveWorkspaceCreator = createDriveWorkspaceCreator(config);
  const slackFileDownloader = createSlackFileDownloader(config);
  const processedEvents = createSqliteProcessedSlackEventStore(
    config.SQLITE_DB_PATH,
  );
  const store = createSqliteLegalRequestStore(config.SQLITE_DB_PATH);
  const analysisCache = createSqliteSlackFileAnalysisCache(
    config.SQLITE_DB_PATH,
  );

  const handleIntake = createSlackDirectMessageIntakeHandler();

  app.message(({ body, client, logger, message }) => {
    return handleIntake({
      analysisCache,
      analyzer,
      asanaTaskCreator,
      body,
      driveWorkspaceCreator,
      getSlackRequesterName: async ({ userId }) => {
        const response = await client.users.info({ user: userId });

        return determineSlackRequesterName(response.user);
      },
      getThreadMessages: async ({ channel, threadTs }) => {
        const result = await fetchSlackThreadMessages(client, {
          channel,
          threadTs,
        });

        if (result.truncated) {
          logger.info("Slack thread exceeded the intake history limit", {
            thread_ts: threadTs,
            page_count: result.pageCount,
          });
        }

        return result.messages;
      },
      logger,
      message,
      processedEvents,
      postThreadReply: async (reply) => {
        const response = await client.chat.postMessage({
          channel: message.channel,
          ...reply,
        });
        return { ts: response.ts ?? null };
      },
      updateThreadReply: async (reply) => {
        await client.chat.update({ channel: message.channel, ...reply });
      },
      slackFileDownloader,
      store,
    });
  });

  return {
    app,
    close() {
      analysisCache.close();
      processedEvents.close();
      store.close();
    },
  };
}

type LegalHandoffResult = {
  attachmentsReady: boolean;
  request: LegalRequestRecord;
  skippedAttachmentNames: string[];
} & (
  | { driveReady: false; asanaReady: false }
  | { driveReady: true; asanaReady: boolean }
);

type EnsureAsanaTaskResult = {
  ready: boolean;
  request: LegalRequestRecord;
};

type SlackAnalysisResource = {
  attachment: IntakeAnalysisAttachment;
  downloadedFile?: DownloadedSlackFile;
  slackFileId: string;
};

type SlackAnalysisFileKind =
  "docx" | "image" | "pdf" | "spreadsheet" | "text" | "unsupported";

async function completeLegalHandoff({
  asanaTaskCreator,
  cachedSlackFiles,
  driveWorkspaceCreator,
  logger,
  request,
  slackFiles,
  slackFileDownloader,
  store,
}: {
  asanaTaskCreator: AsanaTaskCreator;
  cachedSlackFiles: Map<string, DownloadedSlackFile>;
  driveWorkspaceCreator: DriveWorkspaceCreator;
  logger: SlackIntakeLogger;
  request: LegalRequestRecord;
  slackFiles: SlackFileMetadata[];
  slackFileDownloader: SlackFileDownloader;
  store: LegalRequestStore;
}): Promise<LegalHandoffResult> {
  let currentRequest = await ensureDriveWorkspace({
    driveWorkspaceCreator,
    logger,
    request,
    store,
  });
  if (!hasDriveWorkspace(currentRequest)) {
    return {
      asanaReady: false,
      attachmentsReady: false,
      driveReady: false,
      request: currentRequest,
      skippedAttachmentNames: [],
    };
  }

  const driveAttachmentsReady = await copySlackFilesToDriveFolder({
    cachedSlackFiles,
    driveWorkspaceCreator,
    logger,
    request: currentRequest,
    slackFileDownloader,
    slackFiles,
    store,
  });
  const asanaResult = await ensureAsanaTask({
    asanaTaskCreator,
    logger,
    request: currentRequest,
    store,
  });
  currentRequest = asanaResult.request;

  if (!asanaResult.ready) {
    return {
      asanaReady: false,
      attachmentsReady: driveAttachmentsReady,
      driveReady: true,
      request: currentRequest,
      skippedAttachmentNames: [],
    };
  }

  const attachmentResult = await copySlackFilesToAsanaTask({
    asanaTaskCreator,
    cachedSlackFiles,
    logger,
    request: currentRequest,
    slackFileDownloader,
    slackFiles,
    store,
  });

  return {
    asanaReady: true,
    attachmentsReady: driveAttachmentsReady && attachmentResult.ready,
    driveReady: true,
    request: currentRequest,
    skippedAttachmentNames: attachmentResult.skippedAttachmentNames,
  };
}

async function copySlackFilesToDriveFolder({
  cachedSlackFiles,
  driveWorkspaceCreator,
  logger,
  request,
  slackFileDownloader,
  slackFiles,
  store,
}: {
  cachedSlackFiles: Map<string, DownloadedSlackFile>;
  driveWorkspaceCreator: DriveWorkspaceCreator;
  logger: SlackIntakeLogger;
  request: LegalRequestRecord;
  slackFileDownloader: SlackFileDownloader;
  slackFiles: SlackFileMetadata[];
  store: LegalRequestStore;
}): Promise<boolean> {
  if (request.driveFolderId === null) {
    return false;
  }

  const attachments = await store.listSlackFileAttachments({
    slackChannelId: request.slackChannelId,
    slackThreadTs: request.slackThreadTs,
  });

  if (attachments.length === 0) {
    return true;
  }

  const slackFilesById = new Map<string, SlackFileMetadata>(
    slackFiles.map((file) => [file.id, file]),
  );
  let ready = true;

  for (const attachment of attachments) {
    if (attachment.drive.status === "copied") {
      logger.info("Skipped Slack file Drive copy for legal intake request", {
        drive_file_id: attachment.drive.fileId,
        file_name: attachment.slackFileName,
        handoff_stage: "slack_file_drive_copy_skipped",
        request_id: request.requestId,
        slack_file_id: attachment.slackFileId,
        thread_ts: request.slackThreadTs,
      });
      continue;
    }

    if (attachment.drive.status === "skipped") {
      continue;
    }

    const slackFile = slackFilesById.get(attachment.slackFileId);

    if (slackFile === undefined) {
      await markSlackFileAttachmentCopyFailed({
        attachment,
        failureReason: "Slack file metadata is unavailable for retry",
        logger,
        request,
        store,
        target: "Drive",
      });
      ready = false;
      continue;
    }

    if (slackFile.isExternal) {
      await markSlackFileAttachmentCopySkipped({
        attachment,
        failureReason:
          "External Slack file links cannot be copied to Drive automatically",
        logger,
        request,
        store,
        target: "Drive",
      });
      continue;
    }

    try {
      const cachedSlackFile = cachedSlackFiles.get(slackFile.id);
      const downloadedFile =
        cachedSlackFile ??
        (await slackFileDownloader.downloadFile({
          fileName: slackFile.name,
          fileSizeBytes: slackFile.size,
          urlPrivate: slackFile.urlPrivate,
          urlPrivateDownload: slackFile.urlPrivateDownload,
        }));

      logger.info("Downloaded Slack file for legal intake request", {
        file_name: attachment.slackFileName,
        file_size_bytes: attachment.slackFileSize,
        handoff_stage: "slack_file_downloaded",
        request_id: request.requestId,
        slack_file_id: attachment.slackFileId,
        thread_ts: request.slackThreadTs,
      });

      const uploadedFile = await driveWorkspaceCreator.uploadFile({
        content: downloadedFile.content,
        contentType: downloadedFile.contentType,
        fileName: downloadedFile.fileName,
        folderId: request.driveFolderId,
      });

      await store.markSlackFileAttachmentCopiedToDrive({
        driveFileId: uploadedFile.id,
        slackChannelId: attachment.slackChannelId,
        slackFileId: attachment.slackFileId,
        slackThreadTs: attachment.slackThreadTs,
      });

      logger.info(
        "Uploaded Slack file to Drive folder for legal intake request",
        {
          drive_file_id: uploadedFile.id,
          drive_folder_id: request.driveFolderId,
          file_name: attachment.slackFileName,
          handoff_stage: "slack_file_drive_copy_uploaded",
          request_id: request.requestId,
          slack_file_id: attachment.slackFileId,
          thread_ts: request.slackThreadTs,
        },
      );
    } catch (error: unknown) {
      await markSlackFileAttachmentCopyFailed({
        attachment,
        failureReason: formatUnknownError(error),
        logger,
        request,
        store,
        target: "Drive",
      });
      ready = false;
    }
  }

  return ready;
}

async function copySlackFilesToAsanaTask({
  asanaTaskCreator,
  cachedSlackFiles,
  logger,
  request,
  slackFileDownloader,
  slackFiles,
  store,
}: {
  asanaTaskCreator: AsanaTaskCreator;
  cachedSlackFiles: Map<string, DownloadedSlackFile>;
  logger: SlackIntakeLogger;
  request: LegalRequestRecord;
  slackFileDownloader: SlackFileDownloader;
  slackFiles: SlackFileMetadata[];
  store: LegalRequestStore;
}): Promise<{ ready: boolean; skippedAttachmentNames: string[] }> {
  if (request.asanaTaskGid === null) {
    return { ready: false, skippedAttachmentNames: [] };
  }

  const attachments = await store.listSlackFileAttachments({
    slackChannelId: request.slackChannelId,
    slackThreadTs: request.slackThreadTs,
  });

  if (attachments.length === 0) {
    return { ready: true, skippedAttachmentNames: [] };
  }

  logger.info("Detected Slack files for legal intake request", {
    file_count: attachments.length,
    handoff_stage: "slack_file_attachments_detected",
    request_id: request.requestId,
    thread_ts: request.slackThreadTs,
  });

  const slackFilesById = new Map<string, SlackFileMetadata>(
    slackFiles.map((file) => [file.id, file]),
  );
  let ready = true;
  const skippedAttachmentNames: string[] = [];

  for (const attachment of attachments) {
    if (attachment.asana.status === "uploaded") {
      logger.info("Skipped Slack file attachment for legal intake request", {
        asana_attachment_gid: attachment.asana.attachmentGid,
        file_name: attachment.slackFileName,
        handoff_stage: "slack_file_attachment_skipped",
        request_id: request.requestId,
        slack_file_id: attachment.slackFileId,
        thread_ts: request.slackThreadTs,
      });
      continue;
    }

    if (attachment.asana.status === "skipped") {
      skippedAttachmentNames.push(attachment.slackFileName);
      logger.info("Skipped Slack file attachment for legal intake request", {
        file_name: attachment.slackFileName,
        handoff_stage: "slack_file_attachment_skipped",
        reason: attachment.asana.reason,
        request_id: request.requestId,
        slack_file_id: attachment.slackFileId,
        thread_ts: request.slackThreadTs,
      });
      continue;
    }

    const slackFile = slackFilesById.get(attachment.slackFileId);

    if (slackFile === undefined) {
      await markSlackFileAttachmentCopyFailed({
        attachment,
        failureReason: "Slack file metadata is unavailable for retry",
        logger,
        request,
        store,
        target: "Asana",
      });
      ready = false;
      continue;
    }

    const policyDecision = evaluateSlackFileAttachmentPolicy(slackFile);

    if (policyDecision.status === "skip") {
      await markSlackFileAttachmentCopySkipped({
        attachment,
        failureReason: policyDecision.reason,
        logger,
        request,
        store,
        target: "Asana",
      });
      skippedAttachmentNames.push(attachment.slackFileName);
      continue;
    }

    try {
      const cachedSlackFile = cachedSlackFiles.get(slackFile.id);
      const downloadedFile =
        cachedSlackFile ??
        (await slackFileDownloader.downloadFile({
          fileName: slackFile.name,
          fileSizeBytes: slackFile.size,
          urlPrivate: slackFile.urlPrivate,
          urlPrivateDownload: slackFile.urlPrivateDownload,
        }));

      logger.info("Downloaded Slack file for legal intake request", {
        file_name: attachment.slackFileName,
        file_size_bytes: attachment.slackFileSize,
        handoff_stage: "slack_file_downloaded",
        request_id: request.requestId,
        slack_file_id: attachment.slackFileId,
        thread_ts: request.slackThreadTs,
      });

      const uploadedAttachment = await asanaTaskCreator.uploadAttachment({
        content: downloadedFile.content,
        contentType: downloadedFile.contentType,
        fileName: downloadedFile.fileName,
        fileSizeBytes: downloadedFile.fileSizeBytes,
        taskGid: request.asanaTaskGid,
      });

      await store.markSlackFileAttachmentUploadedToAsana({
        asanaAttachmentGid: uploadedAttachment.gid,
        slackChannelId: attachment.slackChannelId,
        slackFileId: attachment.slackFileId,
        slackThreadTs: attachment.slackThreadTs,
      });

      logger.info(
        "Uploaded Slack file to Asana task for legal intake request",
        {
          asana_attachment_gid: uploadedAttachment.gid,
          asana_task_gid: request.asanaTaskGid,
          file_name: attachment.slackFileName,
          handoff_stage: "slack_file_attachment_uploaded",
          request_id: request.requestId,
          slack_file_id: attachment.slackFileId,
          thread_ts: request.slackThreadTs,
        },
      );
    } catch (error: unknown) {
      await markSlackFileAttachmentCopyFailed({
        attachment,
        failureReason: formatUnknownError(error),
        logger,
        request,
        store,
        target: "Asana",
      });
      ready = false;
    }
  }

  return { ready, skippedAttachmentNames };
}

function evaluateSlackFileAttachmentPolicy(
  slackFile: SlackFileMetadata,
): { status: "copy" } | { reason: string; status: "skip" } {
  if (slackFile.isExternal) {
    return {
      reason:
        "External Slack file links cannot be copied to Asana automatically",
      status: "skip",
    };
  }

  if (slackFile.size !== null && slackFile.size > maxAsanaAttachmentBytes) {
    return {
      reason: "Slack file is larger than Asana's 100 MB attachment limit",
      status: "skip",
    };
  }

  if (!isSupportedSlackFileType(slackFile)) {
    return {
      reason: "Slack file type is not supported for automatic Asana upload",
      status: "skip",
    };
  }

  return { status: "copy" };
}

function isSupportedSlackFileType(slackFile: SlackFileMetadata): boolean {
  if (
    slackFile.mimetype !== null &&
    supportedSlackFileMimeTypes.has(slackFile.mimetype.toLowerCase())
  ) {
    return true;
  }

  const fileExtension = getFileExtension(slackFile.name);

  return (
    fileExtension !== null && supportedSlackFileExtensions.has(fileExtension)
  );
}

function getFileExtension(fileName: string): string | null {
  const extensionStart = fileName.lastIndexOf(".");

  if (extensionStart <= 0 || extensionStart === fileName.length - 1) {
    return null;
  }

  return fileName.slice(extensionStart).toLowerCase();
}

async function markSlackFileAttachmentCopySkipped({
  attachment,
  failureReason,
  logger,
  request,
  store,
  target,
}: {
  attachment: SlackFileAttachmentKey & { slackFileName: string };
  failureReason: string;
  logger: SlackIntakeLogger;
  request: LegalRequestRecord;
  store: LegalRequestStore;
  target: "Asana" | "Drive";
}): Promise<void> {
  const input = {
    failureReason,
    slackChannelId: attachment.slackChannelId,
    slackFileId: attachment.slackFileId,
    slackThreadTs: attachment.slackThreadTs,
  };
  if (target === "Drive") {
    await store.markSlackFileAttachmentSkippedForDrive(input);
  } else {
    await store.markSlackFileAttachmentSkippedForAsana(input);
  }

  logger.info("Skipped Slack file attachment for legal intake request", {
    file_name: attachment.slackFileName,
    handoff_stage: "slack_file_attachment_skipped",
    reason: failureReason,
    request_id: request.requestId,
    slack_file_id: attachment.slackFileId,
    thread_ts: request.slackThreadTs,
  });
}

async function markSlackFileAttachmentCopyFailed({
  attachment,
  failureReason,
  logger,
  request,
  store,
  target,
}: {
  attachment: SlackFileAttachmentKey & { slackFileName: string };
  failureReason: string;
  logger: SlackIntakeLogger;
  request: LegalRequestRecord;
  store: LegalRequestStore;
  target: "Asana" | "Drive";
}): Promise<void> {
  const input = {
    failureReason,
    slackChannelId: attachment.slackChannelId,
    slackFileId: attachment.slackFileId,
    slackThreadTs: attachment.slackThreadTs,
  };
  if (target === "Drive") {
    await store.markSlackFileAttachmentFailedForDrive(input);
  } else {
    await store.markSlackFileAttachmentFailedForAsana(input);
  }

  logger.error(
    target === "Asana"
      ? "Failed to upload Slack file to Asana task for legal intake request"
      : "Failed to upload Slack file to Drive for legal intake request",
    {
      error: failureReason,
      file_name: attachment.slackFileName,
      handoff_stage:
        target === "Asana"
          ? "slack_file_attachment_failed"
          : "slack_file_drive_copy_failed",
      request_id: request.requestId,
      slack_file_id: attachment.slackFileId,
      thread_ts: request.slackThreadTs,
    },
  );
}

async function ensureAsanaTask({
  asanaTaskCreator,
  logger,
  request,
  store,
}: {
  asanaTaskCreator: AsanaTaskCreator;
  logger: SlackIntakeLogger;
  request: LegalRequestRecord;
  store: LegalRequestStore;
}): Promise<EnsureAsanaTaskResult> {
  if (request.asanaTaskGid !== null) {
    logger.info("Skipped Asana task creation for legal intake request", {
      asana_task_gid: request.asanaTaskGid,
      handoff_stage: "asana_task_ready",
      request_id: request.requestId,
      thread_ts: request.slackThreadTs,
    });

    let ready = true;

    try {
      await asanaTaskCreator.updateTaskNotes({
        request,
      });

      if (!request.asanaFollowersReady) {
        await asanaTaskCreator.addFollower({ taskGid: request.asanaTaskGid });
        request = await store.markAsanaFollowersReady({
          slackChannelId: request.slackChannelId,
          slackThreadTs: request.slackThreadTs,
        });
      }

      logger.info("Updated Asana task notes for legal intake request", {
        asana_task_gid: request.asanaTaskGid,
        handoff_stage: "asana_task_ready",
        request_id: request.requestId,
        thread_ts: request.slackThreadTs,
      });
    } catch (error: unknown) {
      logger.error(
        "Failed to update Asana task notes for legal intake request",
        {
          error: formatUnknownError(error),
          handoff_stage: "asana_task_ready",
          request_id: request.requestId,
          thread_ts: request.slackThreadTs,
        },
      );
      ready = false;
    }

    return { ready: ready && request.asanaFollowersReady, request };
  }

  try {
    const task = await asanaTaskCreator.ensureTask({
      request,
    });
    let updatedRequest = await store.saveAsanaTaskGid({
      asanaTaskGid: task.gid,
      slackChannelId: request.slackChannelId,
      slackThreadTs: request.slackThreadTs,
    });

    logger.info("Ensured Asana task for legal intake request", {
      asana_task_gid: task.gid,
      handoff_stage: "asana_task_ready",
      request_id: request.requestId,
      thread_ts: request.slackThreadTs,
    });

    if (!updatedRequest.asanaFollowersReady) {
      await asanaTaskCreator.addFollower({ taskGid: task.gid });
      updatedRequest = await store.markAsanaFollowersReady({
        slackChannelId: updatedRequest.slackChannelId,
        slackThreadTs: updatedRequest.slackThreadTs,
      });
      logger.info("Ensured Asana task followers for legal intake request", {
        asana_task_gid: task.gid,
        handoff_stage: "asana_followers_ready",
        request_id: request.requestId,
        thread_ts: request.slackThreadTs,
      });
    }

    return { ready: true, request: updatedRequest };
  } catch (error: unknown) {
    logger.error("Failed to ensure Asana task for legal intake request", {
      error: formatUnknownError(error),
      handoff_stage: "asana_task_ready",
      request_id: request.requestId,
      thread_ts: request.slackThreadTs,
    });

    return { ready: false, request };
  }
}

async function ensureDriveWorkspace({
  driveWorkspaceCreator,
  logger,
  request,
  store,
}: {
  driveWorkspaceCreator: DriveWorkspaceCreator;
  logger: SlackIntakeLogger;
  request: LegalRequestRecord;
  store: LegalRequestStore;
}): Promise<LegalRequestRecord> {
  if (hasDriveWorkspace(request)) {
    logger.info("Skipped Drive workspace creation for legal intake request", {
      drive_document_id: request.driveDocumentId,
      drive_folder_id: request.driveFolderId,
      handoff_stage: "drive_permissions_ready",
      request_id: request.requestId,
      thread_ts: request.slackThreadTs,
    });
    return request;
  }

  try {
    const workspace = await driveWorkspaceCreator.createWorkspace({
      request,
      store,
    });

    logger.info("Ensured Drive workspace for legal intake request", {
      drive_document_id: workspace.documentId,
      drive_folder_id: workspace.folderId,
      handoff_stage: "drive_permissions_ready",
      request_id: request.requestId,
      thread_ts: request.slackThreadTs,
    });

    return workspace.request;
  } catch (error: unknown) {
    logger.error("Failed to ensure Drive workspace for legal intake request", {
      error: formatUnknownError(error),
      handoff_stage: "drive_workspace_ready",
      request_id: request.requestId,
      thread_ts: request.slackThreadTs,
    });

    return request;
  }
}

function hasDriveWorkspace(request: LegalRequestRecord): boolean {
  return (
    request.driveFolderId !== null &&
    request.driveDocumentId !== null &&
    request.driveDocumentReady &&
    request.drivePermissionsReady
  );
}

function renderLegalHandoffReply({
  asanaReady,
  attachmentsReady,
  driveReady,
  request,
  skippedAttachmentNames,
}: LegalHandoffResult): string {
  if (asanaReady && attachmentsReady) {
    if (skippedAttachmentNames.length > 0) {
      return `Thanks, I have the details Legal needs. Request ${request.requestId} has been assigned to Legal and the workspace has been created. I couldn't copy ${formatSkippedAttachmentNames(skippedAttachmentNames)} to Asana, so please add a Google Drive link in this thread if Legal needs it.`;
    }

    return `Thanks, I have the details Legal needs. Request ${request.requestId} has been assigned to Legal and the workspace has been created.`;
  }

  if (!driveReady) {
    return "I have the details Legal needs, but I couldn't create the Legal workspace yet. Please reply in this thread and I'll retry the handoff.";
  }

  if (asanaReady && !attachmentsReady) {
    return "I have the details Legal needs and the Legal workspace is ready, but I couldn't attach all uploaded Slack files yet. Please reply in this thread and I'll retry the handoff.";
  }

  return "I have the details Legal needs and the Legal workspace is ready, but I couldn't assign the Asana task yet. Please reply in this thread and I'll retry the handoff.";
}

function formatSkippedAttachmentNames(fileNames: string[]): string {
  if (fileNames.length === 1) {
    const fileName = fileNames[0];

    if (fileName === undefined) {
      return "1 uploaded file";
    }

    return fileName;
  }

  return `${fileNames.length.toString()} uploaded files`;
}

async function loadSlackRequesterName({
  event_id,
  getSlackRequesterName,
  logger,
  thread_ts,
  ts,
  userId,
}: {
  event_id: string;
  getSlackRequesterName:
    ((options: { userId: string }) => Promise<string | null>) | undefined;
  logger: SlackIntakeLogger;
  thread_ts: string;
  ts: string;
  userId: string;
}): Promise<string | null> {
  if (getSlackRequesterName === undefined) {
    return null;
  }

  try {
    return await getSlackRequesterName({ userId });
  } catch (error: unknown) {
    logger.error("Failed to load Slack requester profile for legal intake", {
      error: formatUnknownError(error),
      event_id,
      thread_ts,
      ts,
      user: userId,
    });

    return null;
  }
}

function applySlackRequesterNameToAnalysis({
  analysis,
  slackRequesterName,
}: {
  analysis: IntakeAnalysis;
  slackRequesterName: string | null;
}): IntakeAnalysis {
  if (slackRequesterName === null) {
    return analysis;
  }

  const followUpQuestions = analysis.followUpQuestions.filter(
    (question) => !mentionsRequester(question),
  );
  const status =
    analysis.status === "needs_more_info" &&
    analysis.department !== null &&
    analysis.deadline !== null &&
    followUpQuestions.length === 0 &&
    (!analysis.needsSupportingMaterials || analysis.hasSupportingMaterials) &&
    !analysis.driveAccessReminderRequired
      ? "complete"
      : analysis.status;

  return {
    ...analysis,
    followUpQuestions,
    requestingParty: slackRequesterName,
    status,
  };
}

export function applySlackAttachmentAvailabilityToAnalysis({
  analysis,
  threadMessages,
}: {
  analysis: IntakeAnalysis;
  threadMessages: SlackThreadMessage[];
}): IntakeAnalysis {
  if (
    analysis.hasDriveLink ||
    hasEmployeeSlackFiles(threadMessages) ||
    !employeeMentionsReferencedAttachment(threadMessages)
  ) {
    return analysis;
  }

  const followUpQuestions = analysis.followUpQuestions.some((question) =>
    mentionsSupportingMaterials(question),
  )
    ? analysis.followUpQuestions
    : [...analysis.followUpQuestions, missingReferencedAttachmentFollowUpText];

  return {
    ...analysis,
    followUpQuestions,
    hasSupportingMaterials: false,
    needsSupportingMaterials: true,
    status: "needs_more_info",
  };
}

function hasEmployeeSlackFiles(threadMessages: SlackThreadMessage[]): boolean {
  return threadMessages.some(
    (threadMessage) =>
      threadMessage.sender === "employee" && threadMessage.filesCount > 0,
  );
}

function employeeMentionsReferencedAttachment(
  threadMessages: SlackThreadMessage[],
): boolean {
  return threadMessages.some(
    (threadMessage) =>
      threadMessage.sender === "employee" &&
      mentionsReferencedAttachment(threadMessage.text),
  );
}

function mentionsReferencedAttachment(text: string): boolean {
  return /\b(?:attach(?:ed|ing|ment|ments)?|upload(?:ed|ing)?|enclosed)\b/i.test(
    text,
  );
}

function determineSlackRequesterName(user: unknown): string | null {
  const parsedUser = slackRequesterUserSchema.safeParse(user);

  if (!parsedUser.success) {
    return null;
  }

  const nameCandidates = [
    parsedUser.data.profile?.real_name,
    parsedUser.data.real_name,
    parsedUser.data.profile?.display_name,
    parsedUser.data.name,
  ];

  for (const nameCandidate of nameCandidates) {
    const name = nameCandidate?.trim();

    if (name !== undefined && name.length > 0) {
      return name;
    }
  }

  return null;
}

async function loadThreadMessages({
  channel,
  getThreadMessages,
  logger,
  message,
  threadTs,
}: {
  channel: string;
  getThreadMessages: (options: {
    channel: string;
    threadTs: string;
  }) => Promise<SlackThreadMessageSource[]>;
  logger: SlackIntakeLogger;
  message: DirectUserMessage;
  threadTs: string;
}): Promise<LoadedSlackThreadMessage[]> {
  try {
    const messages = await getThreadMessages({ channel, threadTs });
    const threadMessages = messages.flatMap((threadMessage) =>
      toSlackThreadMessage(threadMessage, message.user),
    );

    if (threadMessages.length > 0) {
      return threadMessages;
    }
  } catch (error: unknown) {
    logger.error("Failed to load Slack thread for legal intake", {
      error: formatUnknownError(error),
      thread_ts: threadTs,
    });
  }

  return toSlackThreadMessage(
    {
      text: message.text ?? "",
      ts: message.ts,
      user: message.user,
    },
    message.user,
  );
}

async function analyzeThreadForReply({
  analyzer,
  attachments,
  logger,
  threadMessages,
  threadTs,
}: {
  analyzer: IntakeAnalyzer;
  attachments: IntakeAnalysisAttachment[];
  logger: SlackIntakeLogger;
  threadMessages: SlackThreadMessage[];
  threadTs: string;
}): Promise<{ analysis: IntakeAnalysis | null; replyText: string }> {
  try {
    let metadata: IntakeResponseMetadata | undefined;
    const analysis = await analyzer.analyze({
      attachments,
      threadMessages,
      onResponse: (responseMetadata) => {
        metadata = responseMetadata;
      },
    });

    logger.info("Analyzed legal intake thread", {
      classification: analysis.classification,
      response_id: metadata?.responseId,
      latency_ms: metadata?.latencyMs,
      input_tokens: metadata?.usage?.input_tokens,
      cached_input_tokens: metadata?.usage?.input_tokens_details.cached_tokens,
      output_tokens: metadata?.usage?.output_tokens,
      reasoning_tokens: metadata?.usage?.output_tokens_details.reasoning_tokens,
      status: analysis.status,
      thread_ts: threadTs,
    });

    return {
      analysis,
      replyText: renderIntakeReply(analysis),
    };
  } catch (error: unknown) {
    logger.error("Failed to analyze legal intake thread", {
      error: formatUnknownError(error),
      thread_ts: threadTs,
    });

    return {
      analysis: null,
      replyText: intakeFallbackText,
    };
  }
}

export async function loadSlackAttachmentsForAnalysis({
  analysisCache,
  logger,
  slackFileDownloader,
  slackFiles,
  threadTs,
}: {
  analysisCache: SlackFileAnalysisCache;
  logger: SlackIntakeLogger;
  slackFileDownloader: SlackFileDownloader;
  slackFiles: SlackFileMetadata[];
  threadTs: string;
}): Promise<SlackAnalysisResource[]> {
  const resources: SlackAnalysisResource[] = [];
  let encodedBytes = 0;

  for (const slackFile of slackFiles) {
    const readability = evaluateSlackFileAnalysisPolicy(
      slackFile,
      getSlackAnalysisFileKind(slackFile),
    );

    if (readability.status === "skip") {
      if (isSupportedSlackFileType(slackFile)) {
        logger.info("Skipped Slack file for intake analysis", {
          file_name: slackFile.name,
          reason: readability.reason,
          slack_file_id: slackFile.id,
          thread_ts: threadTs,
        });
      }

      continue;
    }

    const { fileKind } = readability;
    const isTextKind =
      fileKind === "text" || fileKind === "docx" || fileKind === "spreadsheet";
    const cacheLogContext = {
      file_name: slackFile.name,
      slack_file_id: slackFile.id,
      thread_ts: threadTs,
    };
    if (isTextKind) {
      try {
        const cached = await analysisCache.get(slackFile.id);
        if (cached !== null) {
          logger.info(
            "Loaded Slack file from cache for intake analysis",
            cacheLogContext,
          );
        }
        if (cached?.kind === "no_text") {
          logger.info("Skipped Slack file for intake analysis", {
            ...cacheLogContext,
            reason: "Slack file did not contain extractable intake text",
          });
          continue;
        }
        if (cached?.kind === "text") {
          resources.push({
            attachment: {
              kind: "text",
              text: cached.text,
              title: slackFile.title ?? slackFile.name,
            },
            slackFileId: slackFile.id,
          });
          continue;
        }
      } catch (error: unknown) {
        // Cache errors can contain extracted content; log only file metadata.
        logger.error("Failed to read Slack file analysis cache", {
          error_type: error instanceof Error ? "Error" : typeof error,
          ...cacheLogContext,
        });
      }
    }

    try {
      const downloadedFile = await slackFileDownloader.downloadFile({
        fileName: slackFile.name,
        fileSizeBytes: slackFile.size,
        urlPrivate: slackFile.urlPrivate,
        urlPrivateDownload: slackFile.urlPrivateDownload,
      });
      const fileSizeBytes = Math.max(
        downloadedFile.fileSizeBytes ?? 0,
        downloadedFile.content.size,
      );

      if (fileSizeBytes > maxIntakeAnalysisAttachmentBytes) {
        logger.info("Skipped Slack file for intake analysis", {
          file_name: slackFile.name,
          file_size_bytes: fileSizeBytes,
          reason: "Slack file is larger than the intake analysis limit",
          slack_file_id: slackFile.id,
          thread_ts: threadTs,
        });
        continue;
      }

      const attachment = await prepareSlackAttachmentForAnalysis({
        downloadedFile,
        fileKind,
        slackFile,
      });

      if (isTextKind && (attachment === null || attachment.kind === "text")) {
        try {
          await analysisCache.put({
            slackFileId: slackFile.id,
            result:
              attachment === null
                ? { kind: "no_text" }
                : { kind: "text", text: attachment.text },
            createdAt: new Date(),
          });
        } catch (error: unknown) {
          // Cache errors can contain extracted content; log only file metadata.
          logger.error("Failed to write Slack file analysis cache", {
            error_type: error instanceof Error ? "Error" : typeof error,
            ...cacheLogContext,
          });
        }
      }

      if (attachment === null) {
        logger.info("Skipped Slack file for intake analysis", {
          file_name: slackFile.name,
          reason: "Slack file did not contain extractable intake text",
          slack_file_id: slackFile.id,
          thread_ts: threadTs,
        });
        continue;
      }

      const attachmentEncodedBytes =
        attachment.kind === "text"
          ? 0
          : Buffer.byteLength(attachment.dataBase64, "ascii");
      if (encodedBytes + attachmentEncodedBytes > 45 * 1_024 * 1_024) {
        logger.info("Skipped Slack file for intake analysis", {
          file_name: slackFile.name,
          encoded_size_bytes: attachmentEncodedBytes,
          request_encoded_bytes: encodedBytes,
          reason:
            "Slack file exceeds the 45 MB total base64-encoded intake attachment budget",
          slack_file_id: slackFile.id,
          thread_ts: threadTs,
        });
        continue;
      }
      encodedBytes += attachmentEncodedBytes;

      resources.push({
        attachment,
        downloadedFile,
        slackFileId: slackFile.id,
      });

      logger.info("Loaded Slack file for intake analysis", {
        file_name: slackFile.name,
        file_size_bytes: fileSizeBytes,
        file_kind: fileKind,
        slack_file_id: slackFile.id,
        thread_ts: threadTs,
      });
    } catch (error: unknown) {
      logger.error("Failed to load Slack file for intake analysis", {
        error: formatUnknownError(error),
        file_name: slackFile.name,
        slack_file_id: slackFile.id,
        thread_ts: threadTs,
      });
    }
  }

  return resources;
}

function evaluateSlackFileAnalysisPolicy(
  slackFile: SlackFileMetadata,
  fileKind: SlackAnalysisFileKind,
):
  | {
      fileKind: Exclude<SlackAnalysisFileKind, "unsupported">;
      status: "analyze";
    }
  | { reason: string; status: "skip" } {
  if (slackFile.isExternal) {
    return {
      reason: "External Slack file links cannot be analyzed automatically",
      status: "skip",
    };
  }

  if (
    slackFile.size !== null &&
    slackFile.size > maxIntakeAnalysisAttachmentBytes
  ) {
    return {
      reason: "Slack file is larger than the intake analysis limit",
      status: "skip",
    };
  }

  if (slackFile.urlPrivate === null && slackFile.urlPrivateDownload === null) {
    return {
      reason: "Slack file does not include a private download URL",
      status: "skip",
    };
  }

  if (fileKind === "unsupported") {
    return {
      reason: "Slack file type is not supported for intake analysis",
      status: "skip",
    };
  }

  return { fileKind, status: "analyze" };
}

async function prepareSlackAttachmentForAnalysis({
  downloadedFile,
  fileKind,
  slackFile,
}: {
  downloadedFile: DownloadedSlackFile;
  fileKind: Exclude<SlackAnalysisFileKind, "unsupported">;
  slackFile: SlackFileMetadata;
}): Promise<IntakeAnalysisAttachment | null> {
  const fileBuffer = Buffer.from(await downloadedFile.content.arrayBuffer());
  const title = slackFile.title ?? slackFile.name;

  switch (fileKind) {
    case "pdf":
      return {
        dataBase64: fileBuffer.toString("base64"),
        kind: "document",
        mediaType: "application/pdf",
        title,
      };
    case "image": {
      const mediaType = getIntakeImageMediaType({
        contentType: downloadedFile.contentType,
        slackFile,
      });

      if (mediaType === null) {
        return null;
      }

      return {
        dataBase64: fileBuffer.toString("base64"),
        kind: "image",
        mediaType,
        title,
      };
    }
    case "text": {
      const text = extractTextFileText({
        fileBuffer,
        slackFile,
      });

      return buildTextAnalysisAttachment({ text, title });
    }
    case "docx": {
      const result = await mammoth.extractRawText({ buffer: fileBuffer });

      return buildTextAnalysisAttachment({ text: result.value, title });
    }
    case "spreadsheet": {
      const text = extractSpreadsheetText(fileBuffer);

      return buildTextAnalysisAttachment({ text, title });
    }
  }
}

function buildTextAnalysisAttachment({
  text,
  title,
}: {
  text: string;
  title: string;
}): IntakeAnalysisAttachment | null {
  const rawTextWasTruncated =
    text.length > maxAttachmentTextCharsBeforeNormalization;
  const normalizedText = normalizeExtractedAttachmentText(
    text.slice(0, maxAttachmentTextCharsBeforeNormalization),
  );

  if (normalizedText.length === 0 && !rawTextWasTruncated) {
    return null;
  }

  return {
    kind: "text",
    text:
      rawTextWasTruncated &&
      normalizedText.length <= maxExtractedAttachmentTextChars
        ? `${normalizedText}${attachmentTextTruncationMarker}`
        : truncateExtractedAttachmentText(normalizedText),
    title,
  };
}

function extractTextFileText({
  fileBuffer,
  slackFile,
}: {
  fileBuffer: Buffer;
  slackFile: SlackFileMetadata;
}): string {
  const decodedText = decodeTextFileBuffer(fileBuffer);
  const extension = getFileExtension(slackFile.name);
  const mimetype = slackFile.mimetype?.toLowerCase() ?? null;

  if (
    extension === ".rtf" ||
    mimetype === "application/rtf" ||
    mimetype === "text/rtf"
  ) {
    return stripRtfToPlainText(decodedText);
  }

  return decodedText;
}

function extractSpreadsheetText(fileBuffer: Buffer): string {
  const workbook = read(fileBuffer, {
    cellDates: true,
    sheetRows: maxSpreadsheetRowsForAnalysis,
    type: "buffer",
  });
  const sections: string[] = [];
  const sheetNames = workbook.SheetNames.slice(
    0,
    maxSpreadsheetSheetsForAnalysis,
  );

  for (const sheetName of sheetNames) {
    const worksheet = workbook.Sheets[sheetName];

    if (worksheet === undefined) {
      continue;
    }

    const csv = utils.sheet_to_csv(worksheet, { blankrows: false }).trim();

    if (csv.length === 0) {
      continue;
    }

    const sheetRange = worksheet["!ref"];
    let lastParsedRowHasValue = false;

    if (sheetRange !== undefined) {
      const range = utils.decode_range(sheetRange);

      for (let column = range.s.c; column <= range.e.c; column += 1) {
        const cell: unknown =
          worksheet[
            utils.encode_cell({
              c: column,
              r: maxSpreadsheetRowsForAnalysis - 1,
            })
          ];

        if (
          typeof cell === "object" &&
          cell !== null &&
          "v" in cell &&
          cell.v !== undefined &&
          cell.v !== null
        ) {
          lastParsedRowHasValue = true;
          break;
        }
      }
    }

    sections.push(
      [
        `Sheet: ${sheetName}`,
        lastParsedRowHasValue &&
        csv.length <= maxSpreadsheetSheetCharsForAnalysis
          ? `${csv}${attachmentTextTruncationMarker}`
          : truncateText(csv, maxSpreadsheetSheetCharsForAnalysis),
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}

function decodeTextFileBuffer(fileBuffer: Buffer): string {
  if (
    fileBuffer.length >= 3 &&
    fileBuffer[0] === 0xef &&
    fileBuffer[1] === 0xbb &&
    fileBuffer[2] === 0xbf
  ) {
    return fileBuffer.subarray(3).toString("utf8");
  }

  if (
    fileBuffer.length >= 2 &&
    fileBuffer[0] === 0xff &&
    fileBuffer[1] === 0xfe
  ) {
    return fileBuffer.subarray(2).toString("utf16le");
  }

  return fileBuffer.toString("utf8");
}

function stripRtfToPlainText(rtfText: string): string {
  const tokens =
    /\\([a-zA-Z]+)(?:[+-]?\d+)? ?|\\'([0-9a-fA-F]{2})|\\(\r\n|[\s\S])|([{}])|([^\\{}\r\n]+)|[\r\n]/g;
  const destinations = new Set([
    "fonttbl",
    "colortbl",
    "stylesheet",
    "info",
    "pict",
  ]);
  const groupStack: boolean[] = [];
  const textParts: string[] = [];
  let skipGroup = false;

  for (const token of rtfText.matchAll(tokens)) {
    const [, word, hex, symbol, brace, text] = token;

    if (brace === "{") {
      groupStack.push(skipGroup);
    } else if (brace === "}") {
      skipGroup = groupStack.pop() ?? false;
    } else if (
      symbol === "*" ||
      (word !== undefined && destinations.has(word))
    ) {
      skipGroup = true;
    } else if (!skipGroup) {
      if (word === "par" || word === "line") {
        textParts.push("\n");
      } else if (word === "tab") {
        textParts.push("\t");
      } else if (hex !== undefined) {
        textParts.push(String.fromCharCode(Number.parseInt(hex, 16)));
      } else if (symbol === "\r" || symbol === "\n" || symbol === "\r\n") {
        textParts.push("\n");
      } else if (symbol === "\\" || symbol === "{" || symbol === "}") {
        textParts.push(symbol);
      } else if (text !== undefined) {
        textParts.push(text);
      }
    }
  }

  return textParts.join("");
}

function normalizeExtractedAttachmentText(text: string): string {
  return text
    .replaceAll("\u0000", "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
}

function truncateExtractedAttachmentText(text: string): string {
  return truncateText(text, maxExtractedAttachmentTextChars);
}

function truncateText(text: string, maxCharacters: number): string {
  if (text.length <= maxCharacters) {
    return text;
  }

  return `${text.slice(0, maxCharacters).trimEnd()}\n\n[Attachment text truncated for intake analysis.]`;
}

function getIntakeImageMediaType({
  contentType,
  slackFile,
}: {
  contentType: string | null;
  slackFile: SlackFileMetadata;
}): "image/jpeg" | "image/png" | null {
  const normalizedContentType = contentType?.toLowerCase() ?? null;
  const normalizedSlackMimeType = slackFile.mimetype?.toLowerCase() ?? null;
  const fileExtension = getFileExtension(slackFile.name);

  if (
    normalizedContentType === "image/png" ||
    normalizedSlackMimeType === "image/png" ||
    fileExtension === ".png"
  ) {
    return "image/png";
  }

  if (
    normalizedContentType === "image/jpeg" ||
    normalizedSlackMimeType === "image/jpeg" ||
    fileExtension === ".jpg" ||
    fileExtension === ".jpeg"
  ) {
    return "image/jpeg";
  }

  return null;
}

function getSlackAnalysisFileKind(
  slackFile: SlackFileMetadata,
): SlackAnalysisFileKind {
  const mimetype = slackFile.mimetype?.toLowerCase() ?? null;
  const fileExtension = getFileExtension(slackFile.name);

  if (mimetype === "application/pdf" || fileExtension === ".pdf") {
    return "pdf";
  }

  if (
    mimetype === "image/png" ||
    mimetype === "image/jpeg" ||
    fileExtension === ".png" ||
    fileExtension === ".jpg" ||
    fileExtension === ".jpeg"
  ) {
    return "image";
  }

  if (
    mimetype === "text/plain" ||
    mimetype === "text/csv" ||
    mimetype === "application/rtf" ||
    mimetype === "text/rtf" ||
    fileExtension === ".txt" ||
    fileExtension === ".csv" ||
    fileExtension === ".rtf"
  ) {
    return "text";
  }

  if (
    mimetype ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    fileExtension === ".docx"
  ) {
    return "docx";
  }

  if (
    mimetype === "application/vnd.ms-excel" ||
    mimetype ===
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    fileExtension === ".xls" ||
    fileExtension === ".xlsx"
  ) {
    return "spreadsheet";
  }

  return "unsupported";
}

function toSlackThreadMessage(
  message: SlackThreadMessageSource,
  requesterUserId: string,
): LoadedSlackThreadMessage[] {
  if (message.ts === undefined) {
    return [];
  }

  const sender = determineSender(message, requesterUserId);
  const files =
    sender === "employee" ? normalizeSlackFileMetadataList(message.files) : [];

  return [
    {
      attachmentsCount: message.attachments?.length ?? 0,
      files,
      filesCount: files.length,
      sender,
      text: message.text ?? "",
      ts: message.ts,
    },
  ];
}

function collectSlackFileMetadata(
  threadMessages: LoadedSlackThreadMessage[],
): SlackFileMetadata[] {
  const filesById = new Map<string, SlackFileMetadata>();

  for (const message of threadMessages) {
    for (const file of message.files) {
      if (!filesById.has(file.id)) {
        filesById.set(file.id, file);
      }
    }
  }

  return [...filesById.values()];
}

function normalizeSlackFileMetadataList(
  files: unknown[] | undefined,
): SlackFileMetadata[] {
  if (files === undefined) {
    return [];
  }

  return files.flatMap((file) => {
    const metadata = normalizeSlackFileMetadata(file);

    return metadata === null ? [] : [metadata];
  });
}

function normalizeSlackFileMetadata(file: unknown): SlackFileMetadata | null {
  const parsedFile = slackFileObjectSchema.safeParse(file);

  if (!parsedFile.success) {
    return null;
  }

  const name = firstNonEmptyString([
    parsedFile.data.name,
    parsedFile.data.title,
    parsedFile.data.id,
  ]);

  if (name === null) {
    return null;
  }

  return {
    id: parsedFile.data.id,
    isExternal:
      parsedFile.data.is_external === true ||
      parsedFile.data.mode === "external",
    mimetype: parsedFile.data.mimetype ?? null,
    name,
    size: parsedFile.data.size ?? null,
    title: parsedFile.data.title ?? null,
    urlPrivate: parsedFile.data.url_private ?? null,
    urlPrivateDownload: parsedFile.data.url_private_download ?? null,
  };
}

function firstNonEmptyString(values: (string | undefined)[]): string | null {
  for (const value of values) {
    if (value !== undefined && value.trim().length > 0) {
      return value;
    }
  }

  return null;
}

function determineSender(
  message: SlackThreadMessageSource,
  requesterUserId: string,
): SlackThreadMessage["sender"] {
  if (message.bot_id !== undefined || message.app_id !== undefined) {
    return "bot";
  }

  if (message.user === requesterUserId) {
    return "employee";
  }

  return "unknown";
}
