type PublicLogStage = "build" | "evaluate" | "approve" | "pr" | "pr-decision";

type FieldKind = "positive integer" | "non-negative integer" | "non-empty string" | "boolean" | "commit";

const EVENT_SHAPES: Record<PublicLogStage, Record<string, FieldKind | readonly string[]>> = {
  build: { round: "positive integer", branch: "non-empty string", worktree: "non-empty string" },
  evaluate: { round: "positive integer", verdict: ["PASS", "FAIL", "BLOCKED"], feedback: "non-empty string",
    // What the evaluator tried and the breaks it did not count as a FAIL, for the person who reviews.
    notes: "non-empty string" },
  approve: { decision: ["MERGE", "ESCALATE"], reason: "non-empty string", mustEscalate: "boolean" },
  // ADR 007: the pull request that carries a ticket to human review, and what the person decided on it.
  pr: { number: "positive integer", url: "non-empty string", branch: "non-empty string", head: "commit" },
  "pr-decision": { number: "positive integer", decision: ["MERGED", "CLOSED"], by: "non-empty string",
    head: "commit", latencyMinutes: "non-negative integer", reviewMinutes: "non-negative integer", reason: "non-empty string" },
};

const OPTIONAL_FIELDS: Partial<Record<PublicLogStage, readonly string[]>> = {
  evaluate: ["notes"],
  "pr-decision": ["reviewMinutes"],
};

function invalid(stage: string, message: string): never {
  throw new Error(`invalid ${stage} log event: ${message}`);
}

function validateField(stage: string, name: string, value: unknown, kind: FieldKind | readonly string[]): void {
  if (Array.isArray(kind)) {
    if (typeof value !== "string" || !kind.includes(value)) {
      invalid(stage, `"${name}" must be one of ${kind.join(", ")}`);
    }
    return;
  }

  if (kind === "positive integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      invalid(stage, `"${name}" must be a positive integer`);
    }
    return;
  }

  if (kind === "non-negative integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      invalid(stage, `"${name}" must be a non-negative integer`);
    }
    return;
  }

  if (kind === "commit") {
    if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) {
      invalid(stage, `"${name}" must be a full commit id`);
    }
    return;
  }

  if (kind === "boolean") {
    if (typeof value !== "boolean") invalid(stage, `"${name}" must be a boolean`);
    return;
  }

  if (typeof value !== "string" || value.trim().length === 0) {
    invalid(stage, `"${name}" must be a non-empty string`);
  }
}

export function parseLogEvent(stage: string, json?: string): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(EVENT_SHAPES, stage)) {
    throw new Error(`unsupported log stage "${stage}"; expected ${Object.keys(EVENT_SHAPES).join(", ")}`);
  }

  const shape = EVENT_SHAPES[stage as PublicLogStage];
  if (json === undefined) invalid(stage, `expected JSON with fields ${Object.keys(shape).join(", ")}`);

  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    invalid(stage, `payload is not valid JSON (${detail})`);
  }

  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    invalid(stage, "payload must be a JSON object");
  }

  const data = payload as Record<string, unknown>;
  const expected = Object.keys(shape);
  for (const key of Object.keys(data)) {
    if (!Object.prototype.hasOwnProperty.call(shape, key)) {
      invalid(stage, `unexpected field "${key}"; expected ${expected.join(", ")}`);
    }
  }

  const optional = OPTIONAL_FIELDS[stage as PublicLogStage] ?? [];
  for (const [key, kind] of Object.entries(shape)) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) {
      if (optional.includes(key)) continue;
      invalid(stage, `missing required field "${key}"`);
    }
    validateField(stage, key, data[key], kind);
  }

  return data;
}
