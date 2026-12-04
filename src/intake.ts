import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type {
  ParsedResponse,
  ResponseInputContent,
  ResponseCreateParamsNonStreaming,
  ResponseUsage,
} from "openai/resources/responses/responses";
import { z } from "zod";

import type { RuntimeConfig } from "./config.js";
import { intakeAnalysisMentionsUrgency } from "./urgency.js";

export const legalRequestTypeSchema = z.enum([
  "Privacy & Data",
  "Compliance",
  "Marketing & Ad Review",
  "Contract Review",
  "Litigation & Pre-Litigation",
  "Intellectual Property",
  "Product Reviews",
  "HR",
  "Catch All - General Legal",
]);

const intakeAnalysisSchema = z.object({
  classification: legalRequestTypeSchema.nullable(),
  status: z.enum(["needs_more_info", "complete"]),
  summary: z.string().nullable(),
  requestingParty: z.string().nullable(),
  department: z.string().nullable(),
  deadline: z.string().nullable(),
  knownDetails: z.array(
    z.object({
      label: z.string(),
      value: z.string(),
    }),
  ),
  needsSupportingMaterials: z.boolean(),
  hasSupportingMaterials: z.boolean(),
  hasDriveLink: z.boolean(),
  driveAccessReminderRequired: z.boolean(),
  followUpQuestions: z.array(z.string()).max(4),
});

export type IntakeAnalysis = z.infer<typeof intakeAnalysisSchema>;

export type LegalRequestType = z.infer<typeof legalRequestTypeSchema>;

export type SlackFileMetadata = {
  id: string;
  isExternal: boolean;
  mimetype: string | null;
  name: string;
  size: number | null;
  title: string | null;
  urlPrivate: string | null;
  urlPrivateDownload: string | null;
};

export type SlackThreadMessage = {
  attachmentsCount: number;
  filesCount: number;
  sender: "employee" | "bot" | "unknown";
  text: string;
  ts: string;
};

export type IntakeAnalysisAttachment =
  | {
      dataBase64: string;
      kind: "document";
      mediaType: "application/pdf";
      title: string;
    }
  | {
      dataBase64: string;
      kind: "image";
      mediaType: "image/jpeg" | "image/png";
      title: string;
    }
  | {
      kind: "text";
      text: string;
      title: string;
    };

export type AnalyzeIntakeOptions = {
  attachments?: IntakeAnalysisAttachment[];
  threadMessages: SlackThreadMessage[];
  onResponse?: (metadata: IntakeResponseMetadata) => void;
};

export type IntakeAnalyzer = {
  analyze(options: AnalyzeIntakeOptions): Promise<IntakeAnalysis>;
};

export type IntakeResponseMetadata = {
  responseId: string;
  latencyMs: number;
  usage: ResponseUsage | null;
};

type IntakeResponsesClient = {
  parse(
    params: ReturnType<typeof buildIntakeRequest>,
  ): Promise<
    Pick<
      ParsedResponse<unknown>,
      | "id"
      | "status"
      | "incomplete_details"
      | "output"
      | "output_parsed"
      | "usage"
    >
  >;
};

const requiredFieldLabels = [
  "Requesting Party",
  "Department",
  "Deadline",
] as const;

const systemPrompt = `You are the intake assistant for an internal Legal Slack app.

Classify employee legal requests into exactly one known Legal request type when possible.
Known request types are: Privacy & Data, Compliance, Marketing & Ad Review, Contract Review, Litigation & Pre-Litigation, Intellectual Property, Product Reviews, HR, Catch All - General Legal.

Before marking intake complete, require Requesting Party, Department, and Deadline.
Ask concise follow-up questions for missing required information or unclear material facts.
If supporting materials are needed, ask the employee to attach the file in Slack or provide a Google Drive link.
If the employee has provided a Google Drive link, remind them to share it with Legal, including Sasha and Taylor.
If the employee says they need something urgently, immediately, right now, or ASAP, treat the deadline as same-day and tell them to contact Sasha immediately.
Do not say Legal has been assigned, and do not mention Asana or Google Drive folder creation yet.
Return only the requested structured output.`;

export const intakeHoldingText = "Thanks, I'm reviewing this now.";

export const intakeCompletionText =
  "Thanks, I have the details Legal needs for intake. I'll move this to Legal assignment next.";

export const intakeFallbackText =
  "Thanks for the update. Please keep any Legal request details in this thread, and I'll continue the intake from here.";

