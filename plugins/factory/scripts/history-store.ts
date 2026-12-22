import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { createRecord, readHistory, replayTicketStates, type HistoryRecord } from "./history.ts";

export class HistoryStoreError extends Error {}

export interface AppendResult {
  record: HistoryRecord;
  operationRecords: HistoryRecord[];
  idempotent: boolean;
}

export interface NewRecord {
  operationId: string;
  kind: HistoryRecord["kind"];
  recordedAt: string;
  actor: string;
  payload: Record<string, unknown>;
  expectedTailDigest: string;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function publishNoReplace(path: string, contents: string): void {
  const directory = dirname(path);
  // Keep unfinished bytes out of the history stream: readHistory rejects any
  // entry in it that is not a sequence record, so the temporary file lives in
  // the parent directory. Rename stays on one filesystem.
  const temporary = join(dirname(directory), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600, flush: true });
    const fd = openSync(temporary, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    // The caller holds the writer lock and has already verified the path is absent.
    // Rename is the publication boundary; an existing sequence is never replaced.
    if (existsSync(path)) throw new HistoryStoreError(`history sequence already exists: ${path}`);
    renameSync(temporary, path);
    syncDirectory(directory);
    syncDirectory(dirname(directory));
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* A published record is never removed here. */ }
    throw error;
  }
}

function operationRecords(records: readonly HistoryRecord[], operationId: string): HistoryRecord[] {
  return records.filter((record) => record.operationId === operationId);
}

function projectionPayload(root: string, projections: readonly ProjectionWrite[]): Array<{ path: string; expectedDigest: string | null; contentBase64: string }> {
  return projections.map((projection) => ({
    path: projectionPath(root, projection.path),
    expectedDigest: projection.expectedDigest,
    contentBase64: Buffer.from(typeof projection.content === "string" ? projection.content : projection.content).toString("base64"),
  }));
}

function projectionsFromPayload(payload: Record<string, unknown>): ProjectionWrite[] {
  if (!Array.isArray(payload.projectionInputs)) return [];
  const projections = payload.projectionInputs.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new HistoryStoreError("completion projection input is malformed");
    const value = entry as Record<string, unknown>;
    if (typeof value.path !== "string" || !(value.expectedDigest === null || (typeof value.expectedDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(value.expectedDigest))) ||
      typeof value.contentBase64 !== "string") {
      throw new HistoryStoreError("completion projection input is malformed");
    }
    const content = Buffer.from(value.contentBase64, "base64");
    if (content.toString("base64") !== value.contentBase64) throw new HistoryStoreError("completion projection content is not canonical base64");
    return { path: value.path, expectedDigest: value.expectedDigest as string | null, content };
  });
  if (new Set(projections.map(({ path }) => path)).size !== projections.length) throw new HistoryStoreError("completion projection paths are not unique");
  return projections;
}

/**
 * Append a v1 record while holding the coordinator's short writer lock. The
 * lock callback is injected so this storage module has no coordinator import.
 */
