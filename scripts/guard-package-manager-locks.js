import { existsSync } from "node:fs";

const forbiddenLockfiles = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
];
const found = forbiddenLockfiles.filter((fileName) => existsSync(fileName));

if (found.length > 0) {
  console.error(
    `Remove unsupported package manager lockfile(s): ${found.join(", ")}`,
  );
  process.exit(1);
}
