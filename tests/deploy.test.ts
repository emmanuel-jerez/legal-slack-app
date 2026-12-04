import { readFileSync } from "node:fs";
import { posix } from "node:path";

import { expect, it } from "vitest";
import { z } from "zod";

it("uses the TypeScript build entry path in systemd, start, and health-check", () => {
  const unit = readFileSync(
    new URL("../deploy/legal-slack-app.service", import.meta.url),
    "utf8",
  );
  const { scripts } = z
    .object({
      scripts: z.object({ start: z.string(), "health-check": z.string() }),
    })
    .parse(
      JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      ),
    );
  const { compilerOptions } = z
    .object({
      compilerOptions: z.object({ rootDir: z.string(), outDir: z.string() }),
    })
    .parse(
      JSON.parse(
        readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"),
      ),
    );
  const buildPath = posix
    .join(
      compilerOptions.outDir,
      posix.relative(compilerOptions.rootDir, "src/index.ts"),
    )
    .replace(/\.ts$/, ".js");

  expect({
    systemd: /^ExecStart=.*\bbws run\b.*"node\s+([^"\s]+)"/m.exec(unit)?.[1],
    start: /^node\s+(\S+)\s*$/.exec(scripts.start)?.[1],
    healthCheck: /^node\s+(\S+)\s+health-check\s*$/.exec(
      scripts["health-check"],
    )?.[1],
  }).toEqual({
    systemd: buildPath,
    start: buildPath,
    healthCheck: buildPath,
  });
});
