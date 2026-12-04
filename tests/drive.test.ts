import { afterEach, describe, expect, it, vi } from "vitest";

import { createDriveWorkspaceCreator } from "../src/drive.js";
import type {
  CreateDriveWorkspaceInput,
  UploadDriveFileInput,
} from "../src/drive.js";
import type { LegalRequestRecord } from "../src/storage.js";

type FetchCall = {
  body?: FormData | string;
  headers: Record<string, string>;
  method: "GET" | "POST";
  signal?: AbortSignal;
  url: string;
};

type FetchResponse = {
  json(): Promise<unknown>;
  ok: boolean;
  status: number;
  text(): Promise<string>;
};

const request: LegalRequestRecord = {
  asanaFollowersReady: true,
  asanaTaskGid: "1201234567890",
  classification: "Contract Review",
  deadline: "2026-07-01",
  department: "Marketing",
  driveDocumentId: null,
  driveDocumentReady: false,
  driveFolderId: null,
  drivePermissionsReady: false,
  driveTypeFolderId: null,
  driveAccessReminderRequired: false,
  hasDriveLink: false,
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
};

const uploadInput: UploadDriveFileInput = {
  content: new Blob(["contract-content"]),
  contentType: "application/pdf",
  fileName: "contract.pdf",
  folderId: "request-folder-123",
};

