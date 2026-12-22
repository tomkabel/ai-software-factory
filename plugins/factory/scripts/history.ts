import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const HISTORY_SCHEMA_VERSION = 1 as const;
export const DOMAIN_EVENT_VERSION = 1 as const;
export const DOMAIN_EVENT_KINDS = ["intake", "edit", "transition", "spec", "build", "evaluate", "approve",
  "human-review", "judge-disagreement", "merge", "usage", "labor", "fix-link", "escape", "revert", "kaizen",
  "incident", "reconciliation"] as const;
export type DomainEventKind = (typeof DOMAIN_EVENT_KINDS)[number];

export interface DomainEvent {
  eventVersion: typeof DOMAIN_EVENT_VERSION;
  kind: DomainEventKind;
  ticketId: string;
  occurredAt: string | null;
  recordedAt: string;
  provenance: string[];
  data: Record<string, unknown>;
}

export interface HistoryRecord {
  schemaVersion: typeof HISTORY_SCHEMA_VERSION;
  sequence: number;
  previousDigest: string | null;
  recordId: string;
  operationId: string;
  kind: "snapshot" | "intent" | "observation" | "complete";
  recordedAt: string;
  actor: string;
  payload: Record<string, unknown>;
  digest: string;
}

const INTENT_ACTIONS = ["intake", "edit", "spec", "dispatch", "evaluate", "approve", "merge", "reject", "reconcile", "handover"] as const;
const OBSERVATION_TYPES = ["dispatch", "artifact", "gate", "merge-tree", "cancellation", "reconciliation", "usage", "labor"] as const;

export class HistoryError extends Error {}

function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HistoryError(`${label} must be an object`);
}

function nonempty(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new HistoryError(`${label} must be a non-empty string`);
}

function utc(value: unknown, label: string, nullable = false): asserts value is string | null {
  if (nullable && value === null) return;
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT.*Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new HistoryError(`${label} must be a valid UTC instant${nullable ? " or null" : ""}`);
  }
}

const EVENT_REQUIRED: Record<DomainEventKind, string[]> = {
  intake: ["title", "type", "priority", "source", "initialStatus"],
  edit: ["revision", "fields"],
  transition: ["from", "to", "actor", "reason", "evidence"],
  spec: ["revision", "contentDigest"],
  build: ["attemptId", "sessionId", "candidateCommit", "baseCommit"],
  evaluate: ["attemptId", "candidateCommit", "verdict", "criteria"],
  approve: ["actor", "reason", "candidateCommit", "policyDigest"],
  "human-review": ["actor", "decision", "activeMinutes", "reason"],
  "judge-disagreement": ["candidateCommit", "judgeVerdict", "humanVerdict", "evidence"],
  merge: ["candidateCommit", "mergeCommit", "parents", "tree"],
  usage: ["provider", "model", "costUsd", "source"],
  labor: ["actor", "activity", "activeMinutes", "source"],
  "fix-link": ["fixTicketId", "evidence"],
  escape: ["discoveredAt", "evidence", "status"],
  revert: ["revertCommit", "targetCommit", "reason"],
  kaizen: ["item", "source"],
  incident: ["severity", "summary", "evidence"],
  reconciliation: ["source", "resolution", "evidence"],
};

export function validateDomainEvent(value: unknown): asserts value is DomainEvent {
  object(value, "domain event");
  if (value.eventVersion !== DOMAIN_EVENT_VERSION) throw new HistoryError("unsupported domain event version");
  if (!DOMAIN_EVENT_KINDS.includes(value.kind as DomainEventKind)) throw new HistoryError(`unknown domain event kind ${String(value.kind)}`);
  nonempty(value.ticketId, "domain event.ticketId");
  utc(value.occurredAt, "domain event.occurredAt", true);
  utc(value.recordedAt, "domain event.recordedAt");
  if (!Array.isArray(value.provenance) || value.provenance.some((item) => typeof item !== "string" || !item.trim())) {
    throw new HistoryError("domain event.provenance must be an array of non-empty references");
  }
  object(value.data, "domain event.data");
  for (const required of EVENT_REQUIRED[value.kind as DomainEventKind]) {
    if (!(required in value.data) || value.data[required] === null || value.data[required] === undefined) {
      throw new HistoryError(`domain event ${value.kind} requires data.${required}`);
    }
  }
  if (value.kind === "transition") {
    if (typeof value.data.from !== "string" || typeof value.data.to !== "string" ||
      !Array.isArray(value.data.evidence) || !value.data.evidence.every((item) => typeof item === "string")) {
      throw new HistoryError("transition requires string from/to and evidence references");
    }
  }
  if (["build", "evaluate", "approve", "merge"].includes(value.kind as string)) {
    for (const field of ["candidateCommit", "baseCommit", "mergeCommit", "tree", "policyDigest"]) {
      if (field in value.data && (typeof value.data[field] !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.data[field] as string))) {
        throw new HistoryError(`${value.kind} data.${field} must be a full artifact hash`);
      }
    }
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
}