const OPENAI_REQUEST_TIMEOUT_MS = 30_000;
const OPENAI_MAX_RETRIES = 1;

export function createOpenAIIntakeAnalyzer(
  config: Pick<
    RuntimeConfig,
    "OPENAI_API_KEY" | "OPENAI_REASONING_EFFORT" | "OPENAI_MODEL"
  >,
): IntakeAnalyzer {
  const client = new OpenAI({
    apiKey: config.OPENAI_API_KEY,
    timeout: OPENAI_REQUEST_TIMEOUT_MS,
    maxRetries: OPENAI_MAX_RETRIES,
    logLevel: "off",
  });
  return createIntakeAnalyzerFromClient({
    client: client.responses,
    effort: config.OPENAI_REASONING_EFFORT,
    model: config.OPENAI_MODEL,
  });
}

export function buildIntakeRequest({
  attachments,
  threadMessages,
  effort,
  model,
}: AnalyzeIntakeOptions & {
  effort: RuntimeConfig["OPENAI_REASONING_EFFORT"];
  model: string;
}): ResponseCreateParamsNonStreaming {
  return {
    model,
    instructions: systemPrompt,
    reasoning: { effort },
    store: false,
    max_output_tokens: 16_000,
    text: { format: zodTextFormat(intakeAnalysisSchema, "intake_analysis") },
    input: [
      {
        role: "user",
        content: buildIntakeMessageContent({ attachments, threadMessages }),
      },
    ],
  };
}

export function createIntakeAnalyzerFromClient({
  client,
  effort,
  model,
}: {
  client: IntakeResponsesClient;
  effort: RuntimeConfig["OPENAI_REASONING_EFFORT"];
  model: string;
}): IntakeAnalyzer {
  return {
    async analyze(options: AnalyzeIntakeOptions): Promise<IntakeAnalysis> {
      const started = performance.now();
      let response: Awaited<ReturnType<IntakeResponsesClient["parse"]>>;
      try {
        response = await client.parse(
          buildIntakeRequest({ ...options, effort, model }),
        );
      } catch (error: unknown) {
        // SDK error bodies and parse errors may contain Legal data; do not log them.
        const status: unknown =
          error instanceof OpenAI.APIError ? error.status : undefined;
        // eslint-disable-next-line preserve-caught-error -- Causes may expose Legal content through error logging.
        throw new Error(
          typeof status === "number"
            ? `Intake analysis API request failed with status ${status.toString()}`
            : "Intake analysis request or structured-output parsing failed",
        );
      }
      options.onResponse?.({
        responseId: response.id,
        latencyMs: Math.round(performance.now() - started),
        usage: response.usage ?? null,
      });
      if (response.status !== "completed") {
        throw new Error(
          `Intake analysis response ${response.status ?? "unknown"}: ${response.incomplete_details?.reason ?? "unknown reason"}`,
        );
      }
      if (
        response.output.some(
          (item) =>
            item.type === "message" &&
            item.content.some((part) => part.type === "refusal"),
        )
      ) {
        throw new Error("Intake analysis response contained a refusal");
      }
      if (response.output_parsed === null) {
        throw new Error("OpenAI returned no parsed intake analysis");
      }
      try {
        return intakeAnalysisSchema.parse(response.output_parsed);
      } catch (error: unknown) {
        if (error instanceof z.ZodError) {
          // eslint-disable-next-line preserve-caught-error -- Validator errors may expose Legal content through error logging.
          throw new Error("Intake analysis response failed schema validation");
        }
        // eslint-disable-next-line preserve-caught-error -- Keep unexpected validation errors out of logs as well.
        throw new Error("Intake analysis validation failed");
      }
    },
  };
}

export function renderIntakeReply(analysis: IntakeAnalysis): string {
  if (analysis.status === "complete") {
    return appendUrgentStacyReminder(intakeCompletionText, analysis);
  }

  const questions = [...analysis.followUpQuestions];

  for (const requiredFieldLabel of requiredFieldLabels) {
    if (
      isRequiredFieldMissing(requiredFieldLabel, analysis) &&
      !questions.some((question) =>
        mentionsRequiredField(question, requiredFieldLabel),
      )
    ) {
      questions.push(`What is the ${requiredFieldLabel}?`);
    }
  }

  if (
    analysis.needsSupportingMaterials &&
    !analysis.hasSupportingMaterials &&
    !questions.some((question) => mentionsSupportingMaterials(question))
  ) {
    questions.push(
      "Please attach any supporting materials in Slack or share a Google Drive link.",
    );
  }

  if (analysis.driveAccessReminderRequired) {
    questions.push(
      "Please make sure the Google Drive link is shared with Legal, including Sasha and Taylor.",
    );
  }

  const uniqueQuestions = [...new Set(questions)].slice(0, 4);

  if (uniqueQuestions.length === 0) {
    return appendUrgentStacyReminder(intakeFallbackText, analysis);
  }

  return appendUrgentStacyReminder(uniqueQuestions.join("\n"), analysis);
}

