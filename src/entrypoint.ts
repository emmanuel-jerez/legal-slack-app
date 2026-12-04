import type { RuntimeConfig } from "./config.js";
import { formatUnknownError } from "./errors.js";
import type { HealthCheckReport } from "./health.js";
import type { LegalSlackAppRuntime } from "./slack.js";

type EntrypointRuntime = {
  app: {
    start(): Promise<unknown>;
    stop(): Promise<unknown>;
    logger: Pick<LegalSlackAppRuntime["app"]["logger"], "info" | "error">;
  };
  close(): void;
};

type EntrypointDependencies = {
  loadConfig: () => RuntimeConfig;
  runHealthCheck: (config: RuntimeConfig) => Promise<HealthCheckReport>;
  createRuntime: (config: RuntimeConfig) => EntrypointRuntime;
  process: Pick<NodeJS.Process, "argv" | "exitCode"> & {
    once(
      signal: NodeJS.Signals,
      listener: (signal: NodeJS.Signals) => void,
    ): unknown;
  };
};

export async function runEntrypoint({
  loadConfig,
  runHealthCheck,
  createRuntime,
  process,
}: EntrypointDependencies): Promise<void> {
  const config = loadConfig();
  const command = process.argv.at(2);

  if (command === "health-check") {
    const report = await runHealthCheck(config);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } else {
    const runtime = createRuntime(config);
    let shutdownStarted = false;

    async function shutdown(signal: NodeJS.Signals): Promise<void> {
      if (shutdownStarted) {
        return;
      }

      shutdownStarted = true;
      runtime.app.logger.info("Legal Slack intake app shutdown started", {
        signal,
      });

      try {
        await runtime.app.stop();
        runtime.close();
        runtime.app.logger.info("Legal Slack intake app shutdown finished", {
          signal,
        });
      } catch (error: unknown) {
        runtime.app.logger.error("Legal Slack intake app shutdown failed", {
          error: formatUnknownError(error),
          signal,
        });
        process.exitCode = 1;
      }
    }

    process.once("SIGINT", (signal) => {
      void shutdown(signal);
    });
    process.once("SIGTERM", (signal) => {
      void shutdown(signal);
    });

    runtime.app.logger.info("Legal Slack intake app startup started", {
      node_env: config.NODE_ENV,
      sqlite_db_path: config.SQLITE_DB_PATH,
    });
    await runtime.app.start();
    runtime.app.logger.info(
      "Legal Slack intake app is connected in Socket Mode",
      {
        sqlite_db_path: config.SQLITE_DB_PATH,
      },
    );
  }
}
