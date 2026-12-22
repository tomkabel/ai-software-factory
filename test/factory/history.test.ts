import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRecord, DOMAIN_EVENT_KINDS, readHistory, recordDigest, replayRecords, replayTicketStates, validateDomainEvent, type DomainEvent } from "../../plugins/factory/scripts/history.ts";
import { planLegacyMigration, restoreSnapshotToScratch, verifyLegacyMigrationSource, writeMigrationGenesis } from "../../plugins/factory/scripts/legacy-migration.ts";
import { appendUnderWriterLock, classifyIntentRecovery, createCheckpointReceipt, verifyCheckpointReceipt } from "../../plugins/factory/scripts/history-store.ts";
import { FactoryRepo } from "./harness.ts";

const data = {
  title: "Fixture", type: "feature", priority: 1, source: "manual", revision: "sha256:abc", fields: {},
  from: "ready", to: "specced", actor: "human", reason: "fixture", evidence: [], contentDigest: "sha256:abc",
  attemptId: "attempt-1", sessionId: "session-1", candidateCommit: "a".repeat(40), baseCommit: "b".repeat(40),
  verdict: "PASS", criteria: [], policyDigest: "c".repeat(40), decision: "approve", activeMinutes: 0,
  judgeVerdict: "FAIL", humanVerdict: "PASS", parents: ["a".repeat(40), "b".repeat(40)], tree: "d".repeat(40),
  provider: "fixture", model: "fixture", costUsd: 0, activity: "review", fixTicketId: "T-002", severity: "low",
  summary: "fixture", item: "fixture", discoveredAt: "2026-12-01T00:00:00.000Z", status: "confirmed", revertCommit: "e".repeat(40),
  targetCommit: "a".repeat(40), resolution: "fixture", initialStatus: "ready",
};

const required: Record<(typeof DOMAIN_EVENT_KINDS)[number], string[]> = {
  intake: ["title", "type", "priority", "source", "initialStatus"], edit: ["revision", "fields"],
  transition: ["from", "to", "actor", "reason", "evidence"], spec: ["revision", "contentDigest"],
  build: ["attemptId", "sessionId", "candidateCommit", "baseCommit"], evaluate: ["attemptId", "candidateCommit", "verdict", "criteria"],
  approve: ["actor", "reason", "candidateCommit", "policyDigest"], "human-review": ["actor", "decision", "activeMinutes", "reason"],
  "judge-disagreement": ["candidateCommit", "judgeVerdict", "humanVerdict", "evidence"], merge: ["candidateCommit", "mergeCommit", "parents", "tree"],
  usage: ["provider", "model", "costUsd", "source"], labor: ["actor", "activity", "activeMinutes", "source"],
  "fix-link": ["fixTicketId", "evidence"], escape: ["discoveredAt", "evidence", "status"],
  revert: ["revertCommit", "targetCommit", "reason"], kaizen: ["item", "source"],
  incident: ["severity", "summary", "evidence"], reconciliation: ["source", "resolution", "evidence"],
};

function event(kind: DomainEvent["kind"], overrides: Record<string, unknown> = {}): DomainEvent {
  return { eventVersion: 1, kind, ticketId: "T-001", occurredAt: null, recordedAt: "2026-12-16T00:00:00.000Z",
    provenance: ["fixture"], data: { ...data, ...(kind === "merge" ? { mergeCommit: "f".repeat(40) } : {}), ...overrides } };
}

// Legacy factory history rewritten to the factory/ paths only (git fast-export stream). Its commit hashes
// differ from the source repository; 736c655 is 05da232 here. Regenerate only with a deliberate fixture change.
const legacyFactoryStream = fileURLToPath(new URL("../fixtures/legacy-factory/history.fast-export", import.meta.url));

