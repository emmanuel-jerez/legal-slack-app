const maxErrorCauseDepth = 5;
const maxAggregateErrorMessages = 5;

function getErrorMessages(error: Error): string[] {
  if (typeof error.message === "string" && error.message.trim() !== "") {
    return [error.message];
  }

  const errors: unknown =
    error instanceof AggregateError ? error.errors : undefined;

  if (Array.isArray(errors)) {
    const messages = new Set<string>();

    for (const entry of errors) {
      if (
        entry instanceof Error &&
        typeof entry.message === "string" &&
        entry.message.trim() !== ""
      ) {
        messages.add(entry.message);

        if (messages.size === maxAggregateErrorMessages) {
          break;
        }
      }
    }

    if (messages.size > 0) {
      return [...messages];
    }
  }

  if ("code" in error && typeof error.code === "string") {
    return error.code.trim() === "" ? [] : [error.code];
  }

  return [];
}

function formatUnknownErrorInternal(error: unknown): string {
  if (!(error instanceof Error)) {
    return "Unknown error";
  }

  const messages = getErrorMessages(error);
  const message =
    messages.join("; ") ||
    (typeof error.message === "string" ? error.message : "");
  const seenMessages = new Set(messages);
  const seen = new Set<Error>([error]);
  const causeMessages: string[] = [];
  let current = error;

  for (let depth = 0; depth < maxErrorCauseDepth; depth += 1) {
    const cause = current.cause;

    if (!(cause instanceof Error) || seen.has(cause)) {
      break;
    }

    seen.add(cause);

    for (const causeMessage of getErrorMessages(cause)) {
      if (!seenMessages.has(causeMessage)) {
        seenMessages.add(causeMessage);
        causeMessages.push(`cause: ${causeMessage}`);
      }
    }

    current = cause;
  }

  if (message.trim() === "" && causeMessages.length > 0) {
    return causeMessages.join("; ");
  }

  return causeMessages.length === 0
    ? message
    : `${message} (${causeMessages.join("; ")})`;
}

export function formatUnknownError(error: unknown): string {
  try {
    return formatUnknownErrorInternal(error);
  } catch {
    try {
      if (error instanceof Error) {
        const message: unknown = error.message;

        if (typeof message === "string") {
          return message;
        }
      }
    } catch {
      return "Unknown error";
    }

    return "Unknown error";
  }
}

export async function withServiceTimeout<T>(
  service: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError")
    ) {
      // eslint-disable-next-line preserve-caught-error -- Abort causes may contain tokens or response bodies; do not retain them.
      throw new Error(`${service} request timed out`);
    }
    throw error;
  }
}
