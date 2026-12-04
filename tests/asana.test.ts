import { afterEach, describe, expect, it, vi } from "vitest";

import { createAsanaTaskCreator } from "../src/asana.js";
import type { LegalRequestRecord } from "../src/storage.js";

type FetchCall = {
  body?: FormData | string;
  headers: Record<string, string>;
  method: "POST" | "PUT";
  signal?: AbortSignal;
  url: string;
};

type DueDateCase = {
  dueOn: string;
  overrides: Partial<LegalRequestRecord>;
  rule: string;
};

const request: LegalRequestRecord = {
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

describe("createAsanaTaskCreator", () => {
  it.each(["AbortError", "TimeoutError"])(
    "names Asana on %s across API, upload, and body failures",
    async (name) => {
      for (const stage of ["API", "upload", "body"]) {
        const creator = createAsanaTaskCreator(
          {
            ASANA_ACCESS_TOKEN: "token",
            ASANA_ASSIGNEE_GID: "assignee",
            ASANA_COLLABORATOR_GID: "collaborator",
            ASANA_PROJECT_GID: "project",
          },
          () => {
            const error = new DOMException(
              "https://secret/?token=private response-body",
              name,
            );
            if (stage === "body") {
              return Promise.resolve({
                ok: true,
                status: 200,
                json: () => Promise.reject(error),
                text: () => Promise.resolve(""),
              });
            }
            return Promise.reject(error);
          },
        );
        const operation =
          stage === "upload"
            ? creator.uploadAttachment({
                content: new Blob(["file"]),
                contentType: null,
                fileName: "file.pdf",
                fileSizeBytes: 4,
                taskGid: "task",
              })
            : creator.ensureTask({ request });
        await expect(operation).rejects.toThrow(/^Asana request timed out$/);
      }
    },
  );

  it("gives task, follower, and notes API calls 30 seconds and uploads 120 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const creator = createAsanaTaskCreator(
      {
        ASANA_ACCESS_TOKEN: "token",
        ASANA_ASSIGNEE_GID: "assignee",
        ASANA_COLLABORATOR_GID: "collaborator",
        ASANA_PROJECT_GID: "project",
      },
      (_url, init) => {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: { gid: "task" } }),
          text: () => Promise.resolve(""),
        });
      },
    );
    try {
      await creator.ensureTask({ request });
      await creator.addFollower({ taskGid: "task" });
      await creator.updateTaskNotes({
        request: { ...request, asanaTaskGid: "task" },
      });
      await creator.uploadAttachment({
        content: new Blob(["file"]),
        contentType: null,
        fileName: "file.pdf",
        fileSizeBytes: 4,
        taskGid: "task",
      });
      expect(timeout.mock.calls).toEqual([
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

  it("creates a task in the configured project and adds Taylor as a follower", async () => {
    const calls: FetchCall[] = [];
    const creator = createAsanaTaskCreator(
      {
        ASANA_ACCESS_TOKEN: "asana-access-token",
        ASANA_ASSIGNEE_GID: "1200000000000008",
        ASANA_COLLABORATOR_GID: "1200000000000009",
        ASANA_PROJECT_GID: "1200000000000007",
      },
      (url, init) => {
        calls.push(captureFetchCall(url, init));

        return Promise.resolve({
          json() {
            return Promise.resolve({ data: { gid: "1201234567890" } });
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
      creator.ensureTask({
        request,
      }),
    ).resolves.toEqual({ gid: "1201234567890" });
    expect(calls).toHaveLength(1);
    await expect(
      creator.addFollower({ taskGid: "1201234567890" }),
    ).resolves.toBeUndefined();

    expect(calls).toHaveLength(2);
    expect(calls.at(0)).toEqual({
      body: JSON.stringify({
        data: {
          assignee: "1200000000000008",
          due_on: "2024-03-19",
          name: "LEGAL-000001: Contract Review",
          notes: `Request ID: LEGAL-000001
Request type: Contract Review
Requester: Jamie
Department: Marketing
Deadline: 2026-07-01
Legal workspace: Pending

Summary:
Review a vendor contract.

Collected details:
- Counterparty: Example Vendor`,
          projects: ["1200000000000007"],
        },
      }),
      headers: {
        Accept: "application/json",
        Authorization: "Bearer asana-access-token",
        "Content-Type": "application/json",
      },
      method: "POST",
      url: "https://app.asana.com/api/1.0/tasks",
    });
    expect(calls.at(1)).toEqual({
      body: JSON.stringify({
        data: {
          followers: ["1200000000000009"],
        },
      }),
      headers: {
        Accept: "application/json",
        Authorization: "Bearer asana-access-token",
        "Content-Type": "application/json",
      },
      method: "POST",
      url: "https://app.asana.com/api/1.0/tasks/1201234567890/addFollowers",
    });
  });

  it("updates notes and due date on an existing Asana task", async () => {
    const calls: FetchCall[] = [];
    const creator = createAsanaTaskCreator(
      {
        ASANA_ACCESS_TOKEN: "asana-access-token",
        ASANA_ASSIGNEE_GID: "1200000000000008",
        ASANA_COLLABORATOR_GID: "1200000000000009",
        ASANA_PROJECT_GID: "1200000000000007",
      },
      (url, init) => {
        calls.push(captureFetchCall(url, init));

        return Promise.resolve({
          json() {
            return Promise.resolve({ data: { gid: "1201234567890" } });
          },
          ok: true,
          status: 200,
          text() {
            return Promise.resolve("");
          },
        });
      },
    );
    const requestWithAsanaTask = {
      ...request,
      asanaTaskGid: "1201234567890",
      driveDocumentId: "document-123",
      driveFolderId: "folder-123",
    };

    await expect(
      creator.updateTaskNotes({
        request: requestWithAsanaTask,
      }),
    ).resolves.toBeUndefined();

    expect(calls).toEqual([
      {
        body: JSON.stringify({
          data: {
            due_on: "2024-03-19",
            notes: `Request ID: LEGAL-000001
Request type: Contract Review
Requester: Jamie
Department: Marketing
Deadline: 2026-07-01
Drive folder: https://drive.google.com/drive/folders/folder-123
Drive document: https://docs.google.com/document/d/document-123/edit

Summary:
Review a vendor contract.

Collected details:
- Counterparty: Example Vendor`,
          },
        }),
        headers: {
          Accept: "application/json",
          Authorization: "Bearer asana-access-token",
          "Content-Type": "application/json",
        },
        method: "PUT",
        url: "https://app.asana.com/api/1.0/tasks/1201234567890",
      },
    ]);
  });

  it.each<DueDateCase>([
    {
      rule: "contracts are due after seven business days, skipping weekends",
      overrides: {},
      dueOn: "2024-03-19",
    },
    {
      rule: "non-contracts are due after five business days, skipping weekends",
      overrides: { classification: "Marketing & Ad Review" },
      dueOn: "2024-03-15",
    },
    {
      rule: "unclassified requests are due after five business days",
      overrides: { classification: null },
      dueOn: "2024-03-15",
    },
    {
      rule: "urgent contracts are due on the request date, even on a weekend",
      overrides: { deadline: "Need this urgently" },
      dueOn: "2024-03-09",
    },
    {
      rule: "urgent non-contracts are due on the request date",
      overrides: {
        classification: "Marketing & Ad Review",
        deadline: "Need this urgently",
      },
      dueOn: "2024-03-09",
    },
    {
      rule: "malformed timestamps use today for the contract due date",
      overrides: { slackThreadTs: "invalid" },
      dueOn: "2026-10-19",
    },
    {
      rule: "negative timestamps use today for the non-contract due date",
      overrides: {
        classification: "Marketing & Ad Review",
        slackThreadTs: "-1.000000",
      },
      dueOn: "2026-10-15",
    },
    {
      rule: "empty timestamps make urgent requests due today",
      overrides: {
        deadline: "Need this urgently",
        slackThreadTs: "",
      },
      dueOn: "2026-10-08",
    },
  ])("sends due_on when $rule", async ({ overrides, dueOn }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-08T23:30:00.000Z"));

    const calls: FetchCall[] = [];
    const creator = createAsanaTaskCreator(
      {
        ASANA_ACCESS_TOKEN: "asana-access-token",
        ASANA_ASSIGNEE_GID: "1200000000000008",
        ASANA_COLLABORATOR_GID: "1200000000000009",
        ASANA_PROJECT_GID: "1200000000000007",
      },
      (url, init) => {
        calls.push(captureFetchCall(url, init));

        return Promise.resolve({
          json() {
            return Promise.resolve({ data: { gid: "1201234567890" } });
          },
          ok: true,
          status: 200,
          text() {
            return Promise.resolve("");
          },
        });
      },
    );

    await creator.ensureTask({ request: { ...request, ...overrides } });

    expect(calls).toHaveLength(1);
    const call = calls.at(0);

    if (call === undefined || typeof call.body !== "string") {
      throw new Error("Expected Asana task creation JSON body");
    }

    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://app.asana.com/api/1.0/tasks");
    const payload: unknown = JSON.parse(call.body);

    expect(payload).toMatchObject({ data: { due_on: dueOn } });
  });

  it("uploads file attachments with multipart form data", async () => {
    const calls: FetchCall[] = [];
    const creator = createAsanaTaskCreator(
      {
        ASANA_ACCESS_TOKEN: "asana-access-token",
        ASANA_ASSIGNEE_GID: "1200000000000008",
        ASANA_COLLABORATOR_GID: "1200000000000009",
        ASANA_PROJECT_GID: "1200000000000007",
      },
      (url, init) => {
        calls.push(captureFetchCall(url, init));

        return Promise.resolve({
          json() {
            return Promise.resolve({ data: { gid: "attachment-123" } });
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
      creator.uploadAttachment({
        content: new Blob(["contract-content"]),
        contentType: "application/pdf",
        fileName: "contract.pdf",
        fileSizeBytes: 16,
        taskGid: "task-123",
      }),
    ).resolves.toEqual({ gid: "attachment-123" });

    expect(calls).toHaveLength(1);
    const call = calls.at(0);

    if (call === undefined) {
      throw new Error("Expected Asana upload call");
    }

    expect(call.headers).toEqual({
      Accept: "application/json",
      Authorization: "Bearer asana-access-token",
    });
    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://app.asana.com/api/1.0/attachments");
    expect(call.body).toBeInstanceOf(FormData);

    if (!(call.body instanceof FormData)) {
      throw new Error("Expected multipart form data body");
    }

    expect(call.body.get("parent")).toBe("task-123");
    const file = call.body.get("file");

    if (!(file instanceof File)) {
      throw new Error("Expected file field");
    }

    expect(file.name).toBe("contract.pdf");
    expect(file.type).toBe("application/pdf");
    await expect(file.text()).resolves.toBe("contract-content");
  });

  it("rejects Slack files over Asana's attachment size limit before upload", async () => {
    const calls: FetchCall[] = [];
    const creator = createAsanaTaskCreator(
      {
        ASANA_ACCESS_TOKEN: "asana-access-token",
        ASANA_ASSIGNEE_GID: "1200000000000008",
        ASANA_COLLABORATOR_GID: "1200000000000009",
        ASANA_PROJECT_GID: "1200000000000007",
      },
      (url, init) => {
        calls.push(captureFetchCall(url, init));

        return Promise.resolve({
          json() {
            return Promise.resolve({ data: { gid: "attachment-123" } });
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
      creator.uploadAttachment({
        content: new Blob(["too-large"]),
        contentType: null,
        fileName: "large-video.mov",
        fileSizeBytes: 100 * 1_024 * 1_024 + 1,
        taskGid: "task-123",
      }),
    ).rejects.toThrow("larger than the 100 MB limit");
    expect(calls).toEqual([]);
  });

  it("throws when Asana attachment upload fails", async () => {
    const creator = createAsanaTaskCreator(
      {
        ASANA_ACCESS_TOKEN: "asana-access-token",
        ASANA_ASSIGNEE_GID: "1200000000000008",
        ASANA_COLLABORATOR_GID: "1200000000000009",
        ASANA_PROJECT_GID: "1200000000000007",
      },
      () => {
        return Promise.resolve({
          json() {
            return Promise.resolve({ data: { gid: "attachment-123" } });
          },
          ok: false,
          status: 403,
          text() {
            return Promise.resolve("forbidden");
          },
        });
      },
    );

    await expect(
      creator.uploadAttachment({
        content: new Blob(["contract-content"]),
        contentType: "application/pdf",
        fileName: "contract.pdf",
        fileSizeBytes: 16,
        taskGid: "task-123",
      }),
    ).rejects.toThrow("Asana request failed with status 403: forbidden");
  });
});

function captureFetchCall(
  url: string,
  { signal, ...init }: Omit<FetchCall, "url">,
): FetchCall {
  expect(signal).toBeInstanceOf(AbortSignal);
  return { ...init, url };
}
