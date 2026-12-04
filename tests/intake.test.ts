import { describe, expect, it } from "vitest";
import OpenAI from "openai";
import type {
  ParsedResponse,
  ResponseCreateParamsNonStreaming,
} from "openai/resources/responses/responses";

import {
  createIntakeAnalyzerFromClient,
  intakeCompletionText,
  intakeFallbackText,
  renderIntakeReply,
  type IntakeAnalysis,
  type IntakeResponseMetadata,
} from "../src/intake.js";

const completeAnalysis: IntakeAnalysis = {
  classification: "Contract Review",
  deadline: "Friday",
  department: "Marketing",
  driveAccessReminderRequired: false,
  followUpQuestions: [],
  hasDriveLink: false,
  hasSupportingMaterials: true,
  knownDetails: [],
  needsSupportingMaterials: true,
  requestingParty: "Jamie from Marketing",
  status: "complete",
  summary: "Review an influencer agreement.",
};

describe("renderIntakeReply", () => {
  it("returns completion text once required intake details are present", () => {
    expect(renderIntakeReply(completeAnalysis)).toBe(intakeCompletionText);
  });

  it("asks urgent requesters to contact Sasha immediately", () => {
    expect(
      renderIntakeReply({
        ...completeAnalysis,
        deadline: "Need this urgently",
      }),
    ).toBe(
      [
        intakeCompletionText,
        "Because this sounds urgent, please contact Sasha immediately.",
      ].join("\n"),
    );
  });

  it("adds required field and supporting material prompts", () => {
    expect(
      renderIntakeReply({
        ...completeAnalysis,
        deadline: null,
        department: null,
        followUpQuestions: ["Who is the counterparty?"],
        hasSupportingMaterials: false,
        status: "needs_more_info",
      }),
    ).toBe(
      [
        "Who is the counterparty?",
        "What is the Department?",
        "What is the Deadline?",
        "Please attach any supporting materials in Slack or share a Google Drive link.",
      ].join("\n"),
    );
  });

  it("reminds employees to share Drive links with Legal", () => {
    expect(
      renderIntakeReply({
        ...completeAnalysis,
        driveAccessReminderRequired: true,
        followUpQuestions: [],
        status: "needs_more_info",
      }),
    ).toContain(
      "Please make sure the Google Drive link is shared with Legal, including Sasha and Taylor.",
    );
  });

  it("does not duplicate intake analysis questions for missing required fields", () => {
    expect(
      renderIntakeReply({
        ...completeAnalysis,
        deadline: null,
        followUpQuestions: [
          "Please confirm the exact calendar date for 'next Friday'.",
        ],
        status: "needs_more_info",
      }),
    ).toBe("Please confirm the exact calendar date for 'next Friday'.");
  });

  it("uses a fallback when intake analysis asks no useful follow-up", () => {
    expect(
      renderIntakeReply({
        ...completeAnalysis,
        deadline: "Next week",
        followUpQuestions: [],
        status: "needs_more_info",
      }),
    ).toBe(intakeFallbackText);
  });
});

type TestResponse = Pick<
  ParsedResponse<unknown>,
  "id" | "status" | "incomplete_details" | "output" | "output_parsed" | "usage"
>;
function response(overrides: Partial<TestResponse> = {}): TestResponse {
  return {
    id: "resp_synthetic",
    status: "completed",
    incomplete_details: null,
    output: [],
    output_parsed: completeAnalysis,
    usage: {
      input_tokens: 120,
      input_tokens_details: { cache_write_tokens: 0, cached_tokens: 40 },
      output_tokens: 80,
      output_tokens_details: { reasoning_tokens: 50 },
      total_tokens: 200,
    },
    ...overrides,
  };
}

