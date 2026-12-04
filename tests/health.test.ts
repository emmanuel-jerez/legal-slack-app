import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import { runHealthCheck } from "../src/health.js";
import type { RuntimeConfig } from "../src/config.js";

const validConfig: RuntimeConfig = {
  OPENAI_API_KEY: "openai-api-key",
  OPENAI_REASONING_EFFORT: "low",
  OPENAI_MODEL: "gpt-6.1-sol",
  ASANA_ACCESS_TOKEN: "asana-access-token",
  ASANA_ASSIGNEE_GID: "1200000000000008",
  ASANA_COLLABORATOR_GID: "1200000000000009",
  ASANA_PROJECT_GID: "1200000000000007",
  GOOGLE_CLIENT_ID: "google-client-id",
  GOOGLE_CLIENT_SECRET: "google-client-secret",
  GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: [
    "sasha.reed@beautyco.example",
    "taylor.brooks@beautyco.example",
  ],
  GOOGLE_DRIVE_PARENT_FOLDER_ID: "legal-parent-folder-123",
  GOOGLE_REFRESH_TOKEN: "google-refresh-token",
  LOG_LEVEL: "info",
  NODE_ENV: "test",
  SQLITE_DB_PATH: ":memory:",
  SLACK_APP_TOKEN: "xapp-example",
  SLACK_BOT_TOKEN: "xoxb-example",
  SLACK_SIGNING_SECRET: "signing-secret",
};

type CapturedRequest = {
  body: string | undefined;
  headers: Record<string, string>;
  input: string;
  method: "GET" | "POST";
};

describe("runHealthCheck", () => {
  it("checks config, SQLite, and outbound auth without creating resources", async () => {
    const requests: CapturedRequest[] = [];

    const report = await runHealthCheck(validConfig, (input, init) => {
      requests.push({
        body: init.body,
        headers: init.headers,
        input,
        method: init.method,
      });

      return Promise.resolve({
        ok: true,
        status: 200,
        text() {
          return Promise.resolve(
            input === "https://slack.com/api/auth.test" ? '{"ok":true}' : "",
          );
        },
      });
    });

    expect(report).toEqual({
      checks: [
        {
          check: "config",
          detail: "Runtime configuration is valid",
          ok: true,
        },
        {
          check: "sqlite",
          detail: "SQLite database is readable",
          ok: true,
        },
        {
          check: "slack_auth",
          detail: "Outbound auth probe succeeded",
          ok: true,
        },
        {
          check: "asana_auth",
          detail: "Outbound auth probe succeeded",
          ok: true,
        },
        {
          check: "google_oauth",
          detail: "Outbound auth probe succeeded",
          ok: true,
        },
        {
          check: "openai_auth",
          detail: "Outbound auth probe succeeded",
          ok: true,
        },
      ],
      ok: true,
    });
    expect(requests).toMatchObject([
      {
        headers: { Authorization: "Bearer xoxb-example" },
        input: "https://slack.com/api/auth.test",
        method: "GET",
      },
      {
        headers: { Authorization: "Bearer asana-access-token" },
        input: "https://app.asana.com/api/1.0/users/me",
        method: "GET",
      },
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        input: "https://oauth2.googleapis.com/token",
        method: "POST",
      },
      {
        headers: {
          Authorization: "Bearer openai-api-key",
        },
        input: "https://api.openai.com/v1/models",
        method: "GET",
      },
    ]);

    const googleRequest = requests.find(
      (request) => request.input === "https://oauth2.googleapis.com/token",
    );

    if (googleRequest?.body === undefined) {
      throw new Error("Expected a Google OAuth token refresh request body");
    }

    expect(Object.fromEntries(new URLSearchParams(googleRequest.body))).toEqual(
      {
        client_id: "google-client-id",
        client_secret: "google-client-secret",
        grant_type: "refresh_token",
        refresh_token: "google-refresh-token",
      },
    );
  });

  it("reports failed auth probes", async () => {
    const report = await runHealthCheck(validConfig, (input, init) => {
      return Promise.resolve({
        ok: input !== "https://app.asana.com/api/1.0/users/me",
        status: input === "https://app.asana.com/api/1.0/users/me" ? 401 : 200,
        text() {
          return Promise.resolve(
            input === "https://slack.com/api/auth.test"
              ? '{"ok":true}'
              : init.method === "GET"
                ? "unauthorized"
                : "",
          );
        },
      });
    });

    expect(report.ok).toBe(false);
    expect(report.checks).toContainEqual({
      check: "asana_auth",
      detail: "Asana users/me failed with status 401: unauthorized",
      ok: false,
    });
  });

  it("reports SQLite readiness failures", async () => {
    const tempDirectory = mkdtempSync(join(tmpdir(), "legal-slack-health-"));
    const config = {
      ...validConfig,
      SQLITE_DB_PATH: tempDirectory,
    };

    const report = await runHealthCheck(config, (input) => {
      return Promise.resolve({
        ok: true,
        status: 200,
        text() {
          return Promise.resolve(
            input === "https://slack.com/api/auth.test" ? '{"ok":true}' : "",
          );
        },
      });
    });

    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.check === "sqlite")?.ok).toBe(
      false,
    );
  });

  it("reports Slack auth errors returned with HTTP 200", async () => {
    const report = await runHealthCheck(validConfig, (input) => {
      return Promise.resolve({
        ok: true,
        status: 200,
        text() {
          return Promise.resolve(
            input === "https://slack.com/api/auth.test"
              ? '{"ok":false,"error":"invalid_auth"}'
              : "",
          );
        },
      });
    });

    expect(report.ok).toBe(false);
    expect(report.checks).toContainEqual({
      check: "slack_auth",
      detail: "Slack auth.test failed: invalid_auth",
      ok: false,
    });
  });

  it("reports non-JSON Slack responses returned with HTTP 200", async () => {
    const report = await runHealthCheck(validConfig, (input) => {
      return Promise.resolve({
        ok: true,
        status: 200,
        text() {
          return Promise.resolve(
            input === "https://slack.com/api/auth.test"
              ? "<html>error</html>"
              : "",
          );
        },
      });
    });

    expect(report.ok).toBe(false);
    const slackCheck = report.checks.find(
      (check) => check.check === "slack_auth",
    );

    expect(slackCheck?.ok).toBe(false);
    expect(slackCheck?.detail).toBe(
      `Slack auth.test returned an invalid response body (cause: Unexpected token '<', "<html>error</html>" is not valid JSON)`,
    );
  });

  it("reports Slack JSON responses without a boolean ok as invalid", async () => {
    const report = await runHealthCheck(validConfig, (input) => {
      return Promise.resolve({
        ok: true,
        status: 200,
        text() {
          return Promise.resolve(
            input === "https://slack.com/api/auth.test" ? "{}" : "",
          );
        },
      });
    });

    expect(report.checks).toContainEqual({
      check: "slack_auth",
      detail: "Slack auth.test returned an invalid response body",
      ok: false,
    });
  });
});

