const userAgent = process.env.npm_config_user_agent ?? "";

if (!userAgent.startsWith("pnpm/")) {
  console.error(
    "Use pnpm for this project. npm and yarn installs are not supported.",
  );
  process.exit(1);
}