function legacyFactoryRepo(context: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), "factory-legacy-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [args, input] of [[["init", "-q", "-b", "main"], undefined], [["fast-import", "--quiet"], readFileSync(legacyFactoryStream)],
    [["reset", "-q", "--hard", "main"], undefined]] as const) {
    const result = spawnSync("git", [...args], { cwd: root, input, encoding: "utf8" });
    if (result.error || result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.error ?? result.stderr}`);
  }
  return root;
}

test("every v1 domain event kind has required fields and rejects a missing required field", () => {
  for (const kind of DOMAIN_EVENT_KINDS) {
    validateDomainEvent(event(kind));
    for (const field of required[kind]) {
      const invalid = event(kind);
      delete invalid.data[field];
      assert.throws(() => validateDomainEvent(invalid), new RegExp(`requires data\\.${field}`), `${kind}.${field}`);
    }
  }
});

test("history replay validates contiguous sequence, previous digest, unique IDs and closed versions", () => {
  const snapshot = createRecord({ sequence: 0, previousDigest: null, recordId: "00000000-0000-4000-8000-000000000001",
    operationId: "00000000-0000-4000-8000-000000000002", kind: "snapshot", recordedAt: "2026-12-16T00:00:00.000Z",
    actor: "operator", payload: { tickets: [], events: [] } });
  assert.equal(replayRecords([snapshot]).length, 1);
  assert.throws(() => replayRecords([{ ...snapshot, payload: { tickets: [{ id: "T-001", title: "Changed", status: "ready",
    raw: "", rawDigest: "sha256:wrong" }], events: [] } }]), /digest/);
  assert.throws(() => replayRecords([snapshot, createRecord({ sequence: 2, previousDigest: snapshot.digest,
    recordId: "00000000-0000-4000-8000-000000000003", operationId: "00000000-0000-4000-8000-000000000004",
    kind: "intent", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator", payload: {
      action: "edit", generation: 1, expectedRevision: "abc", expectedState: {}, inputDigests: {}, plannedEffect: "edit ticket",
    } })]), /gap or fork/);
  const unknown = { ...snapshot, schemaVersion: 99 };
  const { digest: ignored, ...unknownContent } = unknown;
  unknown.digest = recordDigest(unknownContent as never);
  assert.throws(() => replayRecords([unknown]), /unknown history schema/);
});

test("history reader fails closed on interrupted atomic publication debris", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "factory-history-stream-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, ".00000000.pending.tmp"), "partial\n");
  assert.throws(() => readHistory(directory), /unexpected files in history stream/);
});

test("typed operation records require their intent, ordered observations and one explicit completion", () => {
  const snapshot = createRecord({ sequence: 0, previousDigest: null, recordId: "10000000-0000-4000-8000-000000000001",
    operationId: "10000000-0000-4000-8000-000000000002", kind: "snapshot", recordedAt: "2026-12-16T00:00:00.000Z",
    actor: "operator", payload: { tickets: [], events: [] } });
  const intent = createRecord({ sequence: 1, previousDigest: snapshot.digest, recordId: "10000000-0000-4000-8000-000000000003",
    operationId: "10000000-0000-4000-8000-000000000004", kind: "intent", recordedAt: "2026-12-16T00:00:00.000Z",
    actor: "operator", payload: { action: "edit", generation: 1, expectedRevision: "abc", expectedState: { status: "ready" },
      inputDigests: { ticket: "sha256:abc" }, plannedEffect: "update title" } });
  const observation = createRecord({ sequence: 2, previousDigest: intent.digest, recordId: "10000000-0000-4000-8000-000000000005",
    operationId: intent.operationId, kind: "observation", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator",
    payload: { type: "artifact", sha256: "sha256:abc" } });
  const complete = createRecord({ sequence: 3, previousDigest: observation.digest, recordId: "10000000-0000-4000-8000-000000000006",
    operationId: intent.operationId, kind: "complete", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator",
    payload: { outcome: "applied", evidence: ["artifact:sha256:abc"], events: [event("edit", { revision: "sha256:abc", fields: ["title"] })] } });
  assert.equal(replayRecords([snapshot, intent, observation, complete]).length, 4);
  const orphan = createRecord({ sequence: 1, previousDigest: snapshot.digest, recordId: "10000000-0000-4000-8000-000000000008",
    operationId: "10000000-0000-4000-8000-000000000009", kind: "observation", recordedAt: "2026-12-16T00:00:00.000Z",
    actor: "operator", payload: { type: "artifact" } });
  assert.throws(() => replayRecords([snapshot, orphan]), /no preceding intent/);
  assert.throws(() => replayRecords([snapshot, intent, observation, complete, createRecord({ sequence: 4,
    previousDigest: complete.digest, recordId: "10000000-0000-4000-8000-000000000007", operationId: intent.operationId,
    kind: "complete", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator",
    payload: { outcome: "cancelled", noEffect: true, evidence: [], events: [] } })]), /more than one completion/);
});

test("idempotent intent retry repairs saved projections after completion publication", (context) => {
  const workspace = mkdtempSync(join(tmpdir(), "factory-history-store-"));
  const directory = join(workspace, "factory/history/v1");
  context.after(() => rmSync(workspace, { recursive: true, force: true }));
  const snapshot = createRecord({ sequence: 0, previousDigest: null, recordId: "20000000-0000-4000-8000-000000000001",
    operationId: "20000000-0000-4000-8000-000000000002", kind: "snapshot", recordedAt: "2026-12-16T00:00:00.000Z",
    actor: "operator", payload: { tickets: [], events: [] } });
  mkdirSync(join(directory), { recursive: true });
  writeFileSync(join(directory, "00000000.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
  let lockCalls = 0;
  const lock = <T>(work: () => T): T => { lockCalls += 1; return work(); };
  const request = { operationId: "20000000-0000-4000-8000-000000000003", kind: "intent" as const,
    recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator", expectedTailDigest: snapshot.digest,
    payload: { action: "edit", generation: 1, expectedRevision: "abc", expectedState: {}, inputDigests: {}, plannedEffect: "edit",
      idempotencyKey: "key-1", requestDigest: `sha256:${"a".repeat(64)}` } };
  const first = appendUnderWriterLock(directory, request, lock);
  assert.throws(() => appendUnderWriterLock(directory, { ...request, operationId: "20000000-0000-4000-8000-000000000009",
    payload: { ...request.payload, expectedState: { changed: true } } }, lock), /reused with different content/);
  const projectionOne = join(workspace, "factory/tickets/T-001.md");
  const projectionTwo = join(workspace, "factory/runs/T-001.json");
  mkdirSync(join(workspace, "factory/tickets"), { recursive: true });
  mkdirSync(join(workspace, "factory/runs"), { recursive: true });
  writeFileSync(projectionTwo, "unexpected edit\n");
  const projections = [
    { path: "factory/tickets/T-001.md", content: "ticket projection\n", expectedDigest: null },
    { path: "factory/runs/T-001.json", content: "run projection\n", expectedDigest: null },
  ];
  assert.throws(() => appendUnderWriterLock(directory, { operationId: request.operationId, kind: "complete", recordedAt: request.recordedAt,
    actor: "operator", expectedTailDigest: first.record.digest, payload: { outcome: "applied", evidence: ["x"], events: [event("edit")] } }, lock, projections), /preserved for review/);
  assert.equal(readHistory(directory).at(-1)!.kind, "complete");
  assert.equal(readFileSync(projectionOne, "utf8"), "ticket projection\n");
  assert.equal(readFileSync(projectionTwo, "utf8"), "unexpected edit\n");
  rmSync(projectionTwo);
  const retry = appendUnderWriterLock(directory, request, lock);
  assert.equal(retry.idempotent, true);
  assert.equal(retry.record.kind, "complete");
  assert.equal(retry.operationRecords.length, 2);
  assert.equal(readFileSync(projectionOne, "utf8"), "ticket projection\n");
  assert.equal(readFileSync(projectionTwo, "utf8"), "run projection\n");
  assert.equal(lockCalls, 4);
  const cloneRoot = join(workspace, "clone");
  const cloneHistory = join(cloneRoot, "factory/history/v1");
  mkdirSync(cloneHistory, { recursive: true });
  for (const [index, record] of readHistory(directory).entries()) {
    writeFileSync(join(cloneHistory, `${String(index).padStart(8, "0")}.json`), `${JSON.stringify(record, null, 2)}\n`);
  }
  const clonedRetry = appendUnderWriterLock(cloneHistory, request, lock);
  assert.equal(clonedRetry.idempotent, true);
  assert.equal(readFileSync(join(cloneRoot, "factory/tickets/T-001.md"), "utf8"), "ticket projection\n");
  assert.equal(readFileSync(join(cloneRoot, "factory/runs/T-001.json"), "utf8"), "run projection\n");
});

test("projection paths reject traversal and symlink escapes before taking the writer lock", (context) => {
  const root = mkdtempSync(join(tmpdir(), "factory-history-paths-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "factory/history/v1");
  const outside = join(root, "outside.md");
  mkdirSync(join(root, "factory/specs"), { recursive: true });
  writeFileSync(outside, "keep me\n");
  symlinkSync(outside, join(root, "factory/specs/T-001.md"));
  let lockCalls = 0;
  const lock = <T>(work: () => T): T => { lockCalls += 1; return work(); };
  const request = { operationId: "30000000-0000-4000-8000-000000000001", kind: "complete" as const,
    recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator", expectedTailDigest: `sha256:${"a".repeat(64)}`, payload: {} };
  assert.throws(() => appendUnderWriterLock(directory, request, lock,
    [{ path: "../outside.md", content: "bad", expectedDigest: null }]), /outside the factory projection allowlist/);
  assert.throws(() => appendUnderWriterLock(directory, request, lock,
    [{ path: "factory/specs/T-001.md", content: "bad", expectedDigest: null }]), /symlink/);
  assert.equal(readFileSync(outside, "utf8"), "keep me\n");
  assert.equal(lockCalls, 0);
});

test("killed store processes leave recoverable history at publication and projection boundaries", (context) => {
  const storeUrl = new URL("../../plugins/factory/scripts/history-store.ts", import.meta.url).href;
  for (const boundary of ["before-record", "after-record", "after-projection"]) {
    const root = mkdtempSync(join(tmpdir(), `factory-history-${boundary}-`));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const historyDirectory = join(root, "factory/history/v1");
    mkdirSync(historyDirectory, { recursive: true });
    const snapshot = createRecord({ sequence: 0, previousDigest: null, recordId: "50000000-0000-4000-8000-000000000001",
      operationId: "50000000-0000-4000-8000-000000000002", kind: "snapshot", recordedAt: "2026-12-16T00:00:00.000Z",
      actor: "operator", payload: { tickets: [], events: [] } });
    const operationId = "50000000-0000-4000-8000-000000000003";
    const intent = createRecord({ sequence: 1, previousDigest: snapshot.digest, recordId: "50000000-0000-4000-8000-000000000004",
      operationId, kind: "intent", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator",
      payload: { action: "edit", generation: 1, expectedRevision: "a".repeat(40), expectedState: {}, inputDigests: {},
        plannedEffect: "edit", idempotencyKey: "crash-key", requestDigest: `sha256:${"b".repeat(64)}` } });
    writeFileSync(join(historyDirectory, "00000000.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
    writeFileSync(join(historyDirectory, "00000001.json"), `${JSON.stringify(intent, null, 2)}\n`);
    const request = { operationId, kind: "complete", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator",
      expectedTailDigest: intent.digest, payload: { outcome: "applied", evidence: ["fixture"], events: [event("edit")] },
      projections: [{ path: "factory/tickets/T-001.md", expectedDigest: null,
        contentBase64: Buffer.from("projected\n").toString("base64") }] };
    const requestPath = join(root, "request.json");
    writeFileSync(requestPath, JSON.stringify(request));
    const hookPath = join(root, "kill.mjs");
    writeFileSync(hookPath, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
fs.renameSync = (source, destination) => {
  const target = String(destination);
  const shouldKill = process.env.BOUNDARY === 'before-record'
    ? target.endsWith('/00000002.json')
    : process.env.BOUNDARY === 'after-record'
      ? target.endsWith('/00000002.json')
      : target.endsWith('/factory/tickets/T-001.md');
  if (shouldKill && process.env.BOUNDARY === 'before-record') process.kill(process.pid, 'SIGKILL');
  const result = rename(source, destination);
  if (shouldKill) process.kill(process.pid, 'SIGKILL');
  return result;
};
syncBuiltinESMExports();\n`);
    const harnessPath = join(root, "append.mjs");
    writeFileSync(harnessPath, `import { readFileSync } from 'node:fs';
const { appendUnderWriterLock } = await import(${JSON.stringify(storeUrl)});
const [directory, requestPath] = process.argv.slice(2);
const request = JSON.parse(readFileSync(requestPath, 'utf8'));
appendUnderWriterLock(directory, request, (work) => work(), request.projections.map((item) => ({
  path: item.path, expectedDigest: item.expectedDigest, content: Buffer.from(item.contentBase64, 'base64'),
})));\n`);
    const child = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", hookPath, harnessPath, historyDirectory, requestPath], {
      cwd: root, encoding: "utf8", env: { ...process.env, BOUNDARY: boundary },
    });
    assert.equal(child.signal, "SIGKILL", `${boundary}: ${child.stderr}`);
    if (boundary === "before-record") {
      assert.equal(readdirSync(join(root, "factory/history")).filter((name) => name.endsWith(".tmp")).length, 1);
      assert.deepEqual(readHistory(historyDirectory).map((record) => record.kind), ["snapshot", "intent"]);
      continue;
    }
    const records = readHistory(historyDirectory);
    assert.equal(records.at(-1)!.kind, "complete");
    const retry = appendUnderWriterLock(historyDirectory, { ...request, kind: "intent", expectedTailDigest: snapshot.digest,
      payload: intent.payload }, (work) => work());
    assert.equal(retry.idempotent, true);
    assert.equal(readFileSync(join(root, "factory/tickets/T-001.md"), "utf8"), "projected\n");
  }
});

