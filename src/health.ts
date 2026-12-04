import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import type { RuntimeConfig } from "./config.js";
import { formatUnknownError } from "./errors.js";

const slackAuthResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});

export type HealthCheckName =
  | "config"
  | "sqlite"
  | "slack_auth"
  | "asana_auth"
  | "google_oauth"
  | "openai_auth";

export type HealthCheckResult = {
  check: HealthCheckName;
  detail: string;
  ok: boolean;
};

export type HealthCheckReport = {
  checks: HealthCheckResult[];
  ok: boolean;
};

type HealthCheckFetch = (
  input: string,
  init: {
    body?: string;
    headers: Record<string, string>;
    method: "GET" | "POST";
  },
) => Promise<Pick<Response, "ok" | "status" | "text">>;

export async function runHealthCheck(
  config: RuntimeConfig,
  fetchImplementation: HealthCheckFetch = fetch,
): Promise<HealthCheckReport> {
  const checks: HealthCheckResult[] = [
    {
      check: "config",
      detail: "Runtime configuration is valid",
      ok: true,
    },
    checkSqlite(config),
    await checkSlackAuth(config, fetchImplementation),
    await checkAsanaAuth(config, fetchImplementation),
    await checkGoogleOauth(config, fetchImplementation),
    await checkOpenAIAuth(config, fetchImplementation),
  ];

  return {
    checks,
    ok: checks.every((check) => check.ok),
  };
}

function checkSqlite(config: RuntimeConfig): HealthCheckResult {
  let database: DatabaseSync | null = null;

  try {
    database = new DatabaseSync(config.SQLITE_DB_PATH);
    database.prepare("SELECT 1 AS ok;").get();

    return {
      check: "sqlite",
      detail: "SQLite database is readable",
      ok: true,
    };
  } catch (error: unknown) {
    return failedCheck("sqlite", error);
  } finally {
    database?.close();
  }
}

async function checkSlackAuth(
  config: RuntimeConfig,
  fetchImplementation: HealthCheckFetch,
): Promise<HealthCheckResult> {
  return checkHttpAuth("slack_auth", async () => {
    const response = await fetchImplementation(
      "https://slack.com/api/auth.test",
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.SLACK_BOT_TOKEN}`,
        },
        method: "GET",
      },
    );

    await expectOk(response, "Slack auth.test");

    const text = await response.text();
    let body: unknown;

    try {
      body = JSON.parse(text);
    } catch (error: unknown) {
      throw new Error("Slack auth.test returned an invalid response body", {
        cause: error,
      });
    }

    const parsedBody = slackAuthResponseSchema.safeParse(body);

    if (!parsedBody.success) {
      throw new Error("Slack auth.test returned an invalid response body");
    }

    if (!parsedBody.data.ok) {
      throw new Error(
        `Slack auth.test failed: ${parsedBody.data.error ?? "unknown_error"}`,
      );
    }
  });
}

async function checkAsanaAuth(
  config: RuntimeConfig,
  fetchImplementation: HealthCheckFetch,
): Promise<HealthCheckResult> {
  return checkHttpAuth("asana_auth", async () => {
    await expectOk(
      await fetchImplementation("https://app.asana.com/api/1.0/users/me", {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.ASANA_ACCESS_TOKEN}`,
        },
        method: "GET",
      }),
      "Asana users/me",
    );
  });
}

async function checkGoogleOauth(
  config: RuntimeConfig,
  fetchImplementation: HealthCheckFetch,
): Promise<HealthCheckResult> {
  return checkHttpAuth("google_oauth", async () => {
    const body = new URLSearchParams({
      client_id: config.GOOGLE_CLIENT_ID,
      client_secret: config.GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: config.GOOGLE_REFRESH_TOKEN,
    });

    await expectOk(
      await fetchImplementation("https://oauth2.googleapis.com/token", {
        body: body.toString(),
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        method: "POST",
      }),
      "Google OAuth token refresh",
    );
  });
}

async function checkOpenAIAuth(
  config: RuntimeConfig,
  fetchImplementation: HealthCheckFetch,
): Promise<HealthCheckResult> {
  return checkHttpAuth("openai_auth", async () => {
    await expectOpenAIOk(
      await fetchImplementation("https://api.openai.com/v1/models", {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.OPENAI_API_KEY}`,
        },
        method: "GET",
      }),
    );
  });
}

const openAIErrorSchema = z.object({
  error: z.object({
    type: z.unknown().optional(),
    code: z.unknown().optional(),
  }),
});

async function expectOpenAIOk(
  response: Pick<Response, "ok" | "status" | "text">,
): Promise<void> {
  if (!response.ok) throw new Error(await describeOpenAIHttpFailure(response));
}

async function describeOpenAIHttpFailure(
  response: Pick<Response, "status" | "text">,
): Promise<string> {
  const detail = `OpenAI models failed with status ${response.status.toString()}`;
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Never inspect parser errors that may contain raw response excerpts.
  } catch (error: unknown) {
    // Parsing errors may contain raw response excerpts. Keep only the status.
    return detail;
  }
  const parsed = openAIErrorSchema.safeParse(body);
  if (!parsed.success) return detail;
  const fields: string[] = [];
  for (const field of ["type", "code"] as const) {
    const value = parsed.data.error[field];
    if (typeof value === "string" && value.length > 0)
      fields.push(`${field}=${value}`);
  }
  return fields.length === 0 ? detail : `${detail}: ${fields.join(", ")}`;
}

async function checkHttpAuth(
  check: HealthCheckName,
  probe: () => Promise<void>,
): Promise<HealthCheckResult> {
  try {
    await probe();

    return {
      check,
      detail: "Outbound auth probe succeeded",
      ok: true,
    };
  } catch (error: unknown) {
    return failedCheck(check, error);
  }
}

async function expectOk(
  response: Pick<Response, "ok" | "status" | "text">,
  label: string,
): Promise<void> {
  if (!response.ok) {
    throw new Error(
      `${label} failed with status ${response.status.toString()}: ${await response.text()}`,
    );
  }
}

function failedCheck(
  check: HealthCheckName,
  error: unknown,
): HealthCheckResult {
  return {
    check,
    detail: formatUnknownError(error).replace(
      /sk-[A-Za-z0-9_*.-]+/g,
      "[REDACTED]",
    ),
    ok: false,
  };
}
