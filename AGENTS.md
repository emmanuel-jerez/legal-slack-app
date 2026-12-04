# Project Rules

- Use `pnpm` only for installs, scripts, lockfiles, dependency updates, and package execution.
- Keep direct dependencies and dev dependencies pinned to exact versions.
- Keep TypeScript strict, ESM-based, and compatible with Node.js 24.
- Store sensitive values in Bitwarden Secrets Manager, then inject them with `bws run` or `project-devctl`.
- Do not commit `.env`, `.env.local`, real Slack tokens, or other secrets.
- Use the `gitlab-mr` CLI, normally through `project-devctl gitlab-mr ...`, for GitLab merge requests.

## Type Safety

- Do not use `any`; use `unknown` with narrowing, Zod, imported library types, or explicit domain types.
- Do not use non-null assertions (`!`); use explicit null or undefined checks.
- Do not use casual type assertions in app-owned code. Prefer narrowing, Zod schemas, type guards, imported library types, or explicit domain types.
- Third-party tools and APIs are exempt from local type-guard wrapping when their types can be imported safely and efficiently.
- For untyped or unsafe external data, use runtime validation or type guards.
- All standalone functions require explicit return types. React components and React effect callbacks may rely on contextual typing.
- Use `catch (error: unknown)` and narrow before reading error properties.

## Function Style

- Prefer function declarations for standalone functions and custom hooks.
- Use arrow functions for callbacks and function values passed to other APIs.
- Arrow function assignments are acceptable when preventing hoisting is useful.

## Zod

- Zod schemas may use inferred variable types.
- Values returned by `schema.parse()` and `schema.safeParse()` may use Zod inference.
- `z.infer<typeof schema>` counts as explicit typing.

## FormData And Unknown Values

- Narrow `FormData` values with guards such as `typeof value === "string"` or `value instanceof File`.
- Do not assert `formData.get(...) as string` in app-owned code.

## Indexed Access

- With `noUncheckedIndexedAccess`, array and object access may return `undefined`.
- Check explicitly or provide a default before reading properties.