export function recordDigest(record: Omit<HistoryRecord, "digest">): string {
  return `sha256:${createHash("sha256").update(canonical(record)).digest("hex")}`;
}

export function createRecord(input: Omit<HistoryRecord, "schemaVersion" | "digest">): HistoryRecord {
  const record = { schemaVersion: HISTORY_SCHEMA_VERSION, ...input };
  validateRecord({ ...record, digest: recordDigest(record) });
  return { ...record, digest: recordDigest(record) };
}

export function validateRecord(value: unknown): asserts value is HistoryRecord {
  object(value, "history record");
  const keys = ["schemaVersion", "sequence", "previousDigest", "recordId", "operationId", "kind", "recordedAt", "actor", "payload", "digest"];
  if (Object.keys(value).some((key) => !keys.includes(key)) || keys.some((key) => !(key in value))) {
    throw new HistoryError("history record has missing or unknown fields");
  }
  if (value.schemaVersion !== HISTORY_SCHEMA_VERSION) throw new HistoryError(`unknown history schema version ${String(value.schemaVersion)}`);
  if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) < 0) throw new HistoryError("history sequence must be a non-negative safe integer");
  if (value.previousDigest !== null && (typeof value.previousDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.previousDigest))) {
    throw new HistoryError("history previousDigest is invalid");
  }
  for (const key of ["recordId", "operationId", "actor"] as const) nonempty(value[key], `history ${key}`);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.recordId as string) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.operationId as string)) {
    throw new HistoryError("history recordId and operationId must be UUIDs");
  }
  utc(value.recordedAt, "history recordedAt");
  if (!["snapshot", "intent", "observation", "complete"].includes(value.kind as string)) throw new HistoryError(`unknown history record kind ${String(value.kind)}`);
  object(value.payload, "history payload");
  if (value.kind === "snapshot" && value.sequence !== 0) throw new HistoryError("snapshot is only valid at sequence zero");
  if (value.kind !== "snapshot" && value.sequence === 0) throw new HistoryError("sequence zero must be a snapshot");
  if (value.kind === "snapshot" && (!Array.isArray(value.payload.tickets) || !Array.isArray(value.payload.events))) {
    throw new HistoryError("snapshot requires tickets and events arrays");
  }
  if (value.kind === "snapshot") {
    const ticketIds = new Set<string>();
    for (const ticket of value.payload.tickets as unknown[]) {
      object(ticket, "snapshot ticket");
      if (typeof ticket.id !== "string" || !/^T-\d{3,}$/.test(ticket.id) || ticketIds.has(ticket.id)) {
        throw new HistoryError("snapshot tickets require unique T-NNN IDs");
      }
      ticketIds.add(ticket.id);
      nonempty(ticket.title, `snapshot ticket ${ticket.id}.title`);
      nonempty(ticket.status, `snapshot ticket ${ticket.id}.status`);
      if (typeof ticket.raw !== "string" || typeof ticket.rawDigest !== "string" ||
        `sha256:${createHash("sha256").update(ticket.raw).digest("hex")}` !== ticket.rawDigest) {
        throw new HistoryError(`snapshot ticket ${ticket.id} has an invalid lossless content digest`);
      }
    }
    for (const event of value.payload.events as unknown[]) {
      validateDomainEvent(event);
      if (!ticketIds.has((event as DomainEvent).ticketId)) throw new HistoryError(`snapshot event references unknown ticket ${(event as DomainEvent).ticketId}`);
    }
    if (Array.isArray(value.payload.sourceArchive)) {
      for (const source of value.payload.sourceArchive as unknown[]) {
        object(source, "snapshot source archive entry");
        if (typeof source.path !== "string" || typeof source.contentBase64 !== "string" || typeof source.digest !== "string" ||
          `sha256:${createHash("sha256").update(Buffer.from(source.contentBase64, "base64")).digest("hex")}` !== source.digest) {
          throw new HistoryError("snapshot source archive contains an invalid byte digest");
        }
      }
    }
  }
  if (value.kind === "intent") {
    if (!INTENT_ACTIONS.includes(value.payload.action as (typeof INTENT_ACTIONS)[number]) || !value.payload.expectedRevision ||
      !Number.isSafeInteger(value.payload.generation) || (value.payload.generation as number) < 1 ||
      !("expectedState" in value.payload) || !value.payload.inputDigests || typeof value.payload.inputDigests !== "object" ||
      Array.isArray(value.payload.inputDigests) || !value.payload.plannedEffect) {
      throw new HistoryError("intent requires a closed action, generation, expectedRevision, expectedState, inputDigests and plannedEffect");
    }
    if (value.payload.action === "dispatch" && (!value.payload.attemptId || !value.payload.budget)) {
      throw new HistoryError("dispatch intent requires attemptId and budget");
    }
    if (value.payload.action === "merge" && (!Array.isArray(value.payload.parents) || !value.payload.integrationCheckout)) {
      throw new HistoryError("merge intent requires pinned parents and integrationCheckout");
    }
  }
  if (value.kind === "observation" && !OBSERVATION_TYPES.includes(value.payload.type as (typeof OBSERVATION_TYPES)[number])) {
    throw new HistoryError("observation requires a closed typed evidence kind");
  }
  if (value.kind === "complete") {
    if (!["applied", "failed", "cancelled", "reconciled"].includes(value.payload.outcome as string) || !Array.isArray(value.payload.events)) {
      throw new HistoryError("complete requires a closed outcome and ordered events");
    }
    if (!Array.isArray(value.payload.evidence) || value.payload.evidence.some((item) => typeof item !== "string" || !item.trim())) {
      throw new HistoryError("complete requires evidence references");
    }
    if (value.payload.outcome === "applied" && value.payload.events.length === 0) throw new HistoryError("applied complete requires domain events");
    if (value.payload.outcome === "cancelled" && value.payload.events.length === 0 && value.payload.noEffect !== true) {
      throw new HistoryError("no-effect cancellation must be explicit");
    }
    for (const event of value.payload.events) validateDomainEvent(event);
  }
  const { digest, ...content } = value;
  if (typeof digest !== "string" || digest !== recordDigest(content as Omit<HistoryRecord, "digest">)) {
    throw new HistoryError("history record digest does not match its content");
  }
}

