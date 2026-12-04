import { z } from "zod";

const runtimeConfigSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  OPENAI_API_KEY: z.string().min(1),
  OPENAI_REASONING_EFFORT: z
    .enum(["low", "medium", "high", "xhigh", "max"])
    .default("low"),
  OPENAI_MODEL: z.string().min(1).default("gpt-6.1-sol"),
  ASANA_ACCESS_TOKEN: z.string().min(1),
  ASANA_ASSIGNEE_GID: z.string().regex(/^\d+$/).default("1200000000000008"),
  ASANA_COLLABORATOR_GID: z.string().regex(/^\d+$/).default("1200000000000009"),
  ASANA_PROJECT_GID: z.string().regex(/^\d+$/).default("1200000000000007"),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_DRIVE_APPROVED_RECIPIENT_EMAILS: z
    .string()
    .min(1)
    .default("sasha.reed@beautyco.example,taylor.brooks@beautyco.example")
    .transform((value) =>
      value
        .split(",")
        .map((email) => email.trim())
        .filter((email) => email.length > 0),
    )
    .pipe(z.array(z.email()).min(1)),
  GOOGLE_DRIVE_PARENT_FOLDER_ID: z.string().min(1),
  GOOGLE_REFRESH_TOKEN: z.string().min(1),
  SQLITE_DB_PATH: z.string().min(1).default("./data/legal-slack-app.sqlite"),
  SLACK_APP_TOKEN: z
    .string()
    .min(1)
    .startsWith("xapp-", "SLACK_APP_TOKEN must be a Slack app-level token"),
  SLACK_BOT_TOKEN: z
    .string()
    .min(1)
    .startsWith("xoxb-", "SLACK_BOT_TOKEN must be a Slack bot token"),
  SLACK_SIGNING_SECRET: z.string().min(1),
});

export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

export function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  return runtimeConfigSchema.parse(env);
}
