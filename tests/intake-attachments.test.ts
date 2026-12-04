import { afterEach, describe, expect, it } from "vitest";
import { loadSlackAttachmentsForAnalysis } from "../src/slack.js";
import type { SlackFileMetadata } from "../src/intake.js";

import {
  createSqliteSlackFileAnalysisCache,
  type SlackFileAnalysisCache,
} from "../src/storage.js";

const caches: SlackFileAnalysisCache[] = [];
afterEach((): void => {
  for (const cache of caches.splice(0)) cache.close();
});
function createAnalysisCache(): SlackFileAnalysisCache {
  const cache = createSqliteSlackFileAnalysisCache(":memory:");
  caches.push(cache);
  return cache;
}

function file(name: string, bytes: number): SlackFileMetadata {
  return {
    id: name,
    name,
    title: name,
    mimetype: "application/pdf",
    size: bytes,
    isExternal: false,
    urlPrivate: "https://synthetic.invalid/file",
    urlPrivateDownload: null,
  };
}

describe("intake binary attachment budgets", () => {
  it.each([
    { rawMiB: 16.875, loaded: 2 },
    { rawMiB: 18, loaded: 1 },
  ])(
    "counts actual base64 bytes and resets the request budget each turn ($rawMiB MiB files)",
    async ({ rawMiB, loaded }) => {
      const bytes = rawMiB * 1024 * 1024;
      const content = new Blob([new Uint8Array(bytes)], {
        type: "application/pdf",
      });
      const skips: Record<string, unknown>[] = [];
      const options = {
        analysisCache: createAnalysisCache(),
        logger: {
          info(message: string, metadata?: Record<string, unknown>): void {
            if (message.startsWith("Skipped") && metadata !== undefined)
              skips.push(metadata);
          },
          error(): void {
            throw new Error("Unexpected load failure");
          },
        },
        slackFiles: [file("one.pdf", bytes), file("two.pdf", bytes)],
        threadTs: "synthetic",
        slackFileDownloader: {
          downloadFile() {
            return Promise.resolve({
              content,
              contentType: "application/pdf",
              fileName: "test.pdf",
              fileSizeBytes: bytes,
            });
          },
        },
      };
      for (let turn = 0; turn < 2; turn++)
        expect(await loadSlackAttachmentsForAnalysis(options)).toHaveLength(
          loaded,
        );
      if (loaded === 1) {
        expect(skips).toHaveLength(2);
        for (const skip of skips) {
          expect(skip["slack_file_id"]).toBe("two.pdf");
          expect(skip["reason"]).toContain("45 MB total base64-encoded");
        }
      } else expect(skips).toEqual([]);
    },
  );

  it.each([
    { name: "large.pdf", mimetype: "application/pdf" },
    { name: "large.txt", mimetype: "text/plain" },
  ])(
    "keeps the raw cap for $name without caching a size-limit skip",
    async ({ name, mimetype }) => {
      const analysisCache = createAnalysisCache();
      const skipMessages: string[] = [];
      let downloads = 0;
      const options = {
        analysisCache,
        logger: {
          info(message: string): void {
            skipMessages.push(message);
          },
          error(): void {
            throw new Error("Unexpected load failure");
          },
        },
        threadTs: "synthetic",
        slackFiles: [{ ...file(name, 1), mimetype }],
        slackFileDownloader: {
          downloadFile() {
            downloads += 1;
            return Promise.resolve({
              content: new Blob([new Uint8Array(33 * 1024 * 1024)]),
              contentType: mimetype,
              fileName: name,
              fileSizeBytes: 1,
            });
          },
        },
      };
      expect(await loadSlackAttachmentsForAnalysis(options)).toEqual([]);
      expect(await analysisCache.get(name)).toBeNull();
      expect(await loadSlackAttachmentsForAnalysis(options)).toEqual([]);
      expect(downloads).toBe(2);
      expect(skipMessages).toEqual([
        "Skipped Slack file for intake analysis",
        "Skipped Slack file for intake analysis",
      ]);
    },
  );
});
