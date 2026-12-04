import { z } from "zod";

import { withServiceTimeout } from "./errors.js";

import type { RuntimeConfig } from "./config.js";
import type { LegalRequestRecord, LegalRequestStore } from "./storage.js";

const driveFileResponseSchema = z.object({
  id: z.string(),
});

const driveFilesListResponseSchema = z.object({
  files: z.array(driveFileResponseSchema),
});

const googleAccessTokenResponseSchema = z.object({
  access_token: z.string(),
  expires_in: z.number().positive(),
});

const DRIVE_API_TIMEOUT_MS = 30_000;
const DRIVE_FILE_UPLOAD_TIMEOUT_MS = 120_000;

const GOOGLE_ACCESS_TOKEN_EXPIRY_BUFFER_MS = 60_000;

type DriveFetch = (
  input: string,
  init: {
    body?: FormData | string;
    headers: Record<string, string>;
    method: "GET" | "POST";
    signal?: AbortSignal;
  },
) => Promise<{
  json(): Promise<unknown>;
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export type CreateDriveWorkspaceInput = {
  request: LegalRequestRecord;
  store: DriveWorkspaceStageStore;
};

export type UploadDriveFileInput = {
  content: Blob;
  contentType: string | null;
  fileName: string;
  folderId: string;
};

export type DriveWorkspaceRecord = {
  documentId: string;
  folderId: string;
  request: LegalRequestRecord;
};

export type DriveWorkspaceCreator = {
  createWorkspace(
    input: CreateDriveWorkspaceInput,
  ): Promise<DriveWorkspaceRecord>;
  uploadFile(input: UploadDriveFileInput): Promise<{ id: string }>;
};

type GoogleAccessTokenProvider = {
  getAccessToken(options?: { forceRefresh?: boolean }): Promise<string>;
};

type DriveWorkspaceStageStore = Pick<
  LegalRequestStore,
  | "markDriveDocumentReady"
  | "markDrivePermissionsReady"
  | "saveDriveDocumentId"
  | "saveDriveRequestFolderId"
  | "saveDriveTypeFolderId"
>;

export function createDriveWorkspaceCreator(
  config: Pick<
    RuntimeConfig,
    | "GOOGLE_CLIENT_ID"
    | "GOOGLE_CLIENT_SECRET"
    | "GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS"
    | "GOOGLE_DRIVE_PARENT_FOLDER_ID"
    | "GOOGLE_REFRESH_TOKEN"
  >,
  fetchImplementation: DriveFetch = fetch,
): DriveWorkspaceCreator {
  const creator = new FetchDriveWorkspaceCreator(
    {
      approvedRecipientEmails: config.GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS,
      parentFolderId: config.GOOGLE_DRIVE_PARENT_FOLDER_ID,
    },
    new FetchGoogleAccessTokenProvider(config, fetchImplementation),
    fetchImplementation,
  );
  return {
    createWorkspace: (input) =>
      withServiceTimeout("Google Drive", () => creator.createWorkspace(input)),
    uploadFile: (input) =>
      withServiceTimeout("Google Drive", () => creator.uploadFile(input)),
  };
}

class FetchDriveWorkspaceCreator implements DriveWorkspaceCreator {
  readonly #approvedRecipientEmails: string[];

  readonly #accessTokenProvider: GoogleAccessTokenProvider;

  readonly #fetch: DriveFetch;

  readonly #parentFolderId: string;

  readonly #typeFolders = new Map<string, Promise<string>>();

  constructor(
    config: {
      approvedRecipientEmails: string[];
      parentFolderId: string;
    },
    accessTokenProvider: GoogleAccessTokenProvider,
    fetchImplementation: DriveFetch,
  ) {
    this.#accessTokenProvider = accessTokenProvider;
    this.#approvedRecipientEmails = config.approvedRecipientEmails;
    this.#fetch = fetchImplementation;
    this.#parentFolderId = config.parentFolderId;
  }

  async createWorkspace({
    request,
    store,
  }: CreateDriveWorkspaceInput): Promise<DriveWorkspaceRecord> {
    let currentRequest = request;
    const typeFolderId = await this.resolveTypeFolder({
      existingId: currentRequest.driveTypeFolderId,
      name: request.classification ?? "Unclassified",
    });

    if (currentRequest.driveTypeFolderId === null) {
      currentRequest = await store.saveDriveTypeFolderId({
        driveTypeFolderId: typeFolderId,
        slackChannelId: currentRequest.slackChannelId,
        slackThreadTs: currentRequest.slackThreadTs,
      });
    }

    const requestFolderId = await this.findOrCreateDriveFile({
      existingId: currentRequest.driveFolderId,
      mimeType: "application/vnd.google-apps.folder",
      name: `${request.requestId} - ${request.classification ?? "Legal Request"}`,
      parentFolderId: typeFolderId,
    });

    if (currentRequest.driveFolderId === null) {
      currentRequest = await store.saveDriveRequestFolderId({
        driveFolderId: requestFolderId,
        slackChannelId: currentRequest.slackChannelId,
        slackThreadTs: currentRequest.slackThreadTs,
      });
    }

    const documentId = await this.findOrCreateDriveFile({
      existingId: currentRequest.driveDocumentId,
      mimeType: "application/vnd.google-apps.document",
      name: `${request.requestId} Legal Intake`,
      parentFolderId: requestFolderId,
    });

    if (currentRequest.driveDocumentId === null) {
      currentRequest = await store.saveDriveDocumentId({
        driveDocumentId: documentId,
        slackChannelId: currentRequest.slackChannelId,
        slackThreadTs: currentRequest.slackThreadTs,
      });
    }

    if (!currentRequest.driveDocumentReady) {
      await this.populateDocument({
        documentId,
        request: currentRequest,
      });
      currentRequest = await store.markDriveDocumentReady({
        slackChannelId: currentRequest.slackChannelId,
        slackThreadTs: currentRequest.slackThreadTs,
      });
    }

    if (!currentRequest.drivePermissionsReady) {
      for (const email of this.#approvedRecipientEmails) {
        await this.shareFile({
          email,
          fileId: requestFolderId,
        });
      }
      currentRequest = await store.markDrivePermissionsReady({
        slackChannelId: currentRequest.slackChannelId,
        slackThreadTs: currentRequest.slackThreadTs,
      });
    }

    return {
      documentId,
      folderId: requestFolderId,
      request: currentRequest,
    };
  }

  async uploadFile({
    content,
    contentType,
    fileName,
    folderId,
  }: UploadDriveFileInput): Promise<{ id: string }> {
    const metadata = {
      name: fileName,
      parents: [folderId],
    };
    const fileContent =
      contentType === null
        ? content
        : new Blob([content], { type: contentType });
    const formData = new FormData();

    formData.append(
      "metadata",
      new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    );
    formData.append("file", fileContent, fileName);

    const response = await this.postMultipart(
      withQuery("https://www.googleapis.com/upload/drive/v3/files", {
        fields: "id",
        uploadType: "multipart",
        supportsAllDrives: "true",
      }),
      formData,
    );

    return driveFileResponseSchema.parse(response);
  }

  private resolveTypeFolder({
    existingId,
    name,
  }: {
    existingId: string | null;
    name: string;
  }): Promise<string> {
    if (existingId !== null) {
      return Promise.resolve(existingId);
    }

    const key = JSON.stringify([this.#parentFolderId, name]);
    const cached = this.#typeFolders.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const resolution = this.findOrCreateDriveFile({
      existingId: null,
      mimeType: "application/vnd.google-apps.folder",
      name,
      parentFolderId: this.#parentFolderId,
    }).finally(() => {
      this.#typeFolders.delete(key);
    });
    this.#typeFolders.set(key, resolution);
    return resolution;
  }

  private async findOrCreateDriveFile({
    existingId,
    mimeType,
    name,
    parentFolderId,
  }: {
    existingId: string | null;
    mimeType: string;
    name: string;
    parentFolderId: string;
  }): Promise<string> {
    if (existingId !== null) {
      return existingId;
    }

    const existingFile = await this.findDriveFile({
      mimeType,
      name,
      parentFolderId,
    });

    if (existingFile !== null) {
      return existingFile.id;
    }

    const response = await this.postJson(
      withQuery("https://www.googleapis.com/drive/v3/files", {
        fields: "id",
        supportsAllDrives: "true",
      }),
      {
        mimeType,
        name,
        parents: [parentFolderId],
      },
    );

    return driveFileResponseSchema.parse(response).id;
  }

  private async findDriveFile({
    mimeType,
    name,
    parentFolderId,
  }: {
    mimeType: string;
    name: string;
    parentFolderId: string;
  }): Promise<{ id: string } | null> {
    const response = await this.getJson(
      withQuery("https://www.googleapis.com/drive/v3/files", {
        fields: "files(id)",
        includeItemsFromAllDrives: "true",
        pageSize: "1",
        q: [
          "trashed = false",
          `${toDriveQueryString(parentFolderId)} in parents`,
          `name = ${toDriveQueryString(name)}`,
          `mimeType = ${toDriveQueryString(mimeType)}`,
        ].join(" and "),
        supportsAllDrives: "true",
      }),
    );
    const files = driveFilesListResponseSchema.parse(response).files;

    return files.at(0) ?? null;
  }

  private async populateDocument({
    documentId,
    request,
  }: {
    documentId: string;
    request: LegalRequestRecord;
  }): Promise<void> {
    const documentText = buildDriveDocumentText(request);

    if (await this.documentContainsText(documentId, documentText)) {
      return;
    }

    await this.postJson(
      `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}:batchUpdate`,
      {
        requests: [
          {
            insertText: {
              location: { index: 1 },
              text: documentText,
            },
          },
        ],
      },
    );
  }

  private async documentContainsText(
    documentId: string,
    expectedText: string,
  ): Promise<boolean> {
    const response = await this.getJson(
      withQuery(
        `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`,
        {
          fields: "body",
        },
      ),
    );
    const compactResponseText = JSON.stringify(response);
    const expectedFirstLine = expectedText.split("\n").at(0);

    return (
      expectedFirstLine !== undefined &&
      compactResponseText.includes(expectedFirstLine) &&
      compactResponseText.includes("Collected details:")
    );
  }

  private shareFile({
    email,
    fileId,
  }: {
    email: string;
    fileId: string;
  }): Promise<unknown> {
    return this.postJson(
      withQuery(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions`,
        {
          sendNotificationEmail: "false",
          supportsAllDrives: "true",
        },
      ),
      {
        emailAddress: email,
        role: "writer",
        type: "user",
      },
    );
  }

  private postJson(
    url: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.requestJsonWithTokenRefresh((options) =>
      this.postJsonWithAccessToken(url, body, options),
    );
  }

  private getJson(url: string): Promise<unknown> {
    return this.requestJsonWithTokenRefresh((options) =>
      this.getJsonWithAccessToken(url, options),
    );
  }

  private async requestJsonWithTokenRefresh(
    sendRequest: (options: {
      forceRefresh?: boolean;
    }) => Promise<Awaited<ReturnType<DriveFetch>>>,
  ): Promise<unknown> {
    let response = await sendRequest({});

    if (response.status === 401) {
      response = await sendRequest({ forceRefresh: true });
    }

    if (!response.ok) {
      throw new Error(
        `Google Drive request failed with status ${response.status.toString()}: ${await response.text()}`,
      );
    }

    return response.json();
  }

  private async postJsonWithAccessToken(
    url: string,
    body: Record<string, unknown>,
    options: { forceRefresh?: boolean } = {},
  ): Promise<Awaited<ReturnType<DriveFetch>>> {
    return this.#fetch(url, {
      body: JSON.stringify(body),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${await this.#accessTokenProvider.getAccessToken(options)}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(DRIVE_API_TIMEOUT_MS),
    });
  }

  private postMultipart(url: string, body: FormData): Promise<unknown> {
    return this.requestJsonWithTokenRefresh((options) =>
      this.postMultipartWithAccessToken(url, body, options),
    );
  }

  private async postMultipartWithAccessToken(
    url: string,
    body: FormData,
    options: { forceRefresh?: boolean } = {},
  ): Promise<Awaited<ReturnType<DriveFetch>>> {
    return this.#fetch(url, {
      body,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${await this.#accessTokenProvider.getAccessToken(options)}`,
      },
      method: "POST",
      signal: AbortSignal.timeout(DRIVE_FILE_UPLOAD_TIMEOUT_MS),
    });
  }

  private async getJsonWithAccessToken(
    url: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<Awaited<ReturnType<DriveFetch>>> {
    return this.#fetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${await this.#accessTokenProvider.getAccessToken(options)}`,
        "Content-Type": "application/json",
      },
      method: "GET",
      signal: AbortSignal.timeout(DRIVE_API_TIMEOUT_MS),
    });
  }
}

