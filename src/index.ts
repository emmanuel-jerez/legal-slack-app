import { loadRuntimeConfig } from "./config.js";
import { runEntrypoint } from "./entrypoint.js";
import { runHealthCheck } from "./health.js";
import { createLegalSlackAppRuntime } from "./slack.js";

await runEntrypoint({
  loadConfig: loadRuntimeConfig,
  runHealthCheck,
  createRuntime: createLegalSlackAppRuntime,
  process,
});
