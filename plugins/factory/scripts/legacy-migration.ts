import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseTicket, validateDependencies } from "./tickets.ts";
import { createRecord, readHistory, replayTicketStates, type DomainEvent, type HistoryRecord } from "./history.ts";
import { census, type CensusInputRow, type CensusRunEvent, type CostClassification } from "./census.ts";

export interface MigrationPlan {
  sourceRevision: string;
  sourceDigest: string;
  inventory: Array<{ path: string; digest: string; bytes: number }>;
  ticketCount: number;
  runCount: number;
  specCount: number;
  discrepancies: Array<{ id: string; source: string; issue: string }>;
  snapshot: HistoryRecord;
  unresolved?: string[];
}

export type DiscrepancyResolutions = Record<string, string>;

export function discrepancyKey(item: MigrationPlan["discrepancies"][number]): string {
  return `${item.id}|${item.source}|${item.issue}`;
}

export function withDiscrepancyResolutions(plan: MigrationPlan, resolutions: DiscrepancyResolutions): MigrationPlan {
  const unresolved: string[] = [];
  const discrepancies = plan.discrepancies.map((item) => {
    const resolution = resolutions[discrepancyKey(item)];
    if (typeof resolution !== "string" || !resolution.trim()) unresolved.push(discrepancyKey(item));
    return { ...item, ...(resolution?.trim() ? { resolution: resolution.trim() } : {}) };
  });
  for (const key of Object.keys(resolutions)) {
    if (!plan.discrepancies.some((item) => discrepancyKey(item) === key)) throw new Error(`resolution does not match a current discrepancy: ${key}`);
  }
  const payload = { ...plan.snapshot.payload, discrepancies };
  const { digest: _digest, schemaVersion: _schemaVersion, ...recordInput } = plan.snapshot;
  const snapshot = createRecord({ ...recordInput, payload });
  return { ...plan, discrepancies, snapshot, unresolved };
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function sha(bytes: Uint8Array): string { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }

function syncDirectory(path: string): void {
  const descriptor = openSync(path, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function ensureDurableDirectory(path: string): void {
  const missing: string[] = [];
  for (let current = resolve(path); !existsSync(current); current = dirname(current)) missing.push(current);
  for (const directory of missing.reverse()) {
    mkdirSync(directory);
    syncDirectory(directory);
    syncDirectory(dirname(directory));
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
}

function files(root: string, directory: string, extension: string): string[] {
  const absolute = join(root, directory);
  return existsSync(absolute) ? readdirSync(absolute, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => join(absolute, entry.name)).sort() : [];
}

function gitPathExists(root: string, commit: string, path: string): boolean {
  // ls-tree prints nothing for a path the commit lacks and fails only for an unusable commit; that failure must
  // surface instead of reading as a deleted ticket.
  return git(root, "ls-tree", "-z", "--name-only", commit, "--", path).length > 0;
}

function historyEvents(root: string, ticketPath: string, id: string, current: ReturnType<typeof parseTicket>, recordedAt: string): {
  events: DomainEvent[]; unknowns: unknown[]; intakeAt: string | null; statusAt: string | null; outcomeAt: string | null; started: boolean;
} {
  // --reverse would drop every commit before a rename under --follow, so the order is reversed here.
  const lines = git(root, "log", "--follow", "--name-only", "--format=%H%x09%aI", "--", ticketPath).split("\n").filter(Boolean);
  const entries: Array<{ commit: string; at: string; path: string }> = [];
  for (const line of lines) {
    if (!line.includes("\t")) {
      const last = entries.at(-1);
      if (!last) throw new Error(`${ticketPath}: malformed Git history`);
      last.path = line;
      continue;
    }
    const [commit, at] = line.split("\t");
    if (!commit || !at || !Number.isFinite(Date.parse(at))) throw new Error(`${ticketPath}: malformed Git history`);
    entries.push({ commit, at: new Date(at).toISOString(), path: ticketPath });
  }
  const rows = entries.reverse().flatMap((entry) => {
    if (!gitPathExists(root, entry.commit, entry.path)) return [];
    const raw = git(root, "show", `${entry.commit}:${entry.path}`);
    return [{ commit: entry.commit, at: entry.at, path: entry.path, ticket: parseTicket(raw, entry.path), raw }];
  });
  const events: DomainEvent[] = [];
  const unknowns: unknown[] = [];
  if (!rows.length) return { events, unknowns: [{ ticketId: id, field: "git-history", reason: "ticket has no portable Git history" }],
    intakeAt: null, statusAt: null, outcomeAt: null, started: false };
  let statusAt = rows[0]!.at;
  let outcomeAt: string | null = null;
  let started = false;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    started = ["building", "reviewing", "approved", "needs-human", "merged", "rejected"].includes(row.ticket.status);
    if (index === 0) {
      events.push({ eventVersion: 1, kind: "intake", ticketId: id, occurredAt: row.at, recordedAt,
        provenance: [`git:${row.commit}`, `path:${row.path}`],
        data: { title: row.ticket.title, type: row.ticket.type, priority: row.ticket.priority, source: "legacy-git-history",
          initialStatus: row.ticket.status, ticketDigest: sha(Buffer.from(row.raw)) } });
    } else {
      const prior = rows[index - 1]!;
      if (row.ticket.status !== prior.ticket.status) {
        statusAt = row.at;
        outcomeAt = ["merged", "rejected"].includes(row.ticket.status) ? row.at : null;
        const author = git(root, "show", "-s", "--format=%an <%ae>", row.commit);
        events.push({ eventVersion: 1, kind: "transition", ticketId: id, occurredAt: row.at, recordedAt,
          provenance: [`git:${row.commit}`, `path:${row.path}`],
          data: { from: prior.ticket.status, to: row.ticket.status, actor: author || "unknown",
            reason: "status changed in legacy ticket projection; original stage evidence retained in archived run record", evidence: [`git:${row.commit}`] } });
      }
    }
  }
  if (!current) unknowns.push({ ticketId: id, reason: "could not resolve current ticket" });
  return { events, unknowns, intakeAt: rows[0]!.at, statusAt, outcomeAt, started };
}

function portableOmissions(run: Record<string, unknown>): Array<{ field: string; rawPath: string; omitted: true; reason: string }> {
  if (!Array.isArray(run.events)) return [];
  return run.events.flatMap((event, index) => {
    if (!event || typeof event !== "object") return [];
    const worktree = (event as Record<string, unknown>).worktree;
    if (typeof worktree !== "string" || !worktree.startsWith("/")) return [];
    return [{ field: `events[${index}].worktree`, rawPath: worktree, omitted: true as const,
      reason: "legacy absolute worktree path is host-specific and retained only in archived source evidence" }];
  });
}

function parseLegacyRun(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function legacyEvents(run: Record<string, unknown>, asOf: number): CensusRunEvent[] {
  if (!Array.isArray(run.events)) return [];
  return run.events.filter((event) => event && typeof event === "object" && typeof (event as Record<string, unknown>).stage === "string")
    .map((event) => event as Record<string, unknown>)
    .filter((event) => typeof event.at === "string" && Date.parse(event.at) <= asOf)
    .map((event) => ({ stage: event.stage as string, at: event.at as string,
      ...(typeof event.to === "string" ? { to: event.to } : {}),
      ...(typeof event.result === "string" ? { result: event.result } : {}),
      ...(typeof event.verdict === "string" ? { verdict: event.verdict } : {}) }));
}

function sourceInventory(root: string): MigrationPlan["inventory"] {
  const paths = [...files(root, "factory/tickets", ".md"), ...files(root, "factory/runs", ".json"),
    ...files(root, "factory/specs", ".md"), join(root, "factory/kaizen.md")].filter((path) => existsSync(path)).sort();
  return paths.map((path) => {
    const bytes = readFileSync(path);
    return { path: relative(root, path).split("\\").join("/"), digest: sha(bytes), bytes: bytes.length };
  });
}

export function planLegacyMigration(root: string, actor: string, recordedAt = new Date().toISOString(), sourceRevisionOverride?: string): MigrationPlan {
  if (!actor.trim()) throw new Error("migration actor is required");
  const sourceRevision = sourceRevisionOverride ?? git(root, "rev-parse", "HEAD");
  const dirtySources = git(root, "status", "--porcelain=v1", "--untracked-files=all", "--",
    "factory/tickets", "factory/runs", "factory/specs", "factory/kaizen.md");
  if (dirtySources) throw new Error(`migration inputs must be clean at ${sourceRevision}; reconcile: ${dirtySources.split("\n").join(", ")}`);
  const inventory = sourceInventory(root);
  const tickets = files(root, "factory/tickets", ".md").map((file) => {
    const bytes = readFileSync(file);
    const raw = bytes.toString("utf8");
    if (!Buffer.from(raw).equals(bytes)) throw new Error(`${relative(root, file)}: ticket is not valid UTF-8`);
    const ticket = parseTicket(raw, file);
    return { ticket, raw, digest: sha(bytes), revision: git(root, "hash-object", file) };
  });
  validateDependencies(new Map(tickets.map(({ ticket }) => [ticket.id, ticket])));
  const discrepancies: MigrationPlan["discrepancies"] = [];
  const events: DomainEvent[] = [];
  const unknowns: unknown[] = [];
  const ticketSources = [];
  const legacyRuns = [];
  const specs = [];
  const censusRows: CensusInputRow[] = [];
  for (const item of tickets) {
    const path = relative(root, item.ticket.file).split("\\").join("/");
    const trail = historyEvents(root, path, item.ticket.id, item.ticket, recordedAt);
    events.push(...trail.events);
    unknowns.push(...trail.unknowns);
    ticketSources.push({ id: item.ticket.id, title: item.ticket.title, status: item.ticket.status, type: item.ticket.type,
      priority: item.ticket.priority, raw: item.raw, rawDigest: item.digest, currentBlob: item.revision,
      importedOutcomesHaveNoMergePermission: true });
    const runPath = join(root, "factory/runs", `${item.ticket.id}.json`);
    let runEvents: CensusRunEvent[] = [];
    if (existsSync(runPath)) {
      const bytes = readFileSync(runPath);
      const run = parseLegacyRun(bytes.toString("utf8"));
      if (!run) {
        discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: "run JSON is invalid" });
      } else {
        if (run.ticket !== item.ticket.id) discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: `run ticket is ${String(run.ticket)}` });
        if (run.outcome && run.outcome !== item.ticket.status) discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: `run outcome ${String(run.outcome)} conflicts with ticket status ${item.ticket.status}` });
        runEvents = legacyEvents(run, Date.parse(recordedAt));
        const rawEvents = Array.isArray(run.events) ? run.events : [];
        if (rawEvents.some((event) => !event || typeof event !== "object" || typeof (event as Record<string, unknown>).stage !== "string")) {
          discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: "run contains malformed events" });
        }
        legacyRuns.push({ id: item.ticket.id, sourcePath: relative(root, runPath).split("\\").join("/"), digest: sha(bytes), raw: bytes.toString("utf8"),
          portableOmissions: portableOmissions(run), note: "archived source evidence; not an active history writer" });
        if (item.ticket.status === "merged" && !rawEvents.some((event) => event && typeof event === "object" &&
          (event as Record<string, unknown>).stage === "merge" && (event as Record<string, unknown>).result === "merged")) {
          discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: "ticket is merged but raw run has no successful merge event" });
        }
        const final = rawEvents.at(-1) as Record<string, unknown> | undefined;
        if (final?.stage === "needs-human" && item.ticket.status !== "needs-human") {
          discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: `last run event is needs-human but ticket status is ${item.ticket.status}` });
        }
        if (final?.stage === "merge" && final.result === "merged" && item.ticket.status !== "merged") {
          discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: `last run event is merged but ticket status is ${item.ticket.status}` });
        }
        if (typeof run.finishedAt === "string" && typeof final?.at === "string" && Date.parse(run.finishedAt) < Date.parse(final.at)) {
          discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: "run finishedAt precedes its last event" });
        }
        const mergeEvents = rawEvents.filter((event) => event && typeof event === "object" &&
          (event as Record<string, unknown>).stage === "merge" && (event as Record<string, unknown>).result === "merged") as Array<Record<string, unknown>>;
        for (const merge of mergeEvents) {
          const short = merge.commit;
          if (typeof short !== "string" || !/^[a-f0-9]{7,40}$/i.test(short)) {
            discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: "successful merge event has no usable Git commit reference" });
            continue;
          }
          try {
            const full = git(root, "rev-parse", "--verify", `${short}^{commit}`);
            git(root, "merge-base", "--is-ancestor", full, sourceRevision);
          } catch {
            discrepancies.push({ id: item.ticket.id, source: relative(root, runPath), issue: `merge commit ${short} is missing or not in source revision history` });
          }
        }
      }
    } else unknowns.push({ ticketId: item.ticket.id, source: `factory/runs/${item.ticket.id}.json`,
      field: "run-history", reason: "no legacy run exists; no session, attempt, timing, approval or cost was synthesized" });
    const specPath = join(root, "factory/specs", `${item.ticket.id}.md`);
    if (existsSync(specPath)) {
      const bytes = readFileSync(specPath);
      specs.push({ id: item.ticket.id, sourcePath: relative(root, specPath).split("\\").join("/"), digest: sha(bytes), raw: bytes.toString("utf8") });
    }
    const statusEvent = runEvents.findLast((event) => ["status", "needs-human"].includes(event.stage) && event.to === item.ticket.status);
    const rejectEvent = item.ticket.status === "rejected"
      ? runEvents.findLast((event) => ["status", "needs-human"].includes(event.stage) && event.to === "rejected")?.at ?? null : null;
    const outcomeAt = item.ticket.status === "merged"
      ? runEvents.findLast((event) => event.stage === "merge" && event.result === "merged")?.at ?? trail.outcomeAt
      : item.ticket.status === "rejected" ? rejectEvent ?? trail.outcomeAt : trail.outcomeAt;
    let cost: CostClassification = { kind: "missing" };
    const costPath = join(root, "factory/runs", `${item.ticket.id}.claude.json`);
    if (existsSync(costPath)) {
      try {
        const rawCost = (JSON.parse(readFileSync(costPath, "utf8")) as { total_cost_usd?: unknown }).total_cost_usd;
        cost = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
          ? { kind: "known", usd: rawCost } : { kind: "invalid", raw: rawCost };
      } catch { cost = { kind: "invalid", raw: "unreadable cost record" }; }
    }
    censusRows.push({ id: item.ticket.id, status: item.ticket.status, intakeAt: trail.intakeAt,
      statusAt: statusEvent?.at ?? trail.statusAt, outcomeAt, historyConfidence: trail.intakeAt ? "known" : "unknown",
      currentStatusHasStarted: trail.started, events: runEvents, cost });
  }
  const ticketIds = new Set(tickets.map(({ ticket }) => ticket.id));
  for (const path of [...files(root, "factory/runs", ".json"), ...files(root, "factory/specs", ".md")]) {
    const id = path.slice(path.lastIndexOf("/") + 1).replace(/\.(?:json|md)$/, "");
    if (!ticketIds.has(id)) discrepancies.push({ id, source: relative(root, path), issue: "run or spec has no corresponding ticket" });
  }
  const kaizenPath = join(root, "factory/kaizen.md");
  const kaizen = existsSync(kaizenPath) ? readFileSync(kaizenPath, "utf8") : null;
  if (kaizen === null) unknowns.push({ source: "factory/kaizen.md", reason: "legacy kaizen file is absent" });
  const sourceDigest = sha(Buffer.from(canonical(inventory)));
  const sourceArchive = inventory.map((entry) => ({ ...entry,
    contentBase64: readFileSync(join(root, entry.path)).toString("base64") }));
  const baselineCensus = census(censusRows, recordedAt);
  const snapshot = createRecord({ sequence: 0, previousDigest: null, recordId: randomUUID(), operationId: randomUUID(), kind: "snapshot",
    recordedAt, actor, payload: { snapshotVersion: 1, snapshotSource: tickets.length === 0 ? "empty-genesis" : "legacy-import",
      sourceRevision, sourceDigest, inventory, resolvedBaseline: { ticketCount: tickets.length },
      tickets: ticketSources, specs, legacyRuns, sourceArchive,
      kaizen: kaizen === null ? { digest: null, raw: null } : { digest: sha(Buffer.from(kaizen)), raw: kaizen }, events, unknowns, discrepancies, baselineCensus,
      legacyStageMappings: { status: "transition event from/to", "needs-human": "transition to needs-human; records human-wait entry without granting approval",
        build: "archived raw event; attempt/session lineage is unknown unless separately evidenced", approve: "archived raw event; imported value grants no current approval" },
      mergePermission: "none-imported-outcomes-authorize-current-merge" } });
  return { sourceRevision, sourceDigest, inventory, ticketCount: tickets.length, runCount: legacyRuns.length, specCount: specs.length,
    discrepancies, snapshot };
}