class FetchGoogleAccessTokenProvider implements GoogleAccessTokenProvider {
  readonly #clientId: string;

  readonly #clientSecret: string;

  readonly #fetch: DriveFetch;

  readonly #refreshToken: string;

  #accessToken: { expiresAtMs: number; value: string } | null = null;

  constructor(
    config: Pick<
      RuntimeConfig,
      "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_REFRESH_TOKEN"
    >,
    fetchImplementation: DriveFetch,
  ) {
    this.#clientId = config.GOOGLE_CLIENT_ID;
    this.#clientSecret = config.GOOGLE_CLIENT_SECRET;
    this.#fetch = fetchImplementation;
    this.#refreshToken = config.GOOGLE_REFRESH_TOKEN;
  }

  async getAccessToken(
    options: { forceRefresh?: boolean } = {},
  ): Promise<string> {
    if (
      options.forceRefresh !== true &&
      this.#accessToken !== null &&
      Date.now() <
        this.#accessToken.expiresAtMs - GOOGLE_ACCESS_TOKEN_EXPIRY_BUFFER_MS
    ) {
      return this.#accessToken.value;
    }

    const body = new URLSearchParams({
      client_id: this.#clientId,
      client_secret: this.#clientSecret,
      grant_type: "refresh_token",
      refresh_token: this.#refreshToken,
    });
    const response = await this.#fetch("https://oauth2.googleapis.com/token", {
      body: body.toString(),
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
      signal: AbortSignal.timeout(DRIVE_API_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(
        `Google OAuth request failed with status ${response.status.toString()}: ${await response.text()}`,
      );
    }

    const parsedResponse = googleAccessTokenResponseSchema.parse(
      await response.json(),
    );

    this.#accessToken = {
      expiresAtMs: Date.now() + parsedResponse.expires_in * 1_000,
      value: parsedResponse.access_token,
    };

    return parsedResponse.access_token;
  }
}

function buildDriveDocumentText(request: LegalRequestRecord): string {
  const lines = [
    `${request.requestId} Legal Intake`,
    "",
    `Request type: ${request.classification ?? "Unclassified"}`,
    `Requester: ${request.requestingParty ?? request.slackRequesterUserId}`,
    `Department: ${request.department ?? "Unknown"}`,
    `Deadline: ${request.deadline ?? "Unknown"}`,
    `Slack channel: ${request.slackChannelId}`,
    `Slack thread timestamp: ${request.slackThreadTs}`,
    "",
    "Summary:",
    request.summary ?? "No summary provided.",
    "",
    "Collected details:",
    ...formatKnownDetails(request),
  ];

  return `${lines.join("\n")}\n`;
}

function formatKnownDetails(request: LegalRequestRecord): string[] {
  if (request.knownDetails.length === 0) {
    return ["- None provided."];
  }

  return request.knownDetails.map(
    (detail) => `- ${detail.label}: ${detail.value}`,
  );
}

function withQuery(url: string, query: Record<string, string>): string {
  const searchParams = new URLSearchParams(query);

  return `${url}?${searchParams.toString()}`;
}

function toDriveQueryString(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}