describe("createDriveWorkspaceCreator", () => {
  it.each(["AbortError", "TimeoutError"])(
    "names Google Drive on %s across OAuth, JSON, upload, and body failures without exposing error details",
    async (name) => {
      for (const stage of ["OAuth", "JSON", "upload", "body"]) {
        const creator = createDriveWorkspaceCreator(
          buildDriveConfig([]),
          (url) => {
            const isOAuth = url === "https://oauth2.googleapis.com/token";
            if (stage === "OAuth" || !isOAuth) {
              const error = new DOMException(
                "https://secret/?token=private response-body",
                name,
              );
              if (stage === "body") {
                return Promise.resolve({
                  ...buildJsonResponse({}),
                  json: () => Promise.reject(error),
                });
              }
              return Promise.reject(error);
            }
            return Promise.resolve(
              buildJsonResponse({ access_token: "token", expires_in: 3600 }),
            );
          },
        );
        const operation =
          stage === "JSON"
            ? creator.createWorkspace({
                request,
                store: createDriveStageStore(request).store,
              })
            : creator.uploadFile(uploadInput);
        await expect(operation).rejects.toThrow(
          /^Google Drive request timed out$/,
        );
      }
    },
  );

  it("gives OAuth and JSON calls 30 seconds and uploads 120 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig(["legal@example.com"]),
      (url, init) => {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        if (url === "https://oauth2.googleapis.com/token") {
          return Promise.resolve(
            buildJsonResponse({ access_token: "token", expires_in: 3600 }),
          );
        }
        return Promise.resolve(buildJsonResponse({ id: "file", files: [] }));
      },
    );
    try {
      await creator.createWorkspace({
        request,
        store: createDriveStageStore(request).store,
      });
      await creator.uploadFile(uploadInput);
      expect(timeout.mock.calls).toEqual([
        [30_000],
        [30_000],
        [30_000],
        [30_000],
        [30_000],
        [30_000],
        [30_000],
        [30_000],
        [30_000],
        [30_000],
        [120_000],
      ]);
    } finally {
      timeout.mockRestore();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a stored type folder while a sibling resolution is in flight", async () => {
    const calls: FetchCall[] = [];
    const typeFolderLookupEntered = Promise.withResolvers<undefined>();
    const typeFolderResponse = Promise.withResolvers<FetchResponse>();
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig([]),
      (url, init) => {
        calls.push(captureFetchCall(url, init));
        if (url === "https://oauth2.googleapis.com/token") {
          return Promise.resolve(
            buildJsonResponse({
              access_token: "drive-access-token",
              expires_in: 3600,
            }),
          );
        }
        if (
          init.method === "GET" &&
          url.startsWith("https://www.googleapis.com/drive/v3/files?")
        ) {
          const query = new URL(url).searchParams.get("q");
          if (query?.includes("'legal-parent-folder-123' in parents")) {
            typeFolderLookupEntered.resolve(undefined);
            return typeFolderResponse.promise;
          }
          return Promise.resolve(
            buildJsonResponse({ files: [{ id: "recovered-request-folder" }] }),
          );
        }
        throw new Error("Unexpected Drive request");
      },
    );
    const readyRequest: LegalRequestRecord = {
      ...request,
      driveFolderId: "request-folder-123",
      driveDocumentId: "document-123",
      driveDocumentReady: true,
      drivePermissionsReady: true,
    };
    const siblingWorkspace = creator.createWorkspace({
      request: readyRequest,
      store: createDriveStageStore(readyRequest).store,
    });
    await typeFolderLookupEntered.promise;

    const storedFolderRequest: LegalRequestRecord = {
      ...readyRequest,
      driveTypeFolderId: "type-folder-B",
      driveFolderId: null,
      requestId: "LEGAL-000002",
      slackThreadTs: "1710000010.000000",
    };
    const workspace = await creator.createWorkspace({
      request: storedFolderRequest,
      store: createDriveStageStore(storedFolderRequest).store,
    });
    expect(calls).toContainEqual(
      driveLookupCall(
        "trashed = false and 'type-folder-B' in parents and name = 'LEGAL-000002 - Contract Review' and mimeType = 'application/vnd.google-apps.folder'",
      ),
    );
    expect(workspace.request.driveTypeFolderId).toBe("type-folder-B");
    expect(workspace.folderId).toBe("recovered-request-folder");

    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
    typeFolderResponse.resolve(
      buildJsonResponse({ files: [{ id: "type-folder-A" }] }),
    );
    expect((await siblingWorkspace).request.driveTypeFolderId).toBe(
      "type-folder-A",
    );
  });

  it("shares a failed type-folder lookup and retries resolution on the next call", async () => {
    const lookupEntered = Promise.withResolvers<undefined>();
    const failedLookup = Promise.withResolvers<FetchResponse>();
    let lookups = 0;
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig([]),
      (url, init) => {
        if (url === "https://oauth2.googleapis.com/token") {
          return Promise.resolve(
            buildJsonResponse({
              access_token: "drive-access-token",
              expires_in: 3600,
            }),
          );
        }
        if (
          init.method === "GET" &&
          url.startsWith("https://www.googleapis.com/drive/v3/files?")
        ) {
          lookups += 1;
          if (lookups === 1) {
            lookupEntered.resolve(undefined);
            return failedLookup.promise;
          }
          return Promise.resolve(
            buildJsonResponse({ files: [{ id: "type-folder-retried" }] }),
          );
        }
        throw new Error("Unexpected Drive request");
      },
    );
    const readyRequest = {
      ...request,
      driveFolderId: "request-folder-123",
      driveDocumentId: "document-123",
      driveDocumentReady: true,
      drivePermissionsReady: true,
    };
    const secondRequest = {
      ...readyRequest,
      requestId: "LEGAL-000002",
      slackThreadTs: "1710000010.000000",
    };
    const first = creator.createWorkspace({
      request: readyRequest,
      store: createDriveStageStore(readyRequest).store,
    });
    const second = creator.createWorkspace({
      request: secondRequest,
      store: createDriveStageStore(secondRequest).store,
    });
    const results = Promise.allSettled([first, second]);
    await lookupEntered.promise;
    failedLookup.resolve(buildTextResponse(503, "Unavailable"));
    expect((await results).map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(lookups).toBe(1);

    await expect(
      creator.createWorkspace({
        request: readyRequest,
        store: createDriveStageStore(readyRequest).store,
      }),
    ).resolves.toMatchObject({
      request: { driveTypeFolderId: "type-folder-retried" },
    });
    expect(lookups).toBe(2);
  });

  it("shares concurrent type-folder creation and looks up the folder again after settlement", async () => {
    const calls: FetchCall[] = [];
    const creatingTypeFolder = Promise.withResolvers<undefined>();
    const typeFolderResponse = Promise.withResolvers<FetchResponse>();
    const typeFolderBody = JSON.stringify({
      mimeType: "application/vnd.google-apps.folder",
      name: "Contract Review",
      parents: ["legal-parent-folder-123"],
    });
    let resourceCount = 0;
    let typeFolderLookups = 0;
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig([]),
      (url, init) => {
        calls.push(captureFetchCall(url, init));
        if (url === "https://oauth2.googleapis.com/token") {
          return Promise.resolve(
            buildJsonResponse({
              access_token: "drive-access-token",
              expires_in: 3600,
            }),
          );
        }
        if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
          if (init.method === "GET") {
            const query = new URL(url).searchParams.get("q");
            if (query?.includes("name = 'Contract Review'")) {
              typeFolderLookups += 1;
              if (typeFolderLookups > 1) {
                return Promise.resolve(
                  buildJsonResponse({
                    files: [{ id: "type-folder-replacement" }],
                  }),
                );
              }
            }
            return Promise.resolve(buildJsonResponse({ files: [] }));
          }
          if (init.body === typeFolderBody) {
            creatingTypeFolder.resolve(undefined);
            return typeFolderResponse.promise;
          }
          resourceCount += 1;
          return Promise.resolve(
            buildJsonResponse({ id: `resource-${resourceCount.toString()}` }),
          );
        }
        return Promise.resolve(buildJsonResponse({}));
      },
    );
    const secondRequest = {
      ...request,
      requestId: "LEGAL-000002",
      slackThreadTs: "1710000010.000000",
    };
    const first = creator.createWorkspace({
      request,
      store: createDriveStageStore(request).store,
    });
    const second = creator.createWorkspace({
      request: secondRequest,
      store: createDriveStageStore(secondRequest).store,
    });
    await creatingTypeFolder.promise;
    typeFolderResponse.resolve(buildJsonResponse({ id: "type-folder-123" }));
    const workspaces = await Promise.all([first, second]);

    expect(
      calls.filter(
        (call) => call.method === "POST" && call.body === typeFolderBody,
      ),
    ).toHaveLength(1);
    expect(
      workspaces.map((workspace) => workspace.request.driveTypeFolderId),
    ).toEqual(["type-folder-123", "type-folder-123"]);
    expect(workspaces[0].folderId).not.toBe(workspaces[1].folderId);
    expect(workspaces[0].documentId).not.toBe(workspaces[1].documentId);

    const thirdRequest = {
      ...request,
      requestId: "LEGAL-000003",
      slackThreadTs: "1710000020.000000",
    };
    const laterWorkspace = await creator.createWorkspace({
      request: thirdRequest,
      store: createDriveStageStore(thirdRequest).store,
    });
    expect(
      calls.filter(
        (call) => call.method === "POST" && call.body === typeFolderBody,
      ),
    ).toHaveLength(1);
    expect(
      calls.filter(
        (call) =>
          call.method === "GET" &&
          new URL(call.url).searchParams
            .get("q")
            ?.includes("name = 'Contract Review'"),
      ),
    ).toHaveLength(2);
    expect(laterWorkspace.request.driveTypeFolderId).toBe(
      "type-folder-replacement",
    );
    expect(calls).toContainEqual(
      driveLookupCall(
        "trashed = false and 'type-folder-replacement' in parents and name = 'LEGAL-000003 - Contract Review' and mimeType = 'application/vnd.google-apps.folder'",
      ),
    );

    const otherClassificationRequest: LegalRequestRecord = {
      ...request,
      classification: "HR",
      requestId: "LEGAL-000004",
      slackThreadTs: "1710000030.000000",
    };
    const otherWorkspace = await creator.createWorkspace({
      request: otherClassificationRequest,
      store: createDriveStageStore(otherClassificationRequest).store,
    });
    expect(otherWorkspace.request.driveTypeFolderId).not.toBe(
      "type-folder-123",
    );
  });

  it.each([
    {
      details: "request details",
      request,
      typeFolderName: "Contract Review",
      requestFolderName: "LEGAL-000001 - Contract Review",
      typeFolderQuery:
        "trashed = false and 'legal-parent-folder-123' in parents and name = 'Contract Review' and mimeType = 'application/vnd.google-apps.folder'",
      requestFolderQuery:
        "trashed = false and 'type-folder-123' in parents and name = 'LEGAL-000001 - Contract Review' and mimeType = 'application/vnd.google-apps.folder'",
      documentName: "LEGAL-000001 Legal Intake",
      documentQuery:
        "trashed = false and 'request-folder-123' in parents and name = 'LEGAL-000001 Legal Intake' and mimeType = 'application/vnd.google-apps.document'",
      documentText: `LEGAL-000001 Legal Intake

Request type: Contract Review
Requester: Jamie
Department: Marketing
Deadline: 2026-07-01
Slack channel: D123
Slack thread timestamp: 1710000000.000000

Summary:
Review a vendor contract.

Collected details:
- Counterparty: Example Vendor
`,
    },
    {
      details: "a quoted request ID",
      request: { ...request, requestId: "LEGAL-000001's" },
      typeFolderName: "Contract Review",
      requestFolderName: "LEGAL-000001's - Contract Review",
      typeFolderQuery:
        "trashed = false and 'legal-parent-folder-123' in parents and name = 'Contract Review' and mimeType = 'application/vnd.google-apps.folder'",
      requestFolderQuery:
        "trashed = false and 'type-folder-123' in parents and name = 'LEGAL-000001\\'s - Contract Review' and mimeType = 'application/vnd.google-apps.folder'",
      documentName: "LEGAL-000001's Legal Intake",
      documentQuery:
        "trashed = false and 'request-folder-123' in parents and name = 'LEGAL-000001\\'s Legal Intake' and mimeType = 'application/vnd.google-apps.document'",
      documentText: `LEGAL-000001's Legal Intake

Request type: Contract Review
Requester: Jamie
Department: Marketing
Deadline: 2026-07-01
Slack channel: D123
Slack thread timestamp: 1710000000.000000

Summary:
Review a vendor contract.

Collected details:
- Counterparty: Example Vendor
`,
    },
    {
      details: "missing request details",
      request: {
        ...request,
        classification: null,
        deadline: null,
        department: null,
        knownDetails: [],
        requestingParty: null,
        summary: null,
      },
      typeFolderName: "Unclassified",
      requestFolderName: "LEGAL-000001 - Legal Request",
      typeFolderQuery:
        "trashed = false and 'legal-parent-folder-123' in parents and name = 'Unclassified' and mimeType = 'application/vnd.google-apps.folder'",
      requestFolderQuery:
        "trashed = false and 'type-folder-123' in parents and name = 'LEGAL-000001 - Legal Request' and mimeType = 'application/vnd.google-apps.folder'",
      documentName: "LEGAL-000001 Legal Intake",
      documentQuery:
        "trashed = false and 'request-folder-123' in parents and name = 'LEGAL-000001 Legal Intake' and mimeType = 'application/vnd.google-apps.document'",
      documentText: `LEGAL-000001 Legal Intake

Request type: Unclassified
Requester: U123
Department: Unknown
Deadline: Unknown
Slack channel: D123
Slack thread timestamp: 1710000000.000000

Summary:
No summary provided.

Collected details:
- None provided.
`,
    },
  ])(
    "creates request folders, a document, and shares the request folder with $details",
    async ({
      request: workspaceRequest,
      typeFolderName,
      requestFolderName,
      typeFolderQuery,
      requestFolderQuery,
      documentName,
      documentQuery,
      documentText,
    }) => {
      const { store } = createDriveStageStore(workspaceRequest);
      const calls: FetchCall[] = [];
      const responseIds = [
        "type-folder-123",
        "request-folder-123",
        "document-123",
      ];
      const creator = createDriveWorkspaceCreator(
        {
          GOOGLE_CLIENT_ID: "google-client-id",
          GOOGLE_CLIENT_SECRET: "google-client-secret",
          GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: [
            "sasha.reed@beautyco.example",
            "taylor.brooks@beautyco.example",
          ],
          GOOGLE_DRIVE_PARENT_FOLDER_ID: "legal-parent-folder-123",
          GOOGLE_REFRESH_TOKEN: "google-refresh-token",
        },
        (url, init) => {
          calls.push(captureFetchCall(url, init));
          if (
            init.method === "POST" &&
            url === "https://oauth2.googleapis.com/token"
          ) {
            return Promise.resolve({
              json() {
                return Promise.resolve({
                  access_token: "drive-access-token",
                  expires_in: 3600,
                });
              },
              ok: true,
              status: 200,
              text() {
                return Promise.resolve("");
              },
            });
          }

          if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
            return Promise.resolve(
              buildJsonResponse(
                init.method === "GET"
                  ? { files: [] }
                  : { id: responseIds.shift() },
              ),
            );
          }

          if (
            init.method === "GET" &&
            url ===
              "https://docs.googleapis.com/v1/documents/document-123?fields=body"
          ) {
            return Promise.resolve(buildJsonResponse({ body: {} }));
          }

          if (
            init.method === "POST" &&
            (url ===
              "https://docs.googleapis.com/v1/documents/document-123:batchUpdate" ||
              url.startsWith(
                "https://www.googleapis.com/drive/v3/files/request-folder-123/permissions?",
              ))
          ) {
            return Promise.resolve(buildJsonResponse({}));
          }

          throw new Error(
            "Unexpected Google request: " + init.method + " " + url,
          );
        },
      );

      await expect(
        creator.createWorkspace({ request: workspaceRequest, store }),
      ).resolves.toMatchObject({
        documentId: "document-123",
        folderId: "request-folder-123",
        request: {
          driveDocumentId: "document-123",
          driveDocumentReady: true,
          driveFolderId: "request-folder-123",
          drivePermissionsReady: true,
          driveTypeFolderId: "type-folder-123",
        },
      });

      expect(calls).toEqual([
        {
          body: "client_id=google-client-id&client_secret=google-client-secret&grant_type=refresh_token&refresh_token=google-refresh-token",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          method: "POST",
          url: "https://oauth2.googleapis.com/token",
        },
        driveLookupCall(typeFolderQuery),
        {
          body: JSON.stringify({
            mimeType: "application/vnd.google-apps.folder",
            name: typeFolderName,
            parents: ["legal-parent-folder-123"],
          }),
          headers: googleHeaders(),
          method: "POST",
          url: "https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true",
        },
        driveLookupCall(requestFolderQuery),
        {
          body: JSON.stringify({
            mimeType: "application/vnd.google-apps.folder",
            name: requestFolderName,
            parents: ["type-folder-123"],
          }),
          headers: googleHeaders(),
          method: "POST",
          url: "https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true",
        },
        driveLookupCall(documentQuery),
        {
          body: JSON.stringify({
            mimeType: "application/vnd.google-apps.document",
            name: documentName,
            parents: ["request-folder-123"],
          }),
          headers: googleHeaders(),
          method: "POST",
          url: "https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true",
        },
        {
          headers: googleHeaders(),
          method: "GET",
          url: "https://docs.googleapis.com/v1/documents/document-123?fields=body",
        },
        {
          body: JSON.stringify({
            requests: [
              {
                insertText: {
                  location: { index: 1 },
                  text: documentText,
                },
              },
            ],
          }),
          headers: googleHeaders(),
          method: "POST",
          url: "https://docs.googleapis.com/v1/documents/document-123:batchUpdate",
        },
        {
          body: JSON.stringify({
            emailAddress: "sasha.reed@beautyco.example",
            role: "writer",
            type: "user",
          }),
          headers: googleHeaders(),
          method: "POST",
          url: "https://www.googleapis.com/drive/v3/files/request-folder-123/permissions?sendNotificationEmail=false&supportsAllDrives=true",
        },
        {
          body: JSON.stringify({
            emailAddress: "taylor.brooks@beautyco.example",
            role: "writer",
            type: "user",
          }),
          headers: googleHeaders(),
          method: "POST",
          url: "https://www.googleapis.com/drive/v3/files/request-folder-123/permissions?sendNotificationEmail=false&supportsAllDrives=true",
        },
      ]);
    },
  );

  it("uploads files to a request folder with multipart form data", async () => {
    const calls: FetchCall[] = [];
    const creator = createDriveWorkspaceCreator(
      {
        GOOGLE_CLIENT_ID: "google-client-id",
        GOOGLE_CLIENT_SECRET: "google-client-secret",
        GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: [],
        GOOGLE_DRIVE_PARENT_FOLDER_ID: "legal-parent-folder-123",
        GOOGLE_REFRESH_TOKEN: "google-refresh-token",
      },
      (url, init) => {
        calls.push(captureFetchCall(url, init));

        if (url === "https://oauth2.googleapis.com/token") {
          return Promise.resolve({
            json() {
              return Promise.resolve({
                access_token: "drive-access-token",
                expires_in: 3600,
              });
            },
            ok: true,
            status: 200,
            text() {
              return Promise.resolve("");
            },
          });
        }

        return Promise.resolve({
          json() {
            return Promise.resolve({ id: "drive-file-123" });
          },
          ok: true,
          status: 200,
          text() {
            return Promise.resolve("");
          },
        });
      },
    );

    await expect(
      creator.uploadFile({
        content: new Blob(["contract-content"]),
        contentType: "application/pdf",
        fileName: "contract.pdf",
        folderId: "request-folder-123",
      }),
    ).resolves.toEqual({ id: "drive-file-123" });

    expect(calls).toHaveLength(2);
    const call = calls.at(1);

    if (call === undefined) {
      throw new Error("Expected Drive upload call");
    }

    expect(call.headers).toEqual({
      Accept: "application/json",
      Authorization: "Bearer drive-access-token",
    });
    expect(call.method).toBe("POST");
    expect(call.url).toBe(
      "https://www.googleapis.com/upload/drive/v3/files?fields=id&uploadType=multipart&supportsAllDrives=true",
    );
    expect(call.body).toBeInstanceOf(FormData);

    if (!(call.body instanceof FormData)) {
      throw new Error("Expected multipart form data body");
    }

    const metadata = call.body.get("metadata");
    const file = call.body.get("file");

    if (!(metadata instanceof File) || !(file instanceof File)) {
      throw new Error("Expected metadata and file fields");
    }

    await expect(metadata.text()).resolves.toBe(
      JSON.stringify({
        name: "contract.pdf",
        parents: ["request-folder-123"],
      }),
    );
    expect(file.name).toBe("contract.pdf");
    expect(file.type).toBe("application/pdf");
    await expect(file.text()).resolves.toBe("contract-content");
  });

  it("reuses an access token before the pre-expiry refresh window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-08T12:00:00.000Z"));

    const calls: FetchCall[] = [];
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig([]),
      (url, init) => {
        calls.push(captureFetchCall(url, init));
        if (
          init.method === "POST" &&
          url === "https://oauth2.googleapis.com/token"
        ) {
          return Promise.resolve(
            buildJsonResponse({
              access_token: "reused-access-token",
              expires_in: 3600,
            }),
          );
        }

        if (
          init.method === "POST" &&
          url ===
            "https://www.googleapis.com/upload/drive/v3/files?fields=id&uploadType=multipart&supportsAllDrives=true"
        ) {
          return Promise.resolve(buildJsonResponse({ id: "drive-file-123" }));
        }

        throw new Error(
          "Unexpected Google request: " + init.method + " " + url,
        );
      },
    );

    await expect(creator.uploadFile(uploadInput)).resolves.toEqual({
      id: "drive-file-123",
    });
    vi.setSystemTime(new Date("2026-06-08T12:10:00.000Z"));
    await expect(creator.uploadFile(uploadInput)).resolves.toEqual({
      id: "drive-file-123",
    });

    expect(
      calls.filter(
        (call) => call.url === "https://oauth2.googleapis.com/token",
      ),
    ).toHaveLength(1);
    expect(
      calls
        .filter((call) => call.url !== "https://oauth2.googleapis.com/token")
        .map((call) => call.headers["Authorization"]),
    ).toEqual(["Bearer reused-access-token", "Bearer reused-access-token"]);
  });

  it("refreshes an access token before expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-08T12:00:00.000Z"));

    const calls: FetchCall[] = [];
    const tokenResponses = ["first-access-token", "second-access-token"];
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig([]),
      (url, init) => {
        calls.push(captureFetchCall(url, init));
        if (
          init.method === "POST" &&
          url === "https://oauth2.googleapis.com/token"
        ) {
          return Promise.resolve(
            buildJsonResponse({
              access_token: tokenResponses.shift(),
              expires_in: 120,
            }),
          );
        }

        if (
          init.method === "POST" &&
          url ===
            "https://www.googleapis.com/upload/drive/v3/files?fields=id&uploadType=multipart&supportsAllDrives=true"
        ) {
          return Promise.resolve(buildJsonResponse({ id: "drive-file-123" }));
        }

        throw new Error(
          "Unexpected Google request: " + init.method + " " + url,
        );
      },
    );

    await expect(creator.uploadFile(uploadInput)).resolves.toEqual({
      id: "drive-file-123",
    });
    vi.setSystemTime(new Date("2026-06-08T12:01:01.000Z"));
    await expect(creator.uploadFile(uploadInput)).resolves.toEqual({
      id: "drive-file-123",
    });

    expect(
      calls.filter(
        (call) => call.url === "https://oauth2.googleapis.com/token",
      ),
    ).toHaveLength(2);
    expect(
      calls
        .filter((call) => call.url !== "https://oauth2.googleapis.com/token")
        .map((call) => call.headers["Authorization"]),
    ).toEqual(["Bearer first-access-token", "Bearer second-access-token"]);
  });

  it("refreshes the access token and retries once after a Google 401", async () => {
    const calls: FetchCall[] = [];
    const tokenResponses = ["expired-access-token", "fresh-access-token"];
    let firstDriveRequest = true;
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig([]),
      (url, init) => {
        calls.push(captureFetchCall(url, init));
        if (
          init.method === "POST" &&
          url === "https://oauth2.googleapis.com/token"
        ) {
          return Promise.resolve(
            buildJsonResponse({
              access_token: tokenResponses.shift(),
              expires_in: 3600,
            }),
          );
        }

        if (
          init.method === "POST" &&
          url ===
            "https://www.googleapis.com/upload/drive/v3/files?fields=id&uploadType=multipart&supportsAllDrives=true"
        ) {
          if (firstDriveRequest) {
            firstDriveRequest = false;
            return Promise.resolve(buildTextResponse(401, "Unauthorized"));
          }

          return Promise.resolve(buildJsonResponse({ id: "drive-file-123" }));
        }

        throw new Error(
          "Unexpected Google request: " + init.method + " " + url,
        );
      },
    );

    await expect(creator.uploadFile(uploadInput)).resolves.toEqual({
      id: "drive-file-123",
    });

    expect(
      calls.filter(
        (call) => call.url === "https://oauth2.googleapis.com/token",
      ),
    ).toHaveLength(2);
    expect(
      calls
        .filter((call) => call.url !== "https://oauth2.googleapis.com/token")
        .map((call) => call.headers["Authorization"]),
    ).toEqual(["Bearer expired-access-token", "Bearer fresh-access-token"]);
  });

  it.each([
    {
      failure: "an error status",
      refreshResponse: buildTextResponse(400, "invalid_grant"),
      expectedError: {
        name: "Error",
        message: "Google OAuth request failed with status 400: invalid_grant",
      },
    },
    {
      failure: "an invalid body",
      refreshResponse: buildJsonResponse({ expires_in: 3600 }),
      expectedError: {
        name: "ZodError",
        issues: [
          {
            code: "invalid_type",
            expected: "string",
            path: ["access_token"],
          },
        ],
      },
    },
  ])(
    "surfaces the refresh failure without retrying the upload when the token endpoint returns $failure after a 401",
    async ({ refreshResponse, expectedError }) => {
      const calls: FetchCall[] = [];
      const tokenResponses = [
        buildJsonResponse({
          access_token: "expired-access-token",
          expires_in: 3600,
        }),
        refreshResponse,
      ];
      let firstDriveRequest = true;
      const creator = createDriveWorkspaceCreator(
        buildDriveConfig([]),
        (url, init) => {
          calls.push(captureFetchCall(url, init));

          if (url === "https://oauth2.googleapis.com/token") {
            const response = tokenResponses.shift();

            if (response === undefined) {
              throw new Error("Unexpected additional token request");
            }

            return Promise.resolve(response);
          }

          if (
            init.method === "POST" &&
            url ===
              "https://www.googleapis.com/upload/drive/v3/files?fields=id&uploadType=multipart&supportsAllDrives=true"
          ) {
            if (firstDriveRequest) {
              firstDriveRequest = false;
              return Promise.resolve(buildTextResponse(401, "Unauthorized"));
            }

            return Promise.resolve(buildJsonResponse({ id: "drive-file-123" }));
          }

          throw new Error(
            "Unexpected Google request: " + init.method + " " + url,
          );
        },
      );

      await expect(creator.uploadFile(uploadInput)).rejects.toMatchObject(
        expectedError,
      );
      expect(
        calls.filter(
          (call) => call.url === "https://oauth2.googleapis.com/token",
        ),
      ).toHaveLength(2);
      expect(
        calls
          .filter((call) => call.url !== "https://oauth2.googleapis.com/token")
          .map((call) => call.headers["Authorization"]),
      ).toEqual(["Bearer expired-access-token"]);
    },
  );

  it.each([
    {
      stage: "lookup GET",
      failedRequest: driveLookupCall(
        "trashed = false and 'legal-parent-folder-123' in parents and name = 'Contract Review' and mimeType = 'application/vnd.google-apps.folder'",
      ),
    },
    {
      stage: "create POST",
      failedRequest: {
        body: JSON.stringify({
          mimeType: "application/vnd.google-apps.folder",
          name: "Contract Review",
          parents: ["legal-parent-folder-123"],
        }),
        method: "POST",
        url: "https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true",
      },
    },
  ])(
    "refreshes the token and retries the first $stage once after a 401 while creating a workspace",
    async ({ failedRequest }) => {
      const { store } = createDriveStageStore(request);
      const calls: FetchCall[] = [];
      const tokenResponses = ["expired-access-token", "fresh-access-token"];
      const responseIds = [
        "type-folder-123",
        "request-folder-123",
        "document-123",
      ];
      let unauthorizedResponseSent = false;
      const creator = createDriveWorkspaceCreator(
        buildDriveConfig([]),
        (url, init) => {
          calls.push(captureFetchCall(url, init));

          if (
            init.method === "POST" &&
            url === "https://oauth2.googleapis.com/token"
          ) {
            return Promise.resolve(
              buildJsonResponse({
                access_token: tokenResponses.shift(),
                expires_in: 3600,
              }),
            );
          }

          if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
            if (
              init.method === failedRequest.method &&
              !unauthorizedResponseSent
            ) {
              unauthorizedResponseSent = true;
              return Promise.resolve(buildTextResponse(401, "Unauthorized"));
            }

            return Promise.resolve(
              buildJsonResponse(
                init.method === "GET"
                  ? { files: [] }
                  : { id: responseIds.shift() },
              ),
            );
          }

          if (
            init.method === "GET" &&
            url ===
              "https://docs.googleapis.com/v1/documents/document-123?fields=body"
          ) {
            return Promise.resolve(buildJsonResponse({ body: {} }));
          }

          if (
            init.method === "POST" &&
            url ===
              "https://docs.googleapis.com/v1/documents/document-123:batchUpdate"
          ) {
            return Promise.resolve(buildJsonResponse({}));
          }

          throw new Error(
            "Unexpected Google request: " + init.method + " " + url,
          );
        },
      );

      await expect(
        creator.createWorkspace({ request, store }),
      ).resolves.toMatchObject({
        documentId: "document-123",
        folderId: "request-folder-123",
        request: {
          driveTypeFolderId: "type-folder-123",
          driveFolderId: "request-folder-123",
          driveDocumentId: "document-123",
          driveDocumentReady: true,
          drivePermissionsReady: true,
        },
      });

      expect(
        calls.filter(
          (call) => call.url === "https://oauth2.googleapis.com/token",
        ),
      ).toHaveLength(2);
      expect(
        calls.filter(
          (call) =>
            call.method === failedRequest.method &&
            call.url === failedRequest.url &&
            call.body === failedRequest.body,
        ),
      ).toEqual([
        {
          ...failedRequest,
          headers: {
            Accept: "application/json",
            Authorization: "Bearer expired-access-token",
            "Content-Type": "application/json",
          },
        },
        {
          ...failedRequest,
          headers: {
            Accept: "application/json",
            Authorization: "Bearer fresh-access-token",
            "Content-Type": "application/json",
          },
        },
      ]);
    },
  );

  it("looks up existing Drive resources and persists each recovered stage", async () => {
    const calls: FetchCall[] = [];
    const responseIds = [
      "existing-type-folder-123",
      "existing-request-folder-123",
      "existing-document-123",
    ];
    const { savedStages, store } = createDriveStageStore(request);
    const creator = createDriveWorkspaceCreator(
      buildDriveConfig(["sasha.reed@beautyco.example"]),
      (url, init) => {
        calls.push(captureFetchCall(url, init));

        if (
          init.method === "POST" &&
          url === "https://oauth2.googleapis.com/token"
        ) {
          return Promise.resolve(
            buildJsonResponse({
              access_token: "drive-access-token",
              expires_in: 3600,
            }),
          );
        }

        if (
          init.method === "GET" &&
          url.startsWith("https://www.googleapis.com/drive/v3/files?")
        ) {
          return Promise.resolve(
            buildJsonResponse({ files: [{ id: responseIds.shift() }] }),
          );
        }

        if (
          init.method === "GET" &&
          url ===
            "https://docs.googleapis.com/v1/documents/existing-document-123?fields=body"
        ) {
          return Promise.resolve(
            buildJsonResponse({
              body: {
                content: [
                  {
                    paragraph: {
                      elements: [
                        {
                          textRun: {
                            content: `LEGAL-000001 Legal Intake

Request type: Contract Review
Requester: Jamie
Department: Marketing
Deadline: 2026-07-01
Slack channel: D123
Slack thread timestamp: 1710000000.000000

Summary:
Review a vendor contract.

Collected details:
- Counterparty: Example Vendor
`,
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            }),
          );
        }

        return Promise.resolve(buildJsonResponse({}));
      },
    );

    await expect(
      creator.createWorkspace({ request, store }),
    ).resolves.toMatchObject({
      documentId: "existing-document-123",
      folderId: "existing-request-folder-123",
    });

    expect(savedStages).toEqual([
      "type-folder:existing-type-folder-123",
      "request-folder:existing-request-folder-123",
      "document:existing-document-123",
      "document-ready",
      "permissions-ready",
    ]);
    expect(calls.map((call) => call.method)).toEqual([
      "POST",
      "GET",
      "GET",
      "GET",
      "GET",
      "POST",
    ]);
    expect(
      calls.filter((call) =>
        call.url.startsWith("https://www.googleapis.com/drive/v3/files?"),
      ),
    ).toHaveLength(3);
  });
});

function googleHeaders(): Record<string, string> {
  return {
    Accept: "application/json",
    Authorization: "Bearer drive-access-token",
    "Content-Type": "application/json",
  };
}

function buildDriveConfig(
  approvedRecipientEmails: string[],
): Parameters<typeof createDriveWorkspaceCreator>[0] {
  return {
    GOOGLE_CLIENT_ID: "google-client-id",
    GOOGLE_CLIENT_SECRET: "google-client-secret",
    GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: approvedRecipientEmails,
    GOOGLE_DRIVE_PARENT_FOLDER_ID: "legal-parent-folder-123",
    GOOGLE_REFRESH_TOKEN: "google-refresh-token",
  };
}

function buildJsonResponse(json: unknown): FetchResponse {
  return {
    json() {
      return Promise.resolve(json);
    },
    ok: true,
    status: 200,
    text() {
      return Promise.resolve("");
    },
  };
}

function buildTextResponse(status: number, text: string): FetchResponse {
  return {
    json() {
      return Promise.resolve({});
    },
    ok: false,
    status,
    text() {
      return Promise.resolve(text);
    },
  };
}

function createDriveStageStore(initialRequest: LegalRequestRecord): {
  savedStages: string[];
  store: CreateDriveWorkspaceInput["store"];
} {
  const savedStages: string[] = [];
  let currentRequest = initialRequest;

  function updateRequest(
    stage: string,
    nextRequest: Partial<
      Pick<
        LegalRequestRecord,
        | "driveDocumentId"
        | "driveDocumentReady"
        | "driveFolderId"
        | "drivePermissionsReady"
        | "driveTypeFolderId"
      >
    >,
  ): Promise<LegalRequestRecord> {
    savedStages.push(stage);
    currentRequest = { ...currentRequest, ...nextRequest };

    return Promise.resolve(currentRequest);
  }

  return {
    savedStages,
    store: {
      markDriveDocumentReady() {
        return updateRequest("document-ready", { driveDocumentReady: true });
      },
      markDrivePermissionsReady() {
        return updateRequest("permissions-ready", {
          drivePermissionsReady: true,
        });
      },
      saveDriveDocumentId({ driveDocumentId }) {
        return updateRequest(`document:${driveDocumentId}`, {
          driveDocumentId,
        });
      },
      saveDriveRequestFolderId({ driveFolderId }) {
        return updateRequest(`request-folder:${driveFolderId}`, {
          driveFolderId,
        });
      },
      saveDriveTypeFolderId({ driveTypeFolderId }) {
        return updateRequest(`type-folder:${driveTypeFolderId}`, {
          driveTypeFolderId,
        });
      },
    },
  };
}

function driveLookupCall(query: string): FetchCall {
  const searchParams = new URLSearchParams({
    fields: "files(id)",
    includeItemsFromAllDrives: "true",
    pageSize: "1",
    q: query,
    supportsAllDrives: "true",
  });

  return {
    headers: googleHeaders(),
    method: "GET",
    url: "https://www.googleapis.com/drive/v3/files?" + searchParams.toString(),
  };
}

function captureFetchCall(
  url: string,
  { signal, ...init }: Omit<FetchCall, "url">,
): FetchCall {
  expect(signal).toBeInstanceOf(AbortSignal);
  return { ...init, url };
}