test("recovery classification cancels only proven local no-effect work", () => {
  const intent = createRecord({ sequence: 1, previousDigest: `sha256:${"a".repeat(64)}`,
    recordId: "40000000-0000-4000-8000-000000000001", operationId: "40000000-0000-4000-8000-000000000002",
    kind: "intent", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator",
    payload: { action: "edit", generation: 1, expectedRevision: "a".repeat(40), expectedState: {}, inputDigests: {}, plannedEffect: "edit" } });
  assert.equal(classifyIntentRecovery(intent, 0, { effectApplied: false, inputsValidated: true }).action, "cancel-no-effect");
  assert.equal(classifyIntentRecovery(intent, 1, { effectApplied: true, inputsValidated: true }).action, "roll-forward");
  assert.equal(classifyIntentRecovery(intent, 0, { effectApplied: null, inputsValidated: false }).action, "blocked");
  const dispatch = createRecord({ sequence: 1, previousDigest: `sha256:${"a".repeat(64)}`,
    recordId: "40000000-0000-4000-8000-000000000003", operationId: "40000000-0000-4000-8000-000000000004",
    kind: "intent", recordedAt: "2026-12-16T00:00:00.000Z", actor: "operator",
    payload: { action: "dispatch", generation: 1, expectedRevision: "a".repeat(40), expectedState: {}, inputDigests: {},
      plannedEffect: "dispatch", attemptId: "attempt-1", budget: {} } });
  assert.equal(classifyIntentRecovery(dispatch, 0, { effectApplied: false, inputsValidated: true }).action, "blocked");
});

