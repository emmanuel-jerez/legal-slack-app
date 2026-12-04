import { withServiceTimeout } from "./errors.js";

import type { RuntimeConfig } from "./config.js";

const SLACK_FILE_DOWNLOAD_TIMEOUT_MS = 120_000;

type SlackFileDownloadFetch = (
  input: string,
  init: {
    headers: Record<string, string>;
    method: "GET";
    signal?: AbortSignal;
  },
) => Promise<{
  arrayBuffer(): Promise<ArrayBuffer>;
  headers: {
    get(name: string): string | null;
  };
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export type SlackFileDownloadSource = {
  fileName: string;
  fileSizeBytes: number | null;
  urlPrivate: string | null;
  urlPrivateDownload: string | null;
};

export type DownloadedSlackFile = {
  content: Blob;
  contentType: string | null;
  fileName: string;
  fileSizeBytes: number | null;
};

export type SlackFileDownloader = {
  downloadFile(input: SlackFileDownloadSource): Promise<DownloadedSlackFile>;
};

export function createSlackFileDownloader(
  config: Pick<RuntimeConfig, "SLACK_BOT_TOKEN">,
  fetchImplementation: SlackFileDownloadFetch = fetch,
): SlackFileDownloader {
  const downloader = new FetchSlackFileDownloader(
    config.SLACK_BOT_TOKEN,
    fetchImplementation,
  );
  return {
    downloadFile: (input) =>
      withServiceTimeout("Slack file download", () =>
        downloader.downloadFile(input),
      ),
  };
}

class FetchSlackFileDownloader implements SlackFileDownloader {
  readonly #botToken: string;

  readonly #fetch: SlackFileDownloadFetch;

  constructor(botToken: string, fetchImplementation: SlackFileDownloadFetch) {
    this.#botToken = botToken;
    this.#fetch = fetchImplementation;
  }

  async downloadFile({
    fileName,
    fileSizeBytes,
    urlPrivate,
    urlPrivateDownload,
  }: SlackFileDownloadSource): Promise<DownloadedSlackFile> {
    const downloadUrl = urlPrivateDownload ?? urlPrivate;

    if (downloadUrl === null) {
      throw new Error(`Slack file ${fileName} does not include a private URL`);
    }

    const response = await this.#fetch(downloadUrl, {
      headers: {
        Authorization: `Bearer ${this.#botToken}`,
      },
      method: "GET",
      signal: AbortSignal.timeout(SLACK_FILE_DOWNLOAD_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(
        `Slack file download failed with status ${response.status.toString()}: ${await response.text()}`,
      );
    }

    const contentType = response.headers.get("content-type");
    const content = new Blob([await response.arrayBuffer()], {
      ...(contentType === null ? {} : { type: contentType }),
    });

    return {
      content,
      contentType,
      fileName,
      fileSizeBytes,
    };
  }
}