export function verifyLegacyMigrationSource(root: string, expected: MigrationPlan): void {
  const current = planLegacyMigration(root, expected.snapshot.actor as string, expected.snapshot.recordedAt);
  if (current.sourceRevision !== expected.sourceRevision) throw new Error("migration source revision changed after dry-run; rerun migrate-ledger --dry-run");
  if (current.sourceDigest !== expected.sourceDigest) throw new Error("migration source changed after dry-run; rerun migrate-ledger --dry-run");
}

export function checkMigratedLedger(root: string, expected: MigrationPlan): HistoryRecord[] {
  const history = readHistory(join(root, "factory/history/v1"));
  replayTicketStates(history);
  const genesis = history[0]!;
  if (genesis.payload.sourceDigest !== expected.sourceDigest) throw new Error("history genesis differs from the current v0 inventory");
  if (canonical(genesis.payload) !== canonical(expected.snapshot.payload) || genesis.actor !== expected.snapshot.actor ||
    genesis.recordedAt !== expected.snapshot.recordedAt) {
    throw new Error("history genesis differs from the reconstructed frozen migration plan");
  }
  return history;
}

export function writeMigrationGenesis(root: string, record: HistoryRecord): string {
  const directory = join(root, "factory/history/v1");
  ensureDurableDirectory(directory);
  const path = join(directory, "00000000.json");
  const temporary = join(directory, `.00000000.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    const file = openSync(temporary, "r+");
    try { fsyncSync(file); } finally { closeSync(file); }
    linkSync(temporary, path);
    unlinkSync(temporary);
    syncDirectory(dirname(path));
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* The link may have published the immutable record. */ }
    throw error;
  }
  return path;
}

export function restoreSnapshotToScratch(record: HistoryRecord, directory: string): Array<{ path: string; digest: string }> {
  if (record.kind !== "snapshot" || !Array.isArray(record.payload.sourceArchive)) throw new Error("record is not a restorable legacy snapshot");
  const restored: Array<{ path: string; digest: string }> = [];
  for (const entry of record.payload.sourceArchive as Array<{ path: string; digest: string; contentBase64: string }>) {
    if (typeof entry.path !== "string" || entry.path.startsWith("/") || entry.path.split("/").some((part) => !part || part === "." || part === "..") ||
      !["factory/tickets/", "factory/runs/", "factory/specs/"].some((prefix) => entry.path.startsWith(prefix)) && entry.path !== "factory/kaizen.md") {
      throw new Error(`unsafe archived source path: ${String(entry.path)}`);
    }
    const bytes = Buffer.from(entry.contentBase64, "base64");
    if (sha(bytes) !== entry.digest) throw new Error(`archived source digest mismatch: ${entry.path}`);
    const path = join(directory, entry.path);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, bytes, { flag: "wx" });
    restored.push({ path: entry.path, digest: entry.digest });
  }
  return restored;
}
