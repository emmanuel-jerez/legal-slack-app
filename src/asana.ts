import { z } from "zod";

import { withServiceTimeout } from "./errors.js";

import type { RuntimeConfig } from "./config.js";
import type { LegalRequestRecord } from "./storage.js";
import { legalRequestMentionsUrgency } from "./urgency.js";

const asanaGidResponseSchema = z.object({
  data: z.object({
    gid: z.string(),
  }),
});

const ASANA_API_TIMEOUT_MS = 30_000;
const ASANA_FILE_UPLOAD_TIMEOUT_MS = 120_000;

const maxAsanaAttachmentBytes = 100 * 1_024 * 1_024;

type AsanaFetch = (
  input: string,
  init: {
    body?: FormData | string;
    headers: Record<string, string>;
    method: "POST" | "PUT";
    signal?: AbortSignal;
  },
) => Promise<{
  json(): Promise<unknown>;
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export type CreateAsanaTaskInput = {
  request: LegalRequestRecord;
};

type AsanaGidRecord = {
  gid: string;
};

export type AsanaTaskRecord = AsanaGidRecord;

export type AsanaAttachmentRecord = AsanaGidRecord;

type AsanaTaskCreatorConfig = Pick<
  RuntimeConfig,
  | "ASANA_ACCESS_TOKEN"
  | "ASANA_ASSIGNEE_GID"
  | "ASANA_COLLABORATOR_GID"
  | "ASANA_PROJECT_GID"
>;

export type UploadAsanaAttachmentInput = {
  content: Blob;
  contentType: string | null;
  fileName: string;
  fileSizeBytes: number | null;
  taskGid: string;
};

export type AsanaTaskCreator = {
  addFollower(input: { taskGid: string }): Promise<void>;
  ensureTask(input: CreateAsanaTaskInput): Promise<AsanaTaskRecord>;
  updateTaskNotes(input: { request: LegalRequestRecord }): Promise<void>;
  uploadAttachment(
    input: UploadAsanaAttachmentInput,
  ): Promise<AsanaAttachmentRecord>;
};

export function createAsanaTaskCreator(
  config: AsanaTaskCreatorConfig,
  fetchImplementation: AsanaFetch = fetch,
): AsanaTaskCreator {
  const creator = new FetchAsanaTaskCreator(config, fetchImplementation);
  return {
    addFollower: (input) =>
      withServiceTimeout("Asana", () => creator.addFollower(input)),
    ensureTask: (input) =>
      withServiceTimeout("Asana", () => creator.ensureTask(input)),
    updateTaskNotes: (input) =>
      withServiceTimeout("Asana", () => creator.updateTaskNotes(input)),
    uploadAttachment: (input) =>
      withServiceTimeout("Asana", () => creator.uploadAttachment(input)),
  };
}

class FetchAsanaTaskCreator implements AsanaTaskCreator {
  readonly #accessToken: string;

  readonly #assigneeGid: string;

  readonly #collaboratorGid: string;

  readonly #fetch: AsanaFetch;

  readonly #projectGid: string;

  constructor(config: AsanaTaskCreatorConfig, fetchImplementation: AsanaFetch) {
    this.#accessToken = config.ASANA_ACCESS_TOKEN;
    this.#assigneeGid = config.ASANA_ASSIGNEE_GID;
    this.#collaboratorGid = config.ASANA_COLLABORATOR_GID;
    this.#fetch = fetchImplementation;
    this.#projectGid = config.ASANA_PROJECT_GID;
  }

  async addFollower({ taskGid }: { taskGid: string }): Promise<void> {
    await this.postJson(
      `https://app.asana.com/api/1.0/tasks/${taskGid}/addFollowers`,
      {
        data: {
          followers: [this.#collaboratorGid],
        },
      },
    );
  }

  async ensureTask({
    request,
  }: CreateAsanaTaskInput): Promise<AsanaTaskRecord> {
    const taskName = buildAsanaTaskName(request);
    const createResponse = await this.postJson(
      "https://app.asana.com/api/1.0/tasks",
      {
        data: {
          assignee: this.#assigneeGid,
          due_on: buildAsanaDueOn(request),
          name: taskName,
          notes: buildAsanaTaskNotes({ request }),
          projects: [this.#projectGid],
        },
      },
    );
    const parsedResponse = asanaGidResponseSchema.parse(createResponse);

    return { gid: parsedResponse.data.gid };
  }

  async updateTaskNotes({
    request,
  }: {
    request: LegalRequestRecord;
  }): Promise<void> {
    if (request.asanaTaskGid === null) {
      throw new Error(
        "Cannot update Asana task notes before task GID is saved",
      );
    }

    await this.putJson(
      `https://app.asana.com/api/1.0/tasks/${request.asanaTaskGid}`,
      {
        data: {
          due_on: buildAsanaDueOn(request),
          notes: buildAsanaTaskNotes({ request }),
        },
      },
    );
  }

  async uploadAttachment({
    content,
    contentType,
    fileName,
    fileSizeBytes,
    taskGid,
  }: UploadAsanaAttachmentInput): Promise<AsanaAttachmentRecord> {
    if (fileSizeBytes !== null && fileSizeBytes > maxAsanaAttachmentBytes) {
      throw new Error(
        `Asana attachment ${fileName} is larger than the 100 MB limit`,
      );
    }

    const formData = new FormData();
    const fileContent =
      contentType === null
        ? content
        : new Blob([content], { type: contentType });

    formData.append("parent", taskGid);
    formData.append("file", fileContent, fileName);

    const response = await this.#fetch(
      "https://app.asana.com/api/1.0/attachments",
      {
        body: formData,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.#accessToken}`,
        },
        method: "POST",
        signal: AbortSignal.timeout(ASANA_FILE_UPLOAD_TIMEOUT_MS),
      },
    );

    if (!response.ok) {
      throw new Error(
        `Asana request failed with status ${response.status.toString()}: ${await response.text()}`,
      );
    }

    const parsedResponse = asanaGidResponseSchema.parse(await response.json());

    return { gid: parsedResponse.data.gid };
  }

  private async postJson(
    url: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await this.#fetch(url, {
      body: JSON.stringify(body),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${this.#accessToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(ASANA_API_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(
        `Asana request failed with status ${response.status.toString()}: ${await response.text()}`,
      );
    }

    return response.json();
  }

  private async putJson(
    url: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await this.#fetch(url, {
      body: JSON.stringify(body),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${this.#accessToken}`,
        "Content-Type": "application/json",
      },
      method: "PUT",
      signal: AbortSignal.timeout(ASANA_API_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(
        `Asana request failed with status ${response.status.toString()}: ${await response.text()}`,
      );
    }

    return response.json();
  }
}

