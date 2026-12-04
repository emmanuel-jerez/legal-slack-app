import { expect, it, vi } from "vitest";
import OpenAI from "openai";
import { createOpenAIIntakeAnalyzer } from "../src/intake.js";

vi.mock("openai", { spy: true });

it("bounds OpenAI requests and retries with SDK logging off even when OPENAI_LOG requests debug", () => {
  vi.stubEnv("OPENAI_LOG", "debug");
  const constructor = vi.mocked(OpenAI);
  constructor.mockClear();
  try {
    createOpenAIIntakeAnalyzer({
      OPENAI_API_KEY: "sk-synthetic",
      OPENAI_MODEL: "gpt-6.1-sol",
      OPENAI_REASONING_EFFORT: "low",
    });
    expect(constructor).toHaveBeenCalledExactlyOnceWith({
      apiKey: "sk-synthetic",
      timeout: 30_000,
      maxRetries: 1,
      logLevel: "off",
    });
  } finally {
    constructor.mockClear();
    vi.unstubAllEnvs();
  }
});
