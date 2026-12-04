import { describe, expect, it, vi } from "vitest";

import type { IntakeAnalysis } from "../src/intake.js";
import { createSlackDirectMessageIntakeHandler } from "../src/slack.js";
import {
  createSqliteLegalRequestStore,
  createSqliteProcessedSlackEventStore,
  createSqliteSlackFileAnalysisCache,
} from "../src/storage.js";

const thread = { slackChannelId: "D123", slackThreadTs: "1710000000.000000" };
const analysis: IntakeAnalysis = {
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
};

describe("Independent Slack attachment copy state", () => {
  it("retries Drive after Asana skips a large file and keeps the handoff retryable", async () => {
    const store = createSqliteLegalRequestStore(":memory:");
    const processedEvents = createSqliteProcessedSlackEventStore(":memory:");
    const analysisCache = createSqliteSlackFileAnalysisCache(":memory:");
    const uploadFile = vi
      .fn()
      .mockRejectedValueOnce(new Error("Drive upload failed"))
      .mockRejectedValueOnce(new Error("Drive upload still failing"))
      .mockResolvedValue({ id: "drive-file-123" });
    const uploadAttachment = vi
      .fn()
      .mockResolvedValue({ gid: "asana-file-123" });
    const replies: string[] = [];
    const handle = createSlackDirectMessageIntakeHandler();

    try {
      await store.upsertFromIntakeAnalysis({
        ...thread,
        analysis,
        slackRequesterUserId: "U123",
      });
      await store.saveDriveTypeFolderId({
        ...thread,
        driveTypeFolderId: "type-folder-123",
      });
      await store.saveDriveRequestFolderId({
        ...thread,
        driveFolderId: "folder-123",
      });
      await store.saveDriveDocumentId({
        ...thread,
        driveDocumentId: "document-123",
      });
      await store.markDriveDocumentReady(thread);
      await store.markDrivePermissionsReady(thread);

      async function send(eventId: string): Promise<void> {
        await handle({
          analysisCache,
          analyzer: { analyze: () => Promise.resolve(analysis) },
          asanaTaskCreator: {
            addFollower: () => Promise.resolve(),
            ensureTask: () => Promise.resolve({ gid: "task-123" }),
            updateTaskNotes: () => Promise.resolve(),
            uploadAttachment,
          },
          body: { event_id: eventId },
          driveWorkspaceCreator: {
            createWorkspace: () =>
              Promise.reject(new Error("Workspace already exists")),
            uploadFile,
          },
          getThreadMessages: () =>
            Promise.resolve([
              {
                files: [
                  {
                    id: "F123",
                    mimetype: "application/pdf",
                    name: "large.pdf",
                    size: 101 * 1_024 * 1_024,
                    url_private_download: "https://files.slack.com/large.pdf",
                  },
                ],
                text: "Please review this contract.",
                ts: thread.slackThreadTs,
                user: "U123",
              },
            ]),
          logger: { error: vi.fn(), info: vi.fn() },
          message: {
            channel: thread.slackChannelId,
            channel_type: "im",
            event_ts: thread.slackThreadTs,
            subtype: undefined,
            text: "Please review this contract.",
            ts: thread.slackThreadTs,
            type: "message",
            user: "U123",
          },
          processedEvents,
          postThreadReply: ({ text }) => {
            replies.push(text);
            return Promise.resolve({ ts: null });
          },
          updateThreadReply: () => Promise.resolve(),
          slackFileDownloader: {
            downloadFile: () =>
              Promise.resolve({
                content: new Blob(["contract"]),
                contentType: "application/pdf",
                fileName: "large.pdf",
                fileSizeBytes: 101 * 1_024 * 1_024,
              }),
          },
          store,
        });
      }

      await send("first-pass");
      await send("second-pass");
      expect(uploadFile).toHaveBeenCalledTimes(2);
      expect(replies.at(-1)).toBe(
        "I have the details Legal needs and the Legal workspace is ready, but I couldn't attach all uploaded Slack files yet. Please reply in this thread and I'll retry the handoff.",
      );
      expect(uploadAttachment).not.toHaveBeenCalled();
      expect(await store.listSlackFileAttachments(thread)).toMatchObject([
        {
          drive: { status: "failed", reason: "Drive upload still failing" },
          asana: {
            status: "skipped",
            reason: "Slack file is larger than Asana's 100 MB attachment limit",
          },
        },
      ]);

      await send("third-pass");
      expect(uploadFile).toHaveBeenCalledTimes(3);
      expect(replies.at(-1)).toContain("I couldn't copy large.pdf to Asana");
      expect(uploadAttachment).not.toHaveBeenCalled();
      expect(await store.listSlackFileAttachments(thread)).toMatchObject([
        {
          drive: { status: "copied", fileId: "drive-file-123" },
          asana: {
            status: "skipped",
            reason: "Slack file is larger than Asana's 100 MB attachment limit",
          },
        },
      ]);
    } finally {
      store.close();
      processedEvents.close();
      analysisCache.close();
    }
  });

  it("preserves an Asana upload when Drive subsequently fails", async () => {
    const store = createSqliteLegalRequestStore(":memory:");
    const attachment = { ...thread, slackFileId: "F123" };
    try {
      await store.upsertFromIntakeAnalysis({
        ...thread,
        analysis,
        slackRequesterUserId: "U123",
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
      await store.markSlackFileAttachmentUploadedToAsana({
        ...attachment,
        asanaAttachmentGid: "asana-file-123",
      });
      await store.markSlackFileAttachmentFailedForDrive({
        ...attachment,
        failureReason: "Drive upload failed",
      });
      expect(await store.listSlackFileAttachments(thread)).toMatchObject([
        {
          asana: { status: "uploaded", attachmentGid: "asana-file-123" },
          drive: { status: "failed", reason: "Drive upload failed" },
        },
      ]);
      await store.markSlackFileAttachmentCopiedToDrive({
        ...attachment,
        driveFileId: "drive-file-123",
      });
      expect(await store.listSlackFileAttachments(thread)).toMatchObject([
        {
          asana: { status: "uploaded", attachmentGid: "asana-file-123" },
          drive: { status: "copied", fileId: "drive-file-123" },
        },
      ]);
    } finally {
      store.close();
    }
  });

  it("keeps target failure reasons independent when Drive succeeds", async () => {
    const store = createSqliteLegalRequestStore(":memory:");
    const attachment = { ...thread, slackFileId: "F123" };
    try {
      await store.upsertFromIntakeAnalysis({
        ...thread,
        analysis,
        slackRequesterUserId: "U123",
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
        failureReason: "Asana upload failed",
      });
      await store.markSlackFileAttachmentFailedForDrive({
        ...attachment,
        failureReason: "Drive upload failed",
      });
      expect(await store.listSlackFileAttachments(thread)).toMatchObject([
        {
          asana: { status: "failed", reason: "Asana upload failed" },
          drive: { status: "failed", reason: "Drive upload failed" },
        },
      ]);
      await store.markSlackFileAttachmentCopiedToDrive({
        ...attachment,
        driveFileId: "drive-file-123",
      });
      expect(await store.listSlackFileAttachments(thread)).toMatchObject([
        {
          asana: { status: "failed", reason: "Asana upload failed" },
          drive: { status: "copied", fileId: "drive-file-123" },
        },
      ]);
      await store.markSlackFileAttachmentUploadedToAsana({
        ...attachment,
        asanaAttachmentGid: "asana-file-123",
      });
      expect(await store.listSlackFileAttachments(thread)).toMatchObject([
        {
          asana: { status: "uploaded", attachmentGid: "asana-file-123" },
          drive: { status: "copied", fileId: "drive-file-123" },
        },
      ]);
    } finally {
      store.close();
    }
  });
});