function buildAsanaTaskName(request: LegalRequestRecord): string {
  return `${request.requestId}: ${request.classification ?? "Legal Request"}`;
}

function buildAsanaTaskNotes({ request }: CreateAsanaTaskInput): string {
  const lines = [
    `Request ID: ${request.requestId}`,
    `Request type: ${request.classification ?? "Unclassified"}`,
    `Requester: ${request.requestingParty ?? request.slackRequesterUserId}`,
    `Department: ${request.department ?? "Unknown"}`,
    `Deadline: ${request.deadline ?? "Unknown"}`,
    ...formatDriveLinks(request),
    "",
    "Summary:",
    request.summary ?? "No summary provided.",
    "",
    "Collected details:",
    ...formatKnownDetails(request),
  ];

  return lines.join("\n");
}

function buildAsanaDueOn(request: LegalRequestRecord): string {
  const requestDate = parseSlackThreadDate(request.slackThreadTs);

  if (legalRequestMentionsUrgency(request)) {
    return formatDate(requestDate);
  }

  const businessDays = request.classification === "Contract Review" ? 7 : 5;

  return formatDate(addBusinessDays(requestDate, businessDays));
}

function parseSlackThreadDate(slackThreadTs: string): Date {
  const secondsText = slackThreadTs.split(".").at(0);

  if (secondsText === undefined) {
    return new Date();
  }

  const seconds = Number.parseInt(secondsText, 10);

  if (!Number.isFinite(seconds) || seconds < 0) {
    return new Date();
  }

  const date = new Date(seconds * 1_000);

  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

function addBusinessDays(startDate: Date, businessDays: number): Date {
  const date = new Date(startDate);
  let remainingBusinessDays = businessDays;

  while (remainingBusinessDays > 0) {
    date.setUTCDate(date.getUTCDate() + 1);

    if (isBusinessDay(date)) {
      remainingBusinessDays -= 1;
    }
  }

  return date;
}

function isBusinessDay(date: Date): boolean {
  const day = date.getUTCDay();

  return day !== 0 && day !== 6;
}

function formatDate(date: Date): string {
  return [
    date.getUTCFullYear().toString().padStart(4, "0"),
    (date.getUTCMonth() + 1).toString().padStart(2, "0"),
    date.getUTCDate().toString().padStart(2, "0"),
  ].join("-");
}

function formatDriveLinks(request: LegalRequestRecord): string[] {
  if (request.driveFolderId === null || request.driveDocumentId === null) {
    return ["Legal workspace: Pending"];
  }

  return [
    `Drive folder: ${buildDriveFolderUrl(request.driveFolderId)}`,
    `Drive document: ${buildDriveDocumentUrl(request.driveDocumentId)}`,
  ];
}

function buildDriveFolderUrl(folderId: string): string {
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

function buildDriveDocumentUrl(documentId: string): string {
  return `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`;
}

function formatKnownDetails(request: LegalRequestRecord): string[] {
  if (request.knownDetails.length === 0) {
    return ["- None provided."];
  }

  return request.knownDetails.map(
    (detail) => `- ${detail.label}: ${detail.value}`,
  );
}