function appendUrgentStacyReminder(
  reply: string,
  analysis: IntakeAnalysis,
): string {
  if (!intakeAnalysisMentionsUrgency(analysis)) {
    return reply;
  }

  return [
    reply,
    "Because this sounds urgent, please contact Sasha immediately.",
  ].join("\n");
}

function buildIntakePrompt({
  threadMessages,
}: {
  threadMessages: SlackThreadMessage[];
}): string {
  const formattedMessages = threadMessages
    .map((message) => {
      const attachmentSummary = formatAttachmentSummary(message);

      return [
        `ts: ${message.ts}`,
        `sender: ${message.sender}`,
        `text: ${message.text}`,
        attachmentSummary,
      ]
        .filter((line) => line.length > 0)
        .join("\n");
    })
    .join("\n\n---\n\n");

  return `Slack thread context:

${formattedMessages}`;
}

function buildIntakeMessageContent({
  attachments,
  threadMessages,
}: {
  attachments: IntakeAnalysisAttachment[] | undefined;
  threadMessages: SlackThreadMessage[];
}): ResponseInputContent[] {
  const content: ResponseInputContent[] = [
    { type: "input_text", text: buildIntakePrompt({ threadMessages }) },
  ];
  for (const attachment of attachments ?? []) {
    switch (attachment.kind) {
      case "document":
        content.push({
          type: "input_file",
          filename: attachment.title,
          file_data: `data:application/pdf;base64,${attachment.dataBase64}`,
        });
        break;
      case "image":
        content.push({
          type: "input_text",
          text: `Attached image: ${attachment.title}`,
        });
        content.push({
          type: "input_image",
          detail: "auto",
          image_url: `data:${attachment.mediaType};base64,${attachment.dataBase64}`,
        });
        break;
      case "text":
        content.push({
          type: "input_text",
          text: `--- BEGIN ATTACHMENT: ${attachment.title} ---\n${attachment.text}\n--- END ATTACHMENT ---`,
        });
        break;
    }
  }
  return content;
}

function formatAttachmentSummary(message: SlackThreadMessage): string {
  const parts: string[] = [];

  if (message.filesCount > 0) {
    parts.push(`${message.filesCount.toString()} Slack file(s) attached`);
  }

  if (message.attachmentsCount > 0) {
    parts.push(
      `${message.attachmentsCount.toString()} Slack attachment(s) present`,
    );
  }

  if (parts.length === 0) {
    return "";
  }

  return `materials: ${parts.join("; ")}`;
}

function isRequiredFieldMissing(
  label: (typeof requiredFieldLabels)[number],
  analysis: IntakeAnalysis,
): boolean {
  switch (label) {
    case "Requesting Party":
      return analysis.requestingParty === null;
    case "Department":
      return analysis.department === null;
    case "Deadline":
      return analysis.deadline === null;
  }
}

function mentionsRequiredField(
  question: string,
  label: (typeof requiredFieldLabels)[number],
): boolean {
  const normalizedQuestion = question.toLowerCase();

  switch (label) {
    case "Requesting Party":
      return mentionsRequester(question);
    case "Department":
      return normalizedQuestion.includes("department");
    case "Deadline":
      return (
        normalizedQuestion.includes("deadline") ||
        normalizedQuestion.includes("due date") ||
        normalizedQuestion.includes("calendar date")
      );
  }
}

export function mentionsRequester(question: string): boolean {
  const normalizedQuestion = question.toLowerCase();

  return (
    normalizedQuestion.includes("requesting party") ||
    normalizedQuestion.includes("requester") ||
    normalizedQuestion.includes("who is requesting") ||
    normalizedQuestion.includes("who needs")
  );
}

export function mentionsSupportingMaterials(question: string): boolean {
  const normalizedQuestion = question.toLowerCase();

  return (
    normalizedQuestion.includes("supporting") ||
    normalizedQuestion.includes("attachment") ||
    normalizedQuestion.includes("drive link") ||
    normalizedQuestion.includes("file")
  );
}