test("checkpoint receipt binds Git revision, factory tree and immutable history tail", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const plan = planLegacyMigration(repo.root, "operator", "2026-12-16T00:00:00.000Z");
  writeMigrationGenesis(repo.root, plan.snapshot);
  repo.git("add", "factory/history/v1/00000000.json");
  repo.git("commit", "-qm", "history checkpoint");
  const receipt = createCheckpointReceipt(repo.root);
  verifyCheckpointReceipt(repo.root, receipt);
  assert.equal(receipt.historySequence, 0);
  repo.write("outside.txt", "unreviewed\n");
  assert.throws(() => createCheckpointReceipt(repo.root), /outside the allowlist/);
  rmSync(join(repo.root, "outside.txt"));
  repo.write("factory/kaizen.md", "uncheckpointed projection\n");
  assert.throws(() => createCheckpointReceipt(repo.root), /must be clean before receipt creation/);
});

test("migration dry-run freezes all legacy inputs, preserves v0 histories, and creates no file", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const plan = planLegacyMigration(repo.root, "operator", "2026-12-16T00:00:00.000Z");
  assert.equal(plan.ticketCount, 3);
  assert.equal(plan.runCount, 1);
  assert.equal(plan.snapshot.sequence, 0);
  assert.equal(plan.snapshot.payload.sourceRevision, plan.sourceRevision);
  assert.equal((plan.snapshot.payload.legacyRuns as unknown[]).length, 1);
  verifyLegacyMigrationSource(repo.root, plan);
  assert.throws(() => readHistory(`${repo.root}/factory/history/v1`), /ENOENT/);
  repo.write("factory/tickets/T-002.md", repo.git("show", "HEAD:factory/tickets/T-002.md").replace("Ready work", "Changed after dry run"));
  assert.throws(() => verifyLegacyMigrationSource(repo.root, plan), /migration inputs must be clean/);
});

