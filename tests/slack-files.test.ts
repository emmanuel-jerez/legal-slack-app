import { describe, expect, it, vi } from "vitest";

import {
  createSlackFileDownloader,
  type SlackFileDownloadSource,
} from "../src/slack-files.js";

type SlackFileFetchCall = {
  headers: Record<string, string>;
  method: "GET";
  signal?: AbortSignal;
  url: string;
};

function createSlackFileSource(
  overrides: Partial<SlackFileDownloadSource> = {},
): SlackFileDownloadSource {
  return {
    fileName: "contract.pdf",
    fileSizeBytes: 16,
    urlPrivate: "https://files.slack.com/files-pri/T123-F123/contract.pdf",
    urlPrivateDownload:
      "https://files.slack.com/files-pri/T123-F123/download/contract.pdf",
    ...overrides,
  };
}

describe("createSlackFileDownloader", () => {
  it.each(["AbortError", "TimeoutError"])(
    "names Slack file download on %s, including body timeouts",
    async (name) => {
      for (const stage of ["fetch", "body"]) {
        const downloader = createSlackFileDownloader(
          { SLACK_BOT_TOKEN: "token" },
          () => {
            const error = new DOMException(
              "https://secret/?token=private response-body",
              name,
            );
            if (stage === "body") {
              return Promise.resolve({
                ok: true,
                status: 200,
                headers: { get: () => null },
                arrayBuffer: () => Promise.reject(error),
                text: () => Promise.resolve(""),
              });
            }
            return Promise.reject(error);
          },
        );
        await expect(
          downloader.downloadFile(createSlackFileSource()),
        ).rejects.toThrow(/^Slack file download request timed out$/);
      }
    },
  );

  it("gives file downloads 120 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const downloader = createSlackFileDownloader(
      { SLACK_BOT_TOKEN: "token" },
      (_url, init) => {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
          text: () => Promise.resolve(""),
        });
      },
    );
    try {
      await downloader.downloadFile(createSlackFileSource());
      expect(timeout.mock.calls).toEqual([[120_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("downloads Slack files with a bearer token and the private download URL", async () => {
    const calls: SlackFileFetchCall[] = [];
    const downloader = createSlackFileDownloader(
      { SLACK_BOT_TOKEN: "xoxb-token" },
      (url, init) => {
        calls.push(captureSlackFileFetchCall(url, init));

        return Promise.resolve({
          arrayBuffer() {
            return Promise.resolve(
              new TextEncoder().encode("contract-content").buffer,
            );
          },
          headers: {
            get(name: string) {
              return name.toLowerCase() === "content-type"
                ? "application/pdf"
                : null;
            },
          },
          ok: true,
          status: 200,
          text() {
            return Promise.resolve("");
          },
        });
      },
    );

    const file = await downloader.downloadFile(createSlackFileSource());

    expect(calls).toEqual([
      {
        headers: {
          Authorization: "Bearer xoxb-token",
        },
        method: "GET",
        url: "https://files.slack.com/files-pri/T123-F123/download/contract.pdf",
      },
    ]);
    expect(file).toMatchObject({
      contentType: "application/pdf",
      fileName: "contract.pdf",
      fileSizeBytes: 16,
    });
    await expect(file.content.text()).resolves.toBe("contract-content");
  });

  it("falls back to the private URL when Slack has no download URL", async () => {
    const calls: SlackFileFetchCall[] = [];
    const downloader = createSlackFileDownloader(
      { SLACK_BOT_TOKEN: "xoxb-token" },
      (url, init) => {
        calls.push(captureSlackFileFetchCall(url, init));

        return Promise.resolve({
          arrayBuffer() {
            return Promise.resolve(
              new TextEncoder().encode("preview-content").buffer,
            );
          },
          headers: {
            get() {
              return null;
            },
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
      downloader.downloadFile(
        createSlackFileSource({ urlPrivateDownload: null }),
      ),
    ).resolves.toMatchObject({
      contentType: null,
      fileName: "contract.pdf",
      fileSizeBytes: 16,
    });

    expect(calls).toEqual([
      {
        headers: {
          Authorization: "Bearer xoxb-token",
        },
        method: "GET",
        url: "https://files.slack.com/files-pri/T123-F123/contract.pdf",
      },
    ]);
  });

  it("throws when Slack file download fails", async () => {
    const downloader = createSlackFileDownloader(
      { SLACK_BOT_TOKEN: "xoxb-token" },
      () => {
        return Promise.resolve({
          arrayBuffer() {
            return Promise.resolve(new ArrayBuffer(0));
          },
          headers: {
            get() {
              return null;
            },
          },
          ok: false,
          status: 401,
          text() {
            return Promise.resolve("invalid_auth");
          },
        });
      },
    );

    await expect(
      downloader.downloadFile(createSlackFileSource()),
    ).rejects.toThrow(
      "Slack file download failed with status 401: invalid_auth",
    );
  });

  it("requires a private Slack file URL", async () => {
    const calls: SlackFileFetchCall[] = [];
    const downloader = createSlackFileDownloader(
      { SLACK_BOT_TOKEN: "xoxb-token" },
      (url, init) => {
        calls.push(captureSlackFileFetchCall(url, init));

        return Promise.resolve({
          arrayBuffer() {
            return Promise.resolve(new ArrayBuffer(0));
          },
          headers: {
            get() {
              return null;
            },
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
      downloader.downloadFile(
        createSlackFileSource({
          urlPrivate: null,
          urlPrivateDownload: null,
        }),
      ),
    ).rejects.toThrow("does not include a private URL");
    expect(calls).toEqual([]);
  });
});

function captureSlackFileFetchCall(
  url: string,
  { signal, ...init }: Omit<SlackFileFetchCall, "url">,
): SlackFileFetchCall {
  expect(signal).toBeInstanceOf(AbortSignal);
  return { ...init, url };
}