describe("createIntakeAnalyzerFromClient", () => {
  it("sends a non-stored Responses request with real effort and typed PDF, image and extracted text inputs", async () => {
    const calls: ResponseCreateParamsNonStreaming[] = [];
    const metadata: IntakeResponseMetadata[] = [];
    const requiredFields: unknown = expect.stringContaining("Requesting Party");
    const prompt: unknown = expect.stringContaining(
      "Please review this vendor contract.",
    );
    const analyzer = createIntakeAnalyzerFromClient({
      client: {
        parse(params) {
          calls.push(params);
          return Promise.resolve(response());
        },
      },
      effort: "xhigh",
      model: "gpt-6.1-sol",
    });
    await expect(
      analyzer.analyze({
        threadMessages: [
          {
            attachmentsCount: 0,
            filesCount: 3,
            sender: "employee",
            text: "Please review this vendor contract.",
            ts: "1710000000.000000",
          },
        ],
        attachments: [
          {
            kind: "document",
            mediaType: "application/pdf",
            dataBase64: "cGRm",
            title: "Vendor Contract.pdf",
          },
          {
            kind: "image",
            mediaType: "image/png",
            dataBase64: "cG5n",
            title: "screenshot.png",
          },
          {
            kind: "image",
            mediaType: "image/jpeg",
            dataBase64: "anBn",
            title: "photo.jpg",
          },
          {
            kind: "text",
            text: "Contract amount: 10 example credits",
            title: "pricing.csv",
          },
        ],
        onResponse(value) {
          metadata.push(value);
        },
      }),
    ).resolves.toEqual(completeAnalysis);
    expect(calls).toHaveLength(1);
    const call = calls.at(0);
    expect(call).toMatchObject({
      model: "gpt-6.1-sol",
      store: false,
      reasoning: { effort: "xhigh" },
      max_output_tokens: 16000,
      text: {
        format: { type: "json_schema", name: "intake_analysis", strict: true },
      },
      instructions: requiredFields,
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: prompt,
            },
            {
              type: "input_file",
              filename: "Vendor Contract.pdf",
              file_data: "data:application/pdf;base64,cGRm",
            },
            { type: "input_text", text: "Attached image: screenshot.png" },
            {
              type: "input_image",
              detail: "auto",
              image_url: "data:image/png;base64,cG5n",
            },
            { type: "input_text", text: "Attached image: photo.jpg" },
            {
              type: "input_image",
              detail: "auto",
              image_url: "data:image/jpeg;base64,anBn",
            },
            {
              type: "input_text",
              text: "--- BEGIN ATTACHMENT: pricing.csv ---\nContract amount: 10 example credits\n--- END ATTACHMENT ---",
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(call?.input)).toContain("3 Slack file(s) attached");
    expect(JSON.stringify(call?.input)).not.toContain("Reasoning effort:");
    expect(call).not.toHaveProperty("temperature");
    expect(call).not.toHaveProperty("top_p");
    expect(metadata).toHaveLength(1);
    expect(metadata.at(0)?.responseId).toBe("resp_synthetic");
    expect(metadata.at(0)?.usage).toEqual(response().usage);
    expect(metadata.at(0)?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it.each([
    {
      name: "incomplete",
      response: response({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
      error: /incomplete: max_output_tokens/,
    },
    {
      name: "failed",
      response: response({ status: "failed" }),
      error: /failed: unknown reason/,
    },
    {
      name: "refusal",
      response: response({
        output: [
          {
            type: "message",
            id: "msg_synthetic",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "Declined" }],
          },
        ],
      }),
      error: /refusal/,
    },
    {
      name: "null parse",
      response: response({ output_parsed: null }),
      error: /parsed intake analysis/,
    },
    {
      name: "invalid classification",
      response: response({
        output_parsed: { ...completeAnalysis, classification: "Finance" },
      }),
      error: /schema validation/,
    },
  ])("throws for $name so Slack can fall back", async (example) => {
    const analyzer = createIntakeAnalyzerFromClient({
      client: {
        parse() {
          return Promise.resolve(example.response);
        },
      },
      effort: "low",
      model: "gpt-6.1-sol",
    });
    await expect(analyzer.analyze({ threadMessages: [] })).rejects.toThrow(
      example.error,
    );
  });
});

describe("installed OpenAI SDK transport", () => {
  it("serializes the request and parses this Zod 4 schema without network access", async () => {
    let request: unknown;
    const client = new OpenAI({
      apiKey: "sk-synthetic",
      maxRetries: 0,
      fetch: (_url, init) => {
        if (typeof init?.body !== "string")
          throw new Error("Expected serialized SDK request body");
        request = JSON.parse(init.body);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              object: "response",
              ...response(),
              output: [
                {
                  id: "msg_synthetic",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    {
                      type: "output_text",
                      annotations: [],
                      text: JSON.stringify(completeAnalysis),
                    },
                  ],
                },
              ],
            }),
            { headers: { "Content-Type": "application/json" } },
          ),
        );
      },
    });
    const analyzer = createIntakeAnalyzerFromClient({
      client: client.responses,
      effort: "low",
      model: "gpt-6.1-sol",
    });
    await expect(analyzer.analyze({ threadMessages: [] })).resolves.toEqual(
      completeAnalysis,
    );
    expect(request).toMatchObject({
      store: false,
      text: {
        format: {
          name: "intake_analysis",
          strict: true,
          schema: { type: "object", additionalProperties: false },
        },
      },
    });
  });
  it("keeps API error response content and causes out of Slack-visible errors", async () => {
    const client = new OpenAI({
      apiKey: "sk-synthetic",
      maxRetries: 0,
      fetch: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                message: "SYNTHETIC private attachment content",
                type: "invalid_request_error",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          ),
        ),
    });
    const analyzer = createIntakeAnalyzerFromClient({
      client: client.responses,
      effort: "low",
      model: "gpt-6.1-sol",
    });
    await expect(analyzer.analyze({ threadMessages: [] })).rejects.toThrow(
      "Intake analysis API request failed with status 400",
    );
    await expect(
      analyzer.analyze({ threadMessages: [] }),
    ).rejects.not.toHaveProperty("cause");
  });
});
