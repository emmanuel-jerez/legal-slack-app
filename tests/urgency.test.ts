import { describe, expect, it } from "vitest";

import type { IntakeAnalysis } from "../src/intake.js";
import type { LegalRequestRecord } from "../src/storage.js";
import {
  intakeAnalysisMentionsUrgency,
  legalRequestMentionsUrgency,
  textMentionsUrgency,
} from "../src/urgency.js";

type PhraseCase = {
  description: string;
  texts: string[];
  expected: boolean;
};

const phraseCases: PhraseCase[] = [
  {
    description: "urgent and urgently, including need (this) urgently",
    texts: [
      "An urgent request.",
      "An UrGeNt request.",
      "Please respond urgently.",
      "Please respond UrGeNtLy.",
      "We need urgently a review.",
      "We NEED THIS URGENTLY.",
    ],
    expected: true,
  },
  {
    description: "immediately",
    texts: ["Please respond immediately.", "Please respond ImMeDiAtElY."],
    expected: true,
  },
  {
    description: "right now",
    texts: ["Please review right now!", "Please review RiGhT NoW!"],
    expected: true,
  },
  {
    description: "asap",
    texts: ["Please review asap.", "Please review AsAp."],
    expected: true,
  },
  {
    description: "no urgency in longer words or unrelated text",
    texts: [
      "urgentness",
      "unurgent",
      "urgentlyish",
      "asaparagus",
      "wasap",
      "bright now",
      "right nowhere",
      "immediatelyish",
      "unimmediately",
      "immediate",
      "nowhere",
      "Review when convenient.",
      "",
    ],
    expected: false,
  },
];

describe("textMentionsUrgency", () => {
  it.each(
    phraseCases.flatMap(({ description, texts, expected }) =>
      texts.map((text) => ({ description, text, expected })),
    ),
  )("recognizes $description in '$text'", ({ text, expected }) => {
    expect(textMentionsUrgency(text)).toBe(expected);
  });
});

type SharedFields = Pick<
  IntakeAnalysis,
  | "classification"
  | "deadline"
  | "summary"
  | "requestingParty"
  | "department"
  | "knownDetails"
>;

const neutralFields: SharedFields = {
  classification: "Contract Review",
  deadline: "Friday",
  summary: "Review a vendor contract.",
  requestingParty: "Jamie",
  department: "Marketing",
  knownDetails: [{ label: "Counterparty", value: "Acme" }],
};

const emptyFields: SharedFields = {
  classification: null,
  deadline: null,
  summary: null,
  requestingParty: null,
  department: null,
  knownDetails: [],
};

const neutralAnalysis: IntakeAnalysis = {
  ...neutralFields,
  driveAccessReminderRequired: false,
  followUpQuestions: ["Who is the counterparty?"],
  hasDriveLink: false,
  hasSupportingMaterials: true,
  needsSupportingMaterials: true,
  status: "complete",
};

const neutralRequest: LegalRequestRecord = {
  ...neutralFields,
  asanaFollowersReady: false,
  asanaTaskGid: null,
  driveAccessReminderRequired: false,
  driveDocumentId: null,
  driveDocumentReady: false,
  driveFolderId: null,
  drivePermissionsReady: false,
  driveTypeFolderId: null,
  hasDriveLink: false,
  hasSupportingMaterials: true,
  needsSupportingMaterials: true,
  requestId: "LEGAL-000001",
  slackChannelId: "D123",
  slackRequesterUserId: "U123",
  slackThreadTs: "1710000000.000000",
  status: "complete",
};

// Classification is a fixed request-type enum with no urgency phrases.
const fieldCases: { field: string; overrides: Partial<SharedFields> }[] = [
  { field: "deadline", overrides: { deadline: "ASAP" } },
  { field: "summary", overrides: { summary: "ASAP" } },
  { field: "requestingParty", overrides: { requestingParty: "ASAP" } },
  { field: "department", overrides: { department: "ASAP" } },
  {
    field: "known detail label",
    overrides: {
      knownDetails: [
        { label: "Counterparty", value: "Acme" },
        { label: "ASAP", value: "Review requested" },
      ],
    },
  },
  {
    field: "known detail value",
    overrides: {
      knownDetails: [
        { label: "Counterparty", value: "Acme" },
        { label: "Timing", value: "ASAP" },
      ],
    },
  },
];

describe("intakeAnalysisMentionsUrgency", () => {
  it("treats a neutral intake as not urgent", () => {
    expect(intakeAnalysisMentionsUrgency(neutralAnalysis)).toBe(false);
  });

  it.each<{ field: string; overrides: Partial<IntakeAnalysis> }>([
    ...fieldCases,
    {
      field: "follow-up question",
      overrides: {
        followUpQuestions: [
          "Who is the counterparty?",
          "Can you respond immediately?",
        ],
      },
    },
  ])("finds urgency in $field", ({ overrides }) => {
    expect(
      intakeAnalysisMentionsUrgency({ ...neutralAnalysis, ...overrides }),
    ).toBe(true);
  });

  it("treats an intake with every scanned field empty as not urgent", () => {
    const analysis: IntakeAnalysis = {
      ...neutralAnalysis,
      ...emptyFields,
      followUpQuestions: [],
    };

    expect(intakeAnalysisMentionsUrgency(analysis)).toBe(false);
    expect(
      intakeAnalysisMentionsUrgency({ ...analysis, summary: "ASAP" }),
    ).toBe(true);
  });
});

describe("legalRequestMentionsUrgency", () => {
  it("treats a neutral request as not urgent", () => {
    expect(legalRequestMentionsUrgency(neutralRequest)).toBe(false);
  });

  it.each(fieldCases)("finds urgency in $field", ({ overrides }) => {
    expect(
      legalRequestMentionsUrgency({ ...neutralRequest, ...overrides }),
    ).toBe(true);
  });

  it("treats a request with every scanned field empty as not urgent", () => {
    const request: LegalRequestRecord = {
      ...neutralRequest,
      ...emptyFields,
    };

    expect(legalRequestMentionsUrgency(request)).toBe(false);
    expect(legalRequestMentionsUrgency({ ...request, summary: "ASAP" })).toBe(
      true,
    );
  });
});