describe("OpenAI health failure privacy", () => {
  it.each([
    {
      body: JSON.stringify({
        error: {
          message: "Incorrect API key: sk-test_***.suffix-key",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      }),
      detail:
        "OpenAI models failed with status 401: type=invalid_request_error, code=invalid_api_key",
    },
    {
      body: "not JSON: sk-test_***.suffix-key",
      detail: "OpenAI models failed with status 401",
    },
    {
      body: JSON.stringify({
        error: { message: "sk-test_***.suffix-key", type: 42, code: null },
      }),
      detail: "OpenAI models failed with status 401",
    },
    {
      body: JSON.stringify({
        error: { type: "sk-test_***.suffix-key", code: "invalid_api_key" },
      }),
      detail:
        "OpenAI models failed with status 401: type=[REDACTED], code=invalid_api_key",
    },
  ])("reports only status/type/code for $detail", async ({ body, detail }) => {
    const report = await runHealthCheck(validConfig, (input) =>
      Promise.resolve({
        ok: !input.includes("api.openai.com"),
        status: input.includes("api.openai.com") ? 401 : 200,
        text: () =>
          Promise.resolve(
            input.includes("api.openai.com") ? body : '{"ok":true}',
          ),
      }),
    );
    expect(
      report.checks.find((check) => check.check === "openai_auth"),
    ).toEqual({ check: "openai_auth", ok: false, detail });
    expect(report.ok).toBe(false);
  });
  it("redacts key-like values in transport errors and other providers' shared failure formatting", async () => {
    const report = await runHealthCheck(validConfig, (input) => {
      if (input.includes("api.openai.com") || input.includes("asana.com"))
        throw new Error("Connection failed for sk-example_***.suffix-key", {
          cause: new Error("sk-second-key"),
        });
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve('{"ok":true}'),
      });
    });
    for (const provider of ["openai_auth", "asana_auth"])
      expect(
        report.checks.find((check) => check.check === provider)?.detail,
      ).toBe("Connection failed for [REDACTED] (cause: [REDACTED])");
  });
});
