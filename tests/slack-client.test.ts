import { expect, it } from "vitest";

import { createSlackClientOptions } from "../src/slack.js";

it("bounds Slack Web API requests and retries", () => {
  expect(createSlackClientOptions()).toEqual({
    timeout: 30_000,
    retryConfig: { retries: 5, factor: 3.86, maxRetryTime: 300_000 },
  });
});