export function appendUnderWriterLock(
  directory: string,
  request: NewRecord,
  withWriterLock: <T>(work: () => T) => T,
  projections: readonly ProjectionWrite[] = [],
): AppendResult {
  const root = repositoryRootFromHistory(directory);
  for (const projection of projections) assertSafeProjectionPath(root, projection.path);
  if (projections.some(({ expectedDigest }) => expectedDigest !== null && !/^sha256:[a-f0-9]{64}$/.test(expectedDigest)) ||
    new Set(projections.map(({ path }) => path)).size !== projections.length) {
    throw new HistoryStoreError("projection inputs must have valid digests and unique paths");
  }
  if (projections.length && request.kind !== "complete") {
    throw new HistoryStoreError("projections may only materialize after a completion record");
  }
  return withWriterLock(() => {
    const history = readHistory(directory);
    let result: AppendResult;
    if (request.kind === "intent") {
      const key = request.payload.idempotencyKey;
      const requestDigest = request.payload.requestDigest;
      if (typeof key !== "string" || !key.trim() || typeof requestDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(requestDigest)) {
        throw new HistoryStoreError("intent requires an idempotencyKey and requestDigest");
      }
      const prior = history.find((record) => record.kind === "intent" && record.payload.idempotencyKey === key);
      if (prior) {
        if (prior.payload.requestDigest !== requestDigest || canonical(prior.payload) !== canonical(request.payload)) {
          throw new HistoryStoreError(`idempotency key ${key} was reused with different content`);
        }
        const completion = history.find((record) => record.kind === "complete" && record.operationId === prior.operationId);
        result = { record: completion ?? prior, operationRecords: operationRecords(history, prior.operationId), idempotent: true };
        const recordedProjections = completion ? projectionsFromPayload(completion.payload) : [];
        for (const projection of recordedProjections.length ? recordedProjections : projections) materializeProjectionUnlocked(root, projection);
        return result;
      }
      const completed = new Set(history.filter((record) => record.kind === "complete").map((record) => record.operationId));
      const openIntent = history.find((record) => record.kind === "intent" && !completed.has(record.operationId));
      if (openIntent) throw new HistoryStoreError(`operation ${openIntent.operationId} must be reconciled before a new intent`);
    }
    let payload = request.payload;
    if (request.kind === "complete" && projections.length) {
      payload = { ...payload, projectionInputs: projectionPayload(root, projections) };
    }
    if (request.kind === "complete") {
      const prior = history.find((record) => record.kind === "complete" && record.operationId === request.operationId);
      if (prior) {
        if (canonical(prior.payload) !== canonical(payload) && canonical(prior.payload) !== canonical(request.payload)) throw new HistoryStoreError(`operation ${request.operationId} already has a different completion`);
        if (projections.length && !Array.isArray(prior.payload.projectionInputs)) {
          throw new HistoryStoreError(`operation ${request.operationId} was completed without projection inputs; cannot materialize them on retry`);
        }
        result ={ record: prior, operationRecords: operationRecords(history, request.operationId), idempotent: true };
        for (const projection of projections.length ? projections : projectionsFromPayload(prior.payload)) materializeProjectionUnlocked(root, projection);
        return result;
      }
    }
    const tail = history.at(-1)!;
    if (request.expectedTailDigest !== tail.digest) throw new HistoryStoreError(`stale history tail: expected ${request.expectedTailDigest}, found ${tail.digest}`);
    const record = createRecord({ sequence: history.length, previousDigest: tail.digest, recordId: randomUUID(),
      operationId: request.operationId, kind: request.kind, recordedAt: request.recordedAt,
      actor: request.actor, payload });
    const next = [...history, record];
    readHistoryFromRecords(next);
    const path = join(directory, `${String(record.sequence).padStart(8, "0")}.json`);
    publishNoReplace(path, `${JSON.stringify(record, null, 2)}\n`);
    result = { record, operationRecords: operationRecords(next, request.operationId), idempotent: false };
    for (const projection of projections) materializeProjectionUnlocked(root, projection);
    return result;
  });
}

function readHistoryFromRecords(records: readonly HistoryRecord[]): void {
  // Import the same whole-stream invariants without reopening a moving stream.
  replayTicketStates(records);
}

export interface ProjectionWrite {
  path: string;
  content: string | Uint8Array;
  expectedDigest: string | null;
}

export class ProjectionConflictError extends Error {
  readonly path: string;
  constructor(path: string) { super(`projection differs from expected history at ${path}; preserved for review`); this.path = path; }
}

function repositoryRootFromHistory(directory: string): string {
  const historyDirectory = resolve(directory);
  if (historyDirectory.split(sep).slice(-2).join(sep) !== join("history", "v1")) {
    throw new HistoryStoreError("history directory must be factory/history/v1");
  }
  return resolve(historyDirectory, "../../..");
}

function projectionPath(root: string, requested: string): string {
  const relativePath = relative(root, resolve(root, requested));
  if ((!/^factory\/(?:tickets|specs|runs)\/T-\d{3,}\.(?:md|json)$/.test(relativePath) && relativePath !== "factory/kaizen.md") ||
    relativePath.startsWith("../") || relativePath === ".." || relativePath.includes("\\")) {
    throw new HistoryStoreError(`projection path is outside the factory projection allowlist: ${requested}`);
  }
  return relativePath;
}

