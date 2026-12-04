import { describe, expect, it } from "vitest";

import { loadRuntimeConfig } from "../src/config.js";

const validEnv = {
  OPENAI_API_KEY: "openai-api-key",
  ASANA_ACCESS_TOKEN: "asana-access-token",
  GOOGLE_CLIENT_ID: "google-client-id",
  GOOGLE_CLIENT_SECRET: "google-client-secret",
  GOOGLE_DRIVE_PARENT_FOLDER_ID: "legal-parent-folder-123",
  GOOGLE_REFRESH_TOKEN: "google-refresh-token",
  SLACK_APP_TOKEN: "xapp-example",
  SLACK_BOT_TOKEN: "xoxb-example",
  SLACK_SIGNING_SECRET: "signing-secret",
};

describe("loadRuntimeConfig", () => {
  it("loads required Slack secrets and defaults non-sensitive runtime settings", () => {
    expect(loadRuntimeConfig(validEnv)).toEqual({
      LOG_LEVEL: "info",
      NODE_ENV: "development",
      OPENAI_REASONING_EFFORT: "low",
      OPENAI_MODEL: "gpt-6.1-sol",
      ASANA_ASSIGNEE_GID: "1200000000000008",
      ASANA_COLLABORATOR_GID: "1200000000000009",
      ASANA_PROJECT_GID: "1200000000000007",
      GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: [
        "sasha.reed@beautyco.example",
        "taylor.brooks@beautyco.example",
      ],
      SQLITE_DB_PATH: "./data/legal-slack-app.sqlite",
      ...validEnv,
    });
  });

  it("rejects tokens with the wrong Slack token families", () => {
    expect(() =>
      loadRuntimeConfig({
        ...validEnv,
        SLACK_APP_TOKEN: "xoxb-wrong",
      }),
    ).toThrow(/SLACK_APP_TOKEN/);

    expect(() =>
      loadRuntimeConfig({
        ...validEnv,
        SLACK_BOT_TOKEN: "xapp-wrong",
      }),
    ).toThrow(/SLACK_BOT_TOKEN/);
  });

  it("rejects non-numeric Asana gids", () => {
    expect(() =>
      loadRuntimeConfig({
        ...validEnv,
        ASANA_PROJECT_GID: "not-a-gid",
      }),
    ).toThrow(/ASANA_PROJECT_GID/);
  });

  it("parses and validates configured Drive recipient emails", () => {
    expect(
      loadRuntimeConfig({
        ...validEnv,
        GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS:
          "sasha.reed@beautyco.example, taylor.brooks@beautyco.example",
      }).GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS,
    ).toEqual([
      "sasha.reed@beautyco.example",
      "taylor.brooks@beautyco.example",
    ]);

    expect(() =>
      loadRuntimeConfig({
        ...validEnv,
        GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: "not-an-email",
      }),
    ).toThrow(/GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS/);
  });
});

it.each(["low", "medium", "high", "xhigh", "max"])(
  "accepts supported OpenAI effort %s",
  (effort) => {
    expect(
      loadRuntimeConfig({ ...validEnv, OPENAI_REASONING_EFFORT: effort })
        .OPENAI_REASONING_EFFORT,
    ).toBe(effort);
  },
);
it.each(["none", "minimal", "unsupported"])(
  "rejects unsupported OpenAI effort %s",
  (effort) => {
    expect(() =>
      loadRuntimeConfig({ ...validEnv, OPENAI_REASONING_EFFORT: effort }),
    ).toThrow(/OPENAI_REASONING_EFFORT/);
  },
);
it("requires a nonempty OpenAI key", () => {
  expect(() => loadRuntimeConfig({ ...validEnv, OPENAI_API_KEY: "" })).toThrow(
    /OPENAI_API_KEY/,
  );
  const { OPENAI_API_KEY, ...withoutKey } = validEnv;
  expect(OPENAI_API_KEY).toBeTruthy();
  expect(() => loadRuntimeConfig(withoutKey)).toThrow(/OPENAI_API_KEY/);
});