test("legacy migration inventory retains twelve tickets, three raw runs, nine explicit missing histories and rejection provenance", (context) => {
  const plan = planLegacyMigration(legacyFactoryRepo(context), "operator", "2026-12-09T21:12:36.743Z");
  assert.deepEqual([plan.ticketCount, plan.runCount, plan.specCount], [12, 3, 3]);
  const unknowns = plan.snapshot.payload.unknowns as Array<{ field?: string; ticketId?: string }>;
  assert.equal(unknowns.filter((item) => item.field === "run-history").length, 9);
  const events = plan.snapshot.payload.events as DomainEvent[];
  for (const id of ["T-001", "T-003", "T-004", "T-005"]) {
    const rejection = events.find((event) => event.ticketId === id && event.kind === "transition" && event.data.to === "rejected");
    assert.ok(rejection, `${id} has a Git-derived rejection transition`);
    assert.ok(rejection.provenance.includes("git:05da232997c6c9832a1b9febb2cd0d7a1e8d7b8e"));
  }
  const baseline = plan.snapshot.payload.baselineCensus as { m1: { numerator: number; denominator: number }; m6: { missing: number } };
  assert.deepEqual([baseline.m1.numerator, baseline.m1.denominator], [2, 7]);
  assert.equal(baseline.m6.missing, 7);
  assert.deepEqual(plan.discrepancies, []);
  const statuses = replayTicketStates([plan.snapshot]);
  assert.equal(statuses.size, 12);
  for (const id of ["T-001", "T-003", "T-004", "T-005"]) assert.equal(statuses.get(id), "rejected");
});