function assertSafeProjectionPath(root: string, requested: string): string {
  const path = projectionPath(root, requested);
  const target = resolve(root, path);
  let current = root;
  for (const component of path.split("/")) {
    current = join(current, component);
    if (!existsSync(current)) continue;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new HistoryStoreError(`projection path contains a symlink: ${current}`);
    if (current !== target && !stat.isDirectory()) throw new HistoryStoreError(`projection parent is not a directory: ${current}`);
    if (current === target && !stat.isFile()) throw new ProjectionConflictError(current);
  }
  return target;
}

/** Atomically materialize one projection after its history record is durable. */
export function materializeProjection(root: string, write: ProjectionWrite, withWriterLock: <T>(work: () => T) => T): void {
  withWriterLock(() => materializeProjectionUnlocked(resolve(root), write));
}

function materializeProjectionUnlocked(root: string, write: ProjectionWrite): void {
  const path = assertSafeProjectionPath(root, write.path);
  const nextDigest = digest(typeof write.content === "string" ? Buffer.from(write.content) : write.content);
  if (existsSync(path)) {
    if (!lstatSync(path).isFile()) throw new ProjectionConflictError(path);
    const current = readFileSync(path);
    const currentDigest = digest(current);
    if (currentDigest === nextDigest) return;
    if (write.expectedDigest === null || currentDigest !== write.expectedDigest) throw new ProjectionConflictError(path);
  } else if (write.expectedDigest !== null) throw new ProjectionConflictError(path);
  const missingDirectories: string[] = [];
  for (let directory = dirname(path); !existsSync(directory); directory = dirname(directory)) missingDirectories.push(directory);
  for (const directory of missingDirectories.reverse()) {
    mkdirSync(directory);
    syncDirectory(directory);
    syncDirectory(dirname(directory));
  }
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, write.content, { flag: "wx", mode: 0o600 });
    const fd = openSync(temporary, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    try { unlinkSync(temporary); } catch { /* rename consumes it */ }
  }
}

export interface FixedHistoryHead {
  records: HistoryRecord[];
  sequence: number;
  digest: string;
}

export interface CheckpointReceipt {
  version: 1;
  revision: string;
  factoryTree: string;
  historySequence: number;
  historyDigest: string;
  historyPreviousDigest: string | null;
  paths: string[];
  digest: string;
}

/** Build a receipt from observed Git state and the immutable history tail. */
export function createCheckpointReceipt(root: string): CheckpointReceipt {
  const paths = validateCheckpointScope(root);
  if (paths.length) throw new HistoryStoreError(`checkpoint must be clean before receipt creation: ${paths.join(", ")}`);
  const replayDirectory = mkdtempSync(join(tmpdir(), "factory-checkpoint-replay-"));
  rmSync(replayDirectory, { recursive: true, force: true });
  try { verifyCleanCloneReplay(root, replayDirectory); }
  finally { rmSync(replayDirectory, { recursive: true, force: true }); }
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const factoryTree = execFileSync("git", ["rev-parse", "HEAD:factory"], { cwd: root, encoding: "utf8" }).trim();
  const history = fixedHistoryHead(join(root, "factory/history/v1"));
  const content = { version: 1 as const, revision: head, factoryTree, historySequence: history.sequence,
    historyDigest: history.digest, historyPreviousDigest: history.records.at(-1)!.previousDigest, paths };
  return { ...content, digest: digest(Buffer.from(canonical(content))) };
}

export function verifyCheckpointReceipt(root: string, receipt: CheckpointReceipt): void {
  const current = createCheckpointReceipt(root);
  if (canonical({ ...current, digest: undefined }) !== canonical({ ...receipt, digest: undefined }) || current.digest !== receipt.digest) {
    throw new HistoryStoreError("checkpoint receipt does not match current Git and history state");
  }
}

