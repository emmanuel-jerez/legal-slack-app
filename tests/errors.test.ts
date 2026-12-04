import { describe, expect, it } from "vitest";

import { formatUnknownError } from "../src/errors.js";

describe("formatUnknownError", () => {
  const cyclicLookupError = new Error("Outer lookup failed");
  cyclicLookupError.cause = new Error("Inner lookup failed", {
    cause: cyclicLookupError,
  });

  it.each([
    ...[undefined, 5, {}].flatMap((errors) => [
      {
        scenario: `preserves the code with ${typeof errors} aggregate errors`,
        error: Object.assign(new AggregateError([]), {
          errors,
          code: "ECONNREFUSED",
        }),
        expected: "ECONNREFUSED",
      },
      {
        scenario: `preserves the code with ${typeof errors} aggregate cause errors`,
        error: new Error("Lookup failed", {
          cause: Object.assign(new AggregateError([]), {
            errors,
            code: "ECONNREFUSED",
          }),
        }),
        expected: "Lookup failed (cause: ECONNREFUSED)",
      },
    ]),
    {
      scenario: "ignores undefined aggregate errors",
      error: Object.assign(new AggregateError([], "Aggregate lookup failed"), {
        errors: undefined,
      }),
      expected: "Aggregate lookup failed",
    },
    {
      scenario: "ignores numeric aggregate errors",
      error: Object.assign(new AggregateError([], "Aggregate lookup failed"), {
        errors: 5,
      }),
      expected: "Aggregate lookup failed",
    },
    {
      scenario: "ignores plain object aggregate errors",
      error: Object.assign(new AggregateError([], "Aggregate lookup failed"), {
        errors: {},
      }),
      expected: "Aggregate lookup failed",
    },
    {
      scenario: "ignores undefined aggregate cause errors",
      error: new Error("Lookup failed", {
        cause: Object.assign(
          new AggregateError([], "Aggregate lookup failed"),
          {
            errors: undefined,
          },
        ),
      }),
      expected: "Lookup failed (cause: Aggregate lookup failed)",
    },
    {
      scenario: "ignores numeric aggregate cause errors",
      error: new Error("Lookup failed", {
        cause: Object.assign(
          new AggregateError([], "Aggregate lookup failed"),
          {
            errors: 5,
          },
        ),
      }),
      expected: "Lookup failed (cause: Aggregate lookup failed)",
    },
    {
      scenario: "ignores plain object aggregate cause errors",
      error: new Error("Lookup failed", {
        cause: Object.assign(
          new AggregateError([], "Aggregate lookup failed"),
          {
            errors: {},
          },
        ),
      }),
      expected: "Lookup failed (cause: Aggregate lookup failed)",
    },
    {
      scenario: "handles an uninitialized aggregate error",
      error: Object.create(AggregateError.prototype),
      expected: "",
    },
    {
      scenario: "keeps a throwing top-level message getter unknown",
      error: Object.defineProperty(new Error("Lookup failed"), "message", {
        get(): string {
          throw new Error("Cannot read message");
        },
      }),
      expected: "Unknown error",
    },
    {
      scenario:
        "preserves the outer message when a cause message getter throws",
      error: new Error("Lookup failed", {
        cause: Object.defineProperty(
          new Error("Inner lookup failed"),
          "message",
          {
            get(): string {
              throw new Error("Cannot read message");
            },
          },
        ),
      }),
      expected: "Lookup failed",
    },
    {
      scenario: "preserves an empty plain error message",
      error: new Error(""),
      expected: "",
    },
    {
      scenario: "treats a non-string top-level message as empty",
      error: Object.defineProperty(new Error("x"), "message", { value: 42 }),
      expected: "",
    },
    {
      scenario: "returns only causes for a non-string top-level message",
      error: Object.defineProperty(
        new Error("x", { cause: new Error("boom") }),
        "message",
        { value: 42 },
      ),
      expected: "cause: boom",
    },
    {
      scenario: "falls back to a code for a non-string top-level message",
      error: Object.assign(
        Object.defineProperty(new Error("x"), "message", { value: 42 }),
        { code: "ECONNREFUSED" },
      ),
      expected: "ECONNREFUSED",
    },
    {
      scenario:
        "skips a non-string cause message while reaching the root cause",
      error: new Error("fetch failed", {
        cause: Object.defineProperty(
          new Error("x", { cause: new Error("boom") }),
          "message",
          { value: 42 },
        ),
      }),
      expected: "fetch failed (cause: boom)",
    },
    {
      scenario: "skips non-string aggregate child messages",
      error: new AggregateError(
        [
          Object.defineProperty(new Error("x"), "message", { value: 42 }),
          new Error("boom"),
        ],
        "",
      ),
      expected: "boom",
    },
    {
      scenario: "returns only causes for a whitespace-only top-level message",
      error: new Error("   ", { cause: new Error("boom") }),
      expected: "cause: boom",
    },
    {
      scenario: "preserves a whitespace-only plain error message",
      error: new Error("   "),
      expected: "   ",
    },
    {
      scenario: "returns only causes for an empty top-level message",
      error: new Error("", { cause: new Error("boom") }),
      expected: "cause: boom",
    },
    {
      scenario: "includes nested network causes",
      error: new Error("A request error occurred: fetch failed", {
        cause: new TypeError("fetch failed", {
          cause: new Error("connect ECONNREFUSED 127.0.0.1:47999"),
        }),
      }),
      expected:
        "A request error occurred: fetch failed (cause: fetch failed; cause: connect ECONNREFUSED 127.0.0.1:47999)",
    },
    {
      scenario: "includes per-address messages from an empty aggregate cause",
      error: new Error("A request error occurred: fetch failed", {
        cause: new TypeError("fetch failed", {
          cause: Object.assign(
            new AggregateError(
              [
                new Error("connect ECONNREFUSED ::1:47999"),
                new Error("connect ECONNREFUSED 127.0.0.1:47999"),
              ],
              "",
            ),
            { code: "ECONNREFUSED" },
          ),
        }),
      }),
      expected:
        "A request error occurred: fetch failed (cause: fetch failed; cause: connect ECONNREFUSED ::1:47999; cause: connect ECONNREFUSED 127.0.0.1:47999)",
    },
    {
      scenario: "falls back to a code for an empty cause message",
      error: new Error("fetch failed", {
        cause: Object.assign(new Error(""), { code: "ECONNREFUSED" }),
      }),
      expected: "fetch failed (cause: ECONNREFUSED)",
    },
    {
      scenario: "falls back to a code for a whitespace-only cause message",
      error: new Error("fetch failed", {
        cause: Object.assign(new Error(" \t "), { code: "ECONNREFUSED" }),
      }),
      expected: "fetch failed (cause: ECONNREFUSED)",
    },
    {
      scenario: "deduplicates and caps top-level aggregate messages",
      error: new AggregateError(
        [
          new Error("Cause 1"),
          new Error("Cause 1"),
          { message: "Unsafe request data" },
          "Primitive error",
          new Error(" \t "),
          new Error("Cause 2"),
          new Error("Cause 3"),
          new Error("Cause 4"),
          new Error("Cause 5"),
          new Error("Cause 6"),
        ],
        "",
      ),
      expected: "Cause 1; Cause 2; Cause 3; Cause 4; Cause 5",
    },
    {
      scenario: "skips empty causes while reaching a useful root cause",
      error: new Error("fetch failed", {
        cause: new Error("", {
          cause: Object.assign(
            new Error(" \t ", {
              cause: new Error("connect ECONNREFUSED 127.0.0.1:47999"),
            }),
            { code: 123 },
          ),
        }),
      }),
      expected: "fetch failed (cause: connect ECONNREFUSED 127.0.0.1:47999)",
    },
    {
      scenario: "skips messages repeated anywhere in the cause chain",
      error: new Error("fetch failed", {
        cause: new Error("Connection failed", {
          cause: new Error("fetch failed", {
            cause: new Error("Connection failed", {
              cause: new Error("ECONNREFUSED"),
            }),
          }),
        }),
      }),
      expected: "fetch failed (cause: Connection failed; cause: ECONNREFUSED)",
    },
    {
      scenario: "preserves a plain error message",
      error: new Error("Slack user lookup failed"),
      expected: "Slack user lookup failed",
    },
    {
      scenario: "skips repeated messages while reaching the root cause",
      error: new Error("fetch failed", {
        cause: new TypeError("fetch failed", {
          cause: new Error("connect ECONNREFUSED 127.0.0.1:47999"),
        }),
      }),
      expected: "fetch failed (cause: connect ECONNREFUSED 127.0.0.1:47999)",
    },
    {
      scenario: "stops at a cycle",
      error: cyclicLookupError,
      expected: "Outer lookup failed (cause: Inner lookup failed)",
    },
    {
      scenario: "limits traversal to five causes",
      error: new Error("Lookup failed", {
        cause: new Error("Cause 1", {
          cause: new Error("Cause 2", {
            cause: new Error("Cause 3", {
              cause: new Error("Cause 4", {
                cause: new Error("Cause 5", {
                  cause: new Error("Cause 6"),
                }),
              }),
            }),
          }),
        }),
      }),
      expected:
        "Lookup failed (cause: Cause 1; cause: Cause 2; cause: Cause 3; cause: Cause 4; cause: Cause 5)",
    },
    {
      scenario: "does not serialize or follow an object cause",
      error: new Error("Lookup failed", {
        cause: {
          token: "xoxb-test-secret",
          message: "Unsafe request data",
          cause: new Error("Hidden cause"),
          toString(): string {
            throw new Error("Must not stringify request data");
          },
          toJSON(): string {
            throw new Error("Must not serialize request data");
          },
        },
      }),
      expected: "Lookup failed",
    },
    {
      scenario: "ignores a primitive cause",
      error: new Error("Lookup failed", { cause: "Primitive cause" }),
      expected: "Lookup failed",
    },
    {
      scenario: "keeps non-Error strings unknown",
      error: "Slack lookup failed",
      expected: "Unknown error",
    },
    {
      scenario: "keeps non-Error objects unknown",
      error: { message: "Unsafe request data", token: "xoxb-test-secret" },
      expected: "Unknown error",
    },
    {
      scenario: "keeps null unknown",
      error: null,
      expected: "Unknown error",
    },
  ] satisfies { scenario: string; error: unknown; expected: string }[])(
    "$scenario",
    ({ error, expected }) => {
      expect(formatUnknownError(error)).toBe(expected);
    },
  );
});