test("snapshot restore reproduces every inventoried source byte in a scratch tree", (context) => {
  const plan = planLegacyMigration(legacyFactoryRepo(context), "operator", "2026-12-09T21:12:36.743Z");
  const destination = mkdtempSync(join(tmpdir(), "factory-ledger-restore-"));
  context.after(() => rmSync(destination, { recursive: true, force: true }));
  const restored = restoreSnapshotToScratch(plan.snapshot, destination);
  const inventory = plan.inventory.map(({ path, digest }) => ({ path, digest }));
  assert.deepEqual(restored, inventory);
  for (const item of inventory) assert.ok(readFileSync(join(destination, item.path)).length > 0, item.path);
});

test("a repository with no tickets receives an explicit empty genesis snapshot", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  repo.git("rm", "-r", "factory/tickets", "factory/runs", "factory/specs");
  repo.git("commit", "-qm", "empty factory state");
  const plan = planLegacyMigration(repo.root, "operator", "2026-12-16T00:00:00.000Z");
  assert.equal(plan.ticketCount, 0);
  assert.equal(plan.snapshot.payload.snapshotSource, "empty-genesis");
  assert.deepEqual(plan.snapshot.payload.tickets, []);
  assert.deepEqual(plan.snapshot.payload.events, []);
  assert.deepEqual([plan.snapshot.payload.baselineCensus && (plan.snapshot.payload.baselineCensus as { m1: { numerator: number; denominator: number } }).m1.numerator,
    (plan.snapshot.payload.baselineCensus as { m1: { numerator: number; denominator: number } }).m1.denominator], [0, 0]);
});

test("a written genesis replays once and second import refuses to overwrite it", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const plan = planLegacyMigration(repo.root, "operator", "2026-12-16T00:00:00.000Z");
  const path = writeMigrationGenesis(repo.root, plan.snapshot);
  assert.equal(readHistory(`${repo.root}/factory/history/v1`)[0]!.digest, plan.snapshot.digest);
  assert.deepEqual(readdirSync(join(repo.root, "factory/history/v1")), ["00000000.json"]);
  assert.throws(() => writeMigrationGenesis(repo.root, plan.snapshot), /EEXIST/);
  assert.equal(path.endsWith("00000000.json"), true);
});

test("migrate-ledger requires the frozen dry-run digest, writes sequence zero once, and checks the exact snapshot", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const dryRun = repo.cli(["migrate-ledger", "--dry-run", "--actor", "operator", "--json"]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const plan = JSON.parse(dryRun.stdout).data;
  assert.equal(plan.ticketCount, 3);
  assert.equal(plan.runCount, 1);
  assert.match(plan.sourceDigest, /^sha256:[a-f0-9]{64}$/);
  const resolutions = join(repo.root, "home/resolutions.json");
  repo.write("home/resolutions.json", JSON.stringify({
    "T-001|factory/runs/T-001.json|ticket is merged but raw run has no successful merge event":
      "Characterization fixture omits the historical merge event; v0 run is retained verbatim and no merge permission is imported.",
  }));
  assert.equal(repo.cli(["migrate-ledger", "--write", "--actor", "operator", "--source-digest", `sha256:${"0".repeat(64)}`,
    "--source-revision", plan.sourceRevision]).status, 3);
  const written = repo.cli(["migrate-ledger", "--write", "--actor", "operator", "--source-digest", plan.sourceDigest,
    "--source-revision", plan.sourceRevision, "--resolution-file", resolutions]);
  assert.equal(written.status, 0, written.stderr);
  assert.match(written.stdout, /"mode": "write"/);
  assert.equal(readHistory(`${repo.root}/factory/history/v1`).length, 1);
  const check = repo.cli(["migrate-ledger", "--check", "--resolution-file", resolutions]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /"mode": "check"/);
});
