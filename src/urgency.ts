import type { IntakeAnalysis } from "./intake.js";
import type { LegalRequestRecord } from "./storage.js";

const urgencyPatterns = [
  /\burgent(?:ly)?\b/i,
  /\bimmediately\b/i,
  /\bright now\b/i,
  /\basap\b/i,
] as const;

export function textMentionsUrgency(text: string): boolean {
  return urgencyPatterns.some((pattern) => pattern.test(text));
}

export function intakeAnalysisMentionsUrgency(
  analysis: IntakeAnalysis,
): boolean {
  return textMentionsUrgency(
    [
      analysis.classification,
      analysis.deadline,
      analysis.summary,
      analysis.requestingParty,
      analysis.department,
      ...analysis.knownDetails.flatMap((detail) => [
        detail.label,
        detail.value,
      ]),
      ...analysis.followUpQuestions,
    ]
      .filter((value) => value !== null)
      .join("\n"),
  );
}

export function legalRequestMentionsUrgency(
  request: LegalRequestRecord,
): boolean {
  return textMentionsUrgency(
    [
      request.classification,
      request.deadline,
      request.summary,
      request.requestingParty,
      request.department,
      ...request.knownDetails.flatMap((detail) => [detail.label, detail.value]),
    ]
      .filter((value) => value !== null)
      .join("\n"),
  );
}