/** Read one immutable prefix into memory so consumers share a fixed head. */
export function fixedHistoryHead(directory: string): FixedHistoryHead {
  const records = readHistory(directory);
  const tail = records.at(-1)!;
  return { records, sequence: tail.sequence, digest: tail.digest };
}

export interface RecoveryDecision {
  action: "cancel-no-effect" | "roll-forward" | "blocked";
  reason: string;
}

/** Conservative effect-specific recovery classification for incomplete intents. */
export function classifyIntentRecovery(intent: HistoryRecord, observationCount: number,
  evidence: { effectApplied: boolean | null; inputsValidated: boolean }): RecoveryDecision {
  if (intent.kind !== "intent") return { action: "blocked", reason: "record is not an intent" };
  const action = intent.payload.action;
  if (action === "dispatch" || action === "merge" || evidence.effectApplied === null) {
    return { action: "blocked", reason: "external effect cannot be resolved from local history alone" };
  }
  if (!evidence.effectApplied && observationCount === 0) {
    return { action: "cancel-no-effect", reason: "local-only intent has no observed effect" };
  }
  if (evidence.effectApplied && evidence.inputsValidated) {
    return { action: "roll-forward", reason: "effect is verified and all persisted inputs validate" };
  }
  return { action: "blocked", reason: "effect or required inputs are not safely reconcilable" };
}

export function recoveryRecordPayload(decision: RecoveryDecision, evidence: Record<string, unknown> = {}): Record<string, unknown> {
  return { outcome: "reconciled", recoveryAction: decision.action, recoveryReason: decision.reason, evidence, events: [], noEffect: decision.action === "cancel-no-effect" };
}

const CHECKPOINT_PREFIXES = ["factory/history/v1/", "factory/tickets/", "factory/specs/", "factory/runs/", ".factory-handover/"];
const CHECKPOINT_FILES = new Set(["factory/kaizen.md"]);

/** Validate a checkpoint's exact staged/unstaged/untracked scope before commit. */
export function validateCheckpointScope(root: string): string[] {
  const run = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
    const gitPath = run("rev-parse", "--git-path", marker).trim();
    if (existsSync(resolve(root, gitPath))) throw new HistoryStoreError(`cannot checkpoint with pending Git operation ${marker}`);
  }
  const staged = run("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
  const unstaged = run("diff", "--name-only", "-z").split("\0").filter(Boolean);
  const ignoredFactory = run("status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all", "--", "factory/")
    .split("\0").filter((entry) => entry.startsWith("!! ")).map((entry) => entry.slice(3)).filter(Boolean);
  const untracked = run("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  const paths = [...new Set([...staged, ...unstaged, ...untracked, ...ignoredFactory])].sort();
  const outside = paths.filter((path) => !CHECKPOINT_FILES.has(path) && !CHECKPOINT_PREFIXES.some((prefix) => path.startsWith(prefix)));
  if (outside.length) throw new HistoryStoreError(`checkpoint contains paths outside the allowlist: ${outside.join(", ")}`);
  if (paths.some((path) => /(?:\.lock|\.tmp)$/.test(path) || path.endsWith("/config.local.json"))) {
    throw new HistoryStoreError("checkpoint contains local override, lock or scratch data");
  }
  if (existsSync(join(root, "factory/config.local.json"))) throw new HistoryStoreError("checkpoint is blocked by factory/config.local.json");
  return paths;
}

/** Verify a committed history checkpoint by replaying it from a clean clone. */
export function verifyCleanCloneReplay(sourceRoot: string, destination: string): FixedHistoryHead {
  const paths = validateCheckpointScope(sourceRoot);
  if (paths.length) throw new HistoryStoreError(`checkpoint source is not clean: ${paths.join(", ")}`);
  execFileSync("git", ["clone", "--quiet", "--no-hardlinks", sourceRoot, destination], { stdio: "pipe" });
  const clone = resolve(destination);
  const head = fixedHistoryHead(join(clone, "factory/history/v1"));
  replayTicketStates(head.records);
  const status = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: clone, encoding: "utf8" });
  if (status.trim()) throw new HistoryStoreError(`clean replay clone is dirty: ${status.trim()}`);
  return head;
}
