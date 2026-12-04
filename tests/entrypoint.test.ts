import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadRuntimeConfig } from "../src/config.js";
import { runEntrypoint } from "../src/entrypoint.js";

class TestProcess extends EventEmitter {
  argv = ["node", "dist/src/index.js"];
  exitCode: NodeJS.Process["exitCode"] = undefined;
}

function createHarness(): {
  dependencies: Parameters<typeof runEntrypoint>[0];
  process: TestProcess;
  runtime: {
    app: {
      start: ReturnType<typeof vi.fn<() => Promise<void>>>;
      stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
      logger: {
        info: ReturnType<typeof vi.fn>;
        error: ReturnType<typeof vi.fn>;
      };
    };
    close: ReturnType<typeof vi.fn<() => void>>;
  };
} {
  const process = new TestProcess();
  const runtime = {
    app: {
      start: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      stop: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      logger: { info: vi.fn(), error: vi.fn() },
    },
    close: vi.fn<() => void>(),
  };

  return {
    dependencies: {
      loadConfig: () =>
        loadRuntimeConfig({
          OPENAI_API_KEY: "openai-api-key",
          ASANA_ACCESS_TOKEN: "asana-access-token",
          GOOGLE_CLIENT_ID: "google-client-id",
          GOOGLE_CLIENT_SECRET: "google-client-secret",
          GOOGLE_DRIVE_PARENT_FOLDER_ID: "legal-parent-folder-123",
          GOOGLE_REFRESH_TOKEN: "google-refresh-token",
          SLACK_APP_TOKEN: "xapp-example",
          SLACK_BOT_TOKEN: "xoxb-example",
          SLACK_SIGNING_SECRET: "signing-secret",
        }),
      runHealthCheck: () => Promise.resolve({ checks: [], ok: true }),
      createRuntime: () => runtime,
      process,
    },
    process,
    runtime,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runEntrypoint", () => {
  it("sets exit code 0 for a healthy report", async () => {
    const { dependencies, process } = createHarness();
    process.argv.push("health-check");
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runEntrypoint(dependencies);

    expect(process.exitCode).toBe(0);
  });

  it("prints the JSON report and sets exit code 1 when health checks fail", async () => {
    const { dependencies, process } = createHarness();
    process.argv.push("health-check");
    dependencies.runHealthCheck = () =>
      Promise.resolve({
        checks: [{ check: "slack_auth", detail: "unauthorized", ok: false }],
        ok: false,
      });
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runEntrypoint(dependencies);

    expect(process.exitCode).toBe(1);
    expect(output).toHaveBeenCalledExactlyOnceWith(
      '{\n  "checks": [\n    {\n      "check": "slack_auth",\n      "detail": "unauthorized",\n      "ok": false\n    }\n  ],\n  "ok": false\n}',
    );
  });

  it("stops and closes successfully on SIGTERM without setting a failure exit code", async () => {
    const { dependencies, process, runtime } = createHarness();
    await runEntrypoint(dependencies);

    process.emit("SIGTERM", "SIGTERM");

    await vi.waitFor(() => {
      expect(runtime.close).toHaveBeenCalledExactlyOnceWith();
    });
    expect(runtime.app.stop).toHaveBeenCalledExactlyOnceWith();
    expect(process.exitCode).toBeUndefined();
  });

  it("sets exit code 1 when stopping after SIGTERM fails", async () => {
    const { dependencies, process, runtime } = createHarness();
    runtime.app.stop.mockRejectedValue(new Error("stop failed"));
    await runEntrypoint(dependencies);

    process.emit("SIGTERM", "SIGTERM");

    await vi.waitFor(() => {
      expect(runtime.app.logger.error).toHaveBeenCalled();
    });
    expect(process.exitCode).toBe(1);
    expect(runtime.close).not.toHaveBeenCalled();
  });

  it("shuts down once when signals repeat while stopping is still pending", async () => {
    const { dependencies, process, runtime } = createHarness();
    const stopping = Promise.withResolvers<undefined>();
    runtime.app.stop.mockReturnValue(stopping.promise);
    await runEntrypoint(dependencies);

    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGINT", "SIGINT");
    stopping.resolve(undefined);

    await vi.waitFor(() => {
      expect(runtime.close).toHaveBeenCalledExactlyOnceWith();
    });
    expect(runtime.app.stop).toHaveBeenCalledExactlyOnceWith();
  });

  it("rejects a configuration failure without assigning an exit code", async () => {
    const { dependencies, process } = createHarness();
    const failure = new Error("invalid configuration");
    dependencies.loadConfig = () => {
      throw failure;
    };

    await expect(runEntrypoint(dependencies)).rejects.toBe(failure);
    expect(process.exitCode).toBeUndefined();
  });

  it("rejects a runtime creation failure without assigning an exit code", async () => {
    const { dependencies, process } = createHarness();
    const failure = new Error("runtime creation failed");
    dependencies.createRuntime = () => {
      throw failure;
    };

    await expect(runEntrypoint(dependencies)).rejects.toBe(failure);
    expect(process.exitCode).toBeUndefined();
  });

  it("rejects an app startup failure without assigning an exit code", async () => {
    const { dependencies, process, runtime } = createHarness();
    const failure = new Error("startup failed");
    runtime.app.start.mockRejectedValue(failure);

    await expect(runEntrypoint(dependencies)).rejects.toBe(failure);
    expect(process.exitCode).toBeUndefined();
  });
});