export function replayRecords(records: readonly unknown[]): HistoryRecord[] {
  const result: HistoryRecord[] = [];
  const recordIds = new Set<string>();
  const intents = new Set<string>();
  const completedOperations = new Set<string>();
  let previousDigest: string | null = null;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    validateRecord(record);
    if (record.sequence !== index) throw new HistoryError(`history gap or fork at sequence ${index}`);
    if (record.previousDigest !== previousDigest) throw new HistoryError(`history previous digest mismatch at sequence ${index}`);
    if (recordIds.has(record.recordId)) throw new HistoryError(`duplicate history record ID ${record.recordId}`);
    recordIds.add(record.recordId);
    if (record.kind === "intent") {
      if (intents.has(record.operationId)) throw new HistoryError(`operation ${record.operationId} has more than one intent`);
      intents.add(record.operationId);
    }
    if (record.kind === "observation") {
      if (!intents.has(record.operationId)) throw new HistoryError(`observation ${record.recordId} has no preceding intent`);
    }
    if (record.kind === "complete") {
      if (!intents.has(record.operationId)) throw new HistoryError(`completion ${record.recordId} has no preceding intent`);
      if (completedOperations.has(record.operationId)) throw new HistoryError(`operation ${record.operationId} has more than one completion`);
      completedOperations.add(record.operationId);
    }
    result.push(record);
    previousDigest = record.digest;
  }
  if (!result.length || result[0]!.kind !== "snapshot") throw new HistoryError("history must start with a sequence-zero snapshot");
  if (result.slice(1).some((record) => record.kind === "snapshot")) throw new HistoryError("history contains more than one snapshot");
  return result;
}

export function readHistory(directory: string): HistoryRecord[] {
  const entries = readdirSync(directory).sort();
  const unexpected = entries.filter((name) => !/^\d{8}\.json$/.test(name));
  if (unexpected.length) throw new HistoryError(`unexpected files in history stream: ${unexpected.join(", ")}`);
  const files = entries;
  const records = files.map((name, index) => {
    const expected = `${String(index).padStart(8, "0")}.json`;
    if (name !== expected) throw new HistoryError(`history file gap or unexpected sequence: ${name}`);
    try { return JSON.parse(readFileSync(join(directory, name), "utf8")) as unknown; }
    catch (error) { throw new HistoryError(`${name}: invalid JSON (${(error as Error).message})`); }
  });
  return replayRecords(records);
}

export function replayTicketStates(records: readonly HistoryRecord[]): Map<string, string> {
  const history = replayRecords(records);
  const snapshot = history[0]!.payload;
  const statuses = new Map<string, string>();
  const current = new Map<string, string>();
  for (const ticket of snapshot.tickets as Array<{ id: string; status: string }>) current.set(ticket.id, ticket.status);
  const apply = (event: DomainEvent) => {
    if (event.kind === "intake") {
      if (statuses.has(event.ticketId)) throw new HistoryError(`ticket ${event.ticketId} has duplicate intake`);
      const initial = event.data.initialStatus;
      if (typeof initial !== "string") throw new HistoryError(`ticket ${event.ticketId} intake lacks its initial status`);
      statuses.set(event.ticketId, initial);
    } else if (event.kind === "transition") {
      if (statuses.get(event.ticketId) !== event.data.from) throw new HistoryError(`ticket ${event.ticketId} transition has a stale from status`);
      statuses.set(event.ticketId, event.data.to as string);
    }
  };
  for (const event of snapshot.events as DomainEvent[]) apply(event);
  for (const record of history.slice(1)) if (record.kind === "complete") {
    for (const event of record.payload.events as DomainEvent[]) apply(event);
  }
  for (const [id, status] of current) {
    if (statuses.get(id) !== status) throw new HistoryError(`replayed ticket ${id} status ${String(statuses.get(id))} differs from snapshot ${status}`);
  }
  return statuses;
}
