// The factory's deterministic half. Agents decide; this script records,
// selects, and merges, so those steps behave the same on every run.
//
//   factory <command> [args]        (inside Claude Code, from the plugin's bin/)
//   node scripts/cli.ts <command>   (anywhere else; run it from your repository)
//
// Commands
//   config                          show the effective coordinator policy and digest
//   preflight                       check the main checkout is ready to run the line
//   board                           show every ticket grouped by status
//   next [n]                        JSON list of up to n tickets ready to start
//   show <id>                       print a ticket, its spec, and its run record
//   set <id> <status> [note]        move a ticket to a new status
//   human-approve <id> <branch> <reason> record explicit approval of an escalation
//   add --title <t> [--body <b>] [--body-file <f>] [--source <s>] [--type <t>]
//   log <id> <stage> [json]         append an event to the ticket's run record
//   escalation-check <branch>       hard rules the approver must respect (JSON)
//   merge <id> <branch>             merge one approved branch (the merge queue)
//   commit-ledger [message]         commit changes under factory/
//   report                          yield, rework and escalation numbers
//
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { FactoryError, gitEnv, loadPolicy, reconciliation, resolveContext, type Policy } from "./policy.ts";
import { advanceOperationRevisionUnderLock, coordinatorPaths, readActiveOperation, readRegistration, registerCoordinator, reserveOperation,
  handoffOperation, recoverOperation, registerOperationChild, requestCancellation, resumeOperation,
  unregisterOperationChild, updateOperation, validateCoordinator,
  withWriterLock } from "./coordinator.ts";
import { inspectChanges } from "./git-changes.ts";
import { census, type CensusInputRow, type CostClassification, type CensusRunEvent } from "./census.ts";
import { parseLogEvent } from "./log-events.ts";
import {
  STATUSES, TicketError, createTicket, isStatus, parseTicket, pathWarnings, replaceTicketStatus, validateDependencies,
  type Status, type Ticket,
} from "./tickets.ts";

let ROOT: string;
let TICKETS: string;
let SPECS: string;
let RUNS: string;
let config: Policy;
let context: ReturnType<typeof resolveContext>;
let effective: ReturnType<typeof loadPolicy>;
let pending: string[];
let jsonOutput = false;
let dryRun = false;
const warnings: string[] = [];

const TERMINAL: Status[] = ["merged", "rejected"];
const READS = ["config", "preflight", "board", "next", "show", "escalation-check", "report", "coordinator-status"];
const WRITES = ["set", "add", "log", "human-approve", "merge", "commit-ledger", "coordinator-register",
  "operation-begin", "operation-handoff", "operation-resume", "operation-cancel", "operation-finish",
  "operation-recover", "operation-child-register", "operation-child-unregister"];

interface RunEvent {
  at: string;
  stage: string;
  [key: string]: unknown;
}

interface RunRecord {
  ticket: string;
  title: string;
  startedAt: string;
  finishedAt?: string;
  outcome?: string;
  events: RunEvent[];
}

// ---------- tickets ----------

function saveStatus(ticket: Ticket, status: Status): void {
  writeFileSync(ticket.file, replaceTicketStatus(ticket, status));
  ticket.status = status;
}

function allTickets(): Map<string, Ticket> {
  const tickets = new Map<string, Ticket>();
  if (!existsSync(TICKETS)) return tickets;
  for (const entry of readdirSync(TICKETS, { withFileTypes: true })
    .filter(({ name }) => name.endsWith(".md"))
    .sort((first, second) => first.name.localeCompare(second.name))) {
    if (!entry.isFile()) throw new TicketError(`${entry.name}: ticket must be a regular file`);
    const file = join(TICKETS, entry.name);
    const bytes = readFileSync(file);
    const raw = bytes.toString("utf8");
    if (!bytes.equals(Buffer.from(raw))) throw new TicketError(`${entry.name}: invalid UTF-8`);
    const ticket = parseTicket(raw, file);
    tickets.set(ticket.id, ticket);
  }
  validateDependencies(tickets);
  return tickets;
}

function getTicket(id: string): Ticket {
  const t = allTickets().get(id);
  if (!t) fail(`unknown ticket ${id}`);
  return t;
}

function blockedReason(ticket: Ticket, tickets: Map<string, Ticket>): string {
  return ticket.depends_on.map((id) => tickets.get(id)!).filter(({ status }) => status !== "merged")
    .map(({ id, status }) => `${id} (${status})`).join(", ");
}

// ---------- run records ----------

function runPath(id: string): string {
  return join(RUNS, `${id}.json`);
}

function readRun(t: Ticket): RunRecord {
  const p = runPath(t.id);
  if (existsSync(p)) {
    const run = JSON.parse(readFileSync(p, "utf8")) as RunRecord | null;
    if (!Array.isArray(run?.events)) fail(`${p} has no event list`);
    return run;
  }
  return { ticket: t.id, title: t.title, startedAt: now(), events: [] };
}

function appendEvent(t: Ticket, stage: string, data: Record<string, unknown>, run = readRun(t)): void {
  run.events.push({ ...data, at: now(), stage });
  if (TERMINAL.includes(t.status) || stage === "needs-human") {
    run.outcome = t.status === "merged" || t.status === "rejected" ? t.status : "needs-human";
    run.finishedAt = now();
  }
  mkdirSync(RUNS, { recursive: true });
  writeFileSync(runPath(t.id), `${JSON.stringify(run, null, 2)}\n`);
}

// ---------- git helpers ----------

function git(args: string[], opts: { allowFail?: boolean } = {}): { ok: boolean; out: string } {
  try {
    const out = execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...gitEnv, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    });
    return { ok: true, out: out.trimEnd() };
  } catch (err) {
    if (isCancellation(err)) throw err;
    if (!opts.allowFail) throw err;
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}`.trim() };
  }
}

function dirtyOutsideFactory(): string[] {
  const lines = git(["status", "--porcelain"]).out.split("\n").filter(Boolean);
  return lines.map((l) => l.slice(3)).filter((p) => !p.startsWith("factory/"));
}

function warnAboutTicketPaths(tickets: Iterable<Ticket>): void {
  const tracked = new Set(git(["ls-files", "-z", "--cached"]).out.split("\0").filter(Boolean));
  for (const ticket of tickets) {
    for (const warning of pathWarnings(ticket, tracked)) warn(warning);
  }
}

function commitLedger(message: string): boolean {
  git(["add", "factory"]);
  const staged = git(["diff", "--cached", "--quiet"], { allowFail: true });
  if (staged.ok) return false;
  git(["commit", "-m", message, "--no-verify"]);
  return true;
}

// ---------- commands ----------

function preflight(): void {
  const problems: string[] = [];
  if (context.checkoutRoot !== ROOT) problems.push(`run preflight from the coordinator checkout at ${ROOT}`);
  const branch = git(["branch", "--show-current"]).out;
  if (branch !== config.defaultBranch) problems.push(`main checkout is on '${branch}', expected '${config.defaultBranch}'`);
  const dirty = dirtyOutsideFactory();
  if (dirty.length) problems.push(`uncommitted changes outside factory/: ${dirty.join(", ")}`);
  if (existsSync(join(ROOT, "package.json")) && !existsSync(join(ROOT, "node_modules")))
    problems.push(`dependencies missing, run: ${config.commands.setup}`);
  const ignore = existsSync(join(ROOT, ".gitignore")) ? readFileSync(join(ROOT, ".gitignore"), "utf8") : "";
  if (!ignore.includes(".claude/worktrees")) problems.push("add .claude/worktrees/ to .gitignore");
  if (pending.length) problems.push(`pending reconciliation: ${pending.join(", ")}`);
  try {
    warnAboutTicketPaths(allTickets().values());
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    problems.push(error.message);
  }
  if (problems.length) {
    for (const problem of problems) console.error(`factory: ${problem}`);
    output({ ok: false, problems, pendingReconciliation: pending, policyDigest: effective.digest });
    process.exitCode = 4;
    return;
  }
  output({ ok: true, branch, maxParallel: config.maxParallel, maxRounds: config.maxRounds,
    pendingReconciliation: pending, policyDigest: effective.digest });
}

function board(): void {
  const tickets = allTickets();
  const groups = STATUSES.map((status) => ({ status, tickets: [...tickets.values()]
    .filter((ticket) => ticket.status === status)
    .map(({ id, title }) => ({ id, title, blocked: status === "ready" ? blockedReason(tickets.get(id)!, tickets) || null : null })) }));
  if (jsonOutput) return output(groups);
  for (const { status, tickets: group } of groups) {
    if (!group.length) continue;
    console.log(`\n${status.toUpperCase()} (${group.length})`);
    for (const { id, title, blocked } of group) {
      console.log(`  ${id}  ${title}${blocked ? ` [blocked by ${blocked}]` : ""}`);
    }
  }
  console.log("");
}

function next(n: number): void {
  const tickets = allTickets();
  const blocked: { id: string; reason: string }[] = [];
  const ready = [...tickets.values()]
    .filter((t) => {
      if (t.status !== "ready") return false;
      const reason = blockedReason(t, tickets);
      if (!reason) return true;
      blocked.push({ id: t.id, reason });
      warn(`${t.id} blocked by ${reason}`);
      return false;
    })
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
    .slice(0, n)
    .map(({ id, title, type, priority, file }) => ({ id, title, type, priority, file: relative(ROOT, file) }));
  output(jsonOutput ? { ready, blocked } : ready);
}

function show(id: string): void {
  const { raw, file, ...ticket } = getTicket(id);
  const specFile = join(SPECS, `${id}.md`);
  const spec = existsSync(specFile) ? readFileSync(specFile, "utf8") : null;
  const run = existsSync(runPath(id)) ? readFileSync(runPath(id), "utf8") : null;
  if (jsonOutput) return output({ ticket: { ...ticket, file: relative(ROOT, file) }, markdown: raw, spec,
    run: run === null ? null : JSON.parse(run) });
  console.log(raw);
  if (spec !== null) console.log(`\n----- spec -----\n${spec}`);
  if (run !== null) console.log(`\n----- run -----\n${run}`);
}

function setStatus(id: string, status: string, note?: string): void {
  if (!isStatus(status)) usage(`status must be one of ${STATUSES.join(", ")}`);
  const t = getTicket(id);
  const from = t.status;
  const run = readRun(t);
  if (dryRun) return preview("set", { id, from, to: status, note: note ?? null });
  saveStatus(t, status);
  appendEvent(t, status === "needs-human" ? "needs-human" : "status", { from, to: status, ...(note ? { note } : {}) }, run);
  console.log(`${id}: ${from} -> ${status}`);
}

const addOptions = {
  title: { type: "string" }, body: { type: "string" }, "body-file": { type: "string" }, source: { type: "string" },
  type: { type: "string" }, priority: { type: "string" }, "depends-on": { type: "string", multiple: true },
  fixes: { type: "string", multiple: true }, "new-file": { type: "string", multiple: true },
} as const;

type AddValues = Partial<Record<"title" | "body" | "body-file" | "source" | "type" | "priority", string>>
  & Partial<Record<"depends-on" | "fixes" | "new-file", string[]>>;

function add(values: AddValues): void {
  if (!values.title) usage("add needs --title");
  if (values.body !== undefined && values["body-file"] !== undefined) usage("provide --body or --body-file, not both");
  const tickets = allTickets();
  let highestId = 0n;
  for (const existingId of tickets.keys()) {
    const number = BigInt(existingId.slice(2));
    if (number > highestId) highestId = number;
  }
  const id = `T-${String(highestId + 1n).padStart(3, "0")}`;
  const body = values["body-file"] ? readFileSync(values["body-file"], "utf8") : (values.body ?? "");
  let ticket: Ticket;
  try {
    ticket = createTicket(join(TICKETS, `${id}.md`), {
      id, title: values.title, type: values.type ?? "feature", priority: values.priority ?? "3", body,
      dependencies: values["depends-on"] ?? [], fixes: values.fixes ?? [], newFiles: values["new-file"] ?? [],
      source: values.source ?? "manual",
    });
    tickets.set(id, ticket);
    validateDependencies(tickets);
  } catch (error) {
    if (error instanceof TicketError) usage(error.message);
    throw error;
  }
  warnAboutTicketPaths([ticket]);
  if (dryRun) return preview("add", { id, file: relative(ROOT, ticket.file) });
  mkdirSync(TICKETS, { recursive: true });
  writeFileSync(ticket.file, ticket.raw, { flag: "wx" });
  console.log(id);
}

function log(id: string, stage: string, json?: string): void {
  let data: Record<string, unknown>;
  try {
    data = parseLogEvent(stage, json);
  } catch (error) {
    usage((error as Error).message);
  }
  const ticket = getTicket(id);
  const run = readRun(ticket);
  if (dryRun) return preview("log", { id, stage, payload: data });
  appendEvent(ticket, stage, data, run);
  console.log(`${id}: logged ${stage}`);
}

function escalationCheck(branch: string): void {
  if (branch.startsWith("-")) usage("escalation-check expects a branch or commit");
  const base = config.defaultBranch;
  const inspection = inspectChanges(ROOT, base, branch, config);
  if (!inspection.ok && inspection.error.code === "CANCELLED") {
    const cancelled = Object.assign(new Error("Git inspection was interrupted"), { signal: "SIGINT" });
    throw cancelled;
  }
  output({ branch, base, policyDigest: effective.digest, ...inspection });
}

function humanApprove(id: string, branch: string, reason: string): void {
  if (branch.startsWith("-")) usage("human-approve expects a branch or commit");
  if (!reason.trim()) usage("human-approve requires a reason");
  const ticket = getTicket(id);
  if (ticket.status !== "needs-human" && ticket.status !== "approved") {
    fail(`human-approve requires ${id} to be needs-human or have a stale approval`);
  }
  const candidate = git(["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`]).out;
  const base = git(["rev-parse", "--verify", "--end-of-options", `${config.defaultBranch}^{commit}`]).out;
  const inspection = inspectChanges(ROOT, base, candidate, config);
  if (!inspection.ok) {
    if (inspection.error.code === "CANCELLED") {
      const cancelled = Object.assign(new Error("Git inspection was interrupted"), { signal: "SIGINT" });
      throw cancelled;
    }
    fail(`human approval policy inspection failed: ${inspection.error.message}`);
  }
  const previousApproval = readRun(ticket).events.findLast((event) => event.stage === "human-approval");
  if (ticket.status === "approved" && previousApproval?.candidate === candidate
    && previousApproval.base === base && previousApproval.policyDigest === effective.digest) {
    fail(`${id} already has a current human approval`);
  }
  const run = readRun(ticket);
  if (dryRun) return preview("human-approve", { id, branch, candidate, reason, policyDigest: effective.digest,
    mustEscalate: inspection.mustEscalate });
  saveStatus(ticket, "approved");
  appendEvent(ticket, "human-approval", { branch, base, candidate, policyDigest: effective.digest, reason: reason.trim() }, run);
  console.log(`${id}: explicitly approved by human`);
}

function merge(id: string, branch: string,
  token?: { "operation-id"?: string; generation?: string; revision?: string }): void {
  if (branch.startsWith("-")) usage("merge expects a branch or commit");
  const t = getTicket(id);
  const candidate = git(["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`]).out;
  const base = git(["rev-parse", "--verify", "--end-of-options", `${config.defaultBranch}^{commit}`]).out;
  const inspection = inspectChanges(ROOT, base, candidate, config);
  if (!inspection.ok && inspection.error.code === "CANCELLED") {
    const cancelled = Object.assign(new Error("Git inspection was interrupted"), { signal: "SIGINT" });
    throw cancelled;
  }
  if (!inspection.ok) fail(`merge policy inspection failed closed: ${inspection.error.message}`);
  if (dryRun) return preview("merge", { id, branch, candidate, base: git(["rev-parse", "HEAD"]).out,
    policyDigest: effective.digest, inspection });
  if (inspection.mustEscalate && t.status !== "approved") {
    fail(`merge requires human approval: ${inspection.reasons.join("; ")}`);
  }
  if (t.status !== "approved") fail(`merge requires ${id} to be approved`);
  if (inspection.mustEscalate) {
    const approval = readRun(t).events.findLast((event) => event.stage === "human-approval");
    if (approval?.base !== base || approval?.candidate !== candidate || approval?.policyDigest !== effective.digest) {
      fail(`merge requires current human approval for ${branch}: ${inspection.reasons.join("; ")}`);
    }
  }
  const current = git(["branch", "--show-current"]).out;
  if (current !== config.defaultBranch) fail(`merge must run on ${config.defaultBranch}, not ${current}`);
  const fence = { checkout: ROOT, expectedBranch: config.defaultBranch };
  const existing = readActiveOperation(context.commonDir);
  if (existing && (existing.operationId !== token?.["operation-id"] || existing.generation !== Number(token?.generation)
    || existing.expectedRevision !== token?.revision || git(["rev-parse", "HEAD"]).out !== token.revision)) {
    throw new FactoryError(`coordinator busy with operation ${existing.operationId}; matching operation identity and revision are required`, 3);
  }
  let operation = existing
    ? updateOperation(context.commonDir, existing.operationId, existing.generation, existing.expectedRevision,
      (active) => active, fence)!
    : reserveOperation(context.commonDir, context.sourceRevision, fence);
  const operationToken = () => ({ "operation-id": operation.operationId, generation: String(operation.generation), revision: operation.expectedRevision });
  guardedWrite(() => commitLedger(`factory: ledger before merging ${id}`), operationToken());
  operation = readActiveOperation(context.commonDir)!;
  const dirty = dirtyOutsideFactory();
  if (dirty.length) fail(`main checkout has uncommitted changes: ${dirty.join(", ")}`);

  let attempt: { ok: boolean; out: string };
  try {
    attempt = git(["merge", "--no-ff", "--no-commit", candidate], { allowFail: true });
  } catch (error) {
    git(["merge", "--abort"], { allowFail: true });
    throw error;
  }
  if (!attempt.ok) {
    git(["merge", "--abort"], { allowFail: true });
    guardedWrite(() => {
      appendEvent(t, "merge", { result: "conflict", branch });
      commitLedger(`factory: ${id} merge conflict`);
    }, operationToken());
    console.error(`factory: ${id} merge conflict: ${attempt.out.split("\n").slice(-5).join("\n")}`);
    output({ id, result: "conflict" });
    operation = readActiveOperation(context.commonDir)!;
    updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
      (active) => existing ? active : undefined, { ...fence, headRevision: git(["rev-parse", "HEAD"]).out });
    process.exitCode = 3;
    return;
  }

  let mergedTicket: Ticket;
  try {
    execSync(config.commands.check, { cwd: ROOT, stdio: "pipe" });
    const candidateTicket = allTickets().get(id);
    if (!candidateTicket) throw new TicketError(`merged candidate is missing ticket ${id}`);
    mergedTicket = candidateTicket;
  } catch (err) {
    git(["merge", "--abort"], { allowFail: true });
    if (isCancellation(err)) throw err;
    const out = err instanceof TicketError ? err.message
      : [String((err as { stdout?: Buffer }).stdout ?? ""), String((err as { stderr?: Buffer }).stderr ?? "")]
        .join("\n").split("\n").slice(-15).join("\n").trim();
    guardedWrite(() => {
      appendEvent(t, "merge", { result: "checks-failed", branch });
      commitLedger(`factory: ${id} failed checks after merge`);
    }, operationToken());
    console.error(`factory: ${id} checks failed${out ? `:\n${out}` : ""}`);
    output({ id, result: "checks-failed" });
    operation = readActiveOperation(context.commonDir)!;
    updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
      (active) => existing ? active : undefined, { ...fence, headRevision: git(["rev-parse", "HEAD"]).out });
    process.exitCode = 4;
    return;
  }

  git(["commit", "--no-verify", "-m", `factory: merge ${id} ${mergedTicket.title}`]);
  const mergeRevision = git(["rev-parse", "HEAD"]).out;
  operation = updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
    (active) => ({ ...active, expectedRevision: mergeRevision }), { ...fence, headRevision: mergeRevision })!;
  guardedWrite(() => {
    saveStatus(mergedTicket, "merged");
    appendEvent(mergedTicket, "merge", { result: "merged", branch, commit: git(["rev-parse", "--short", "HEAD"]).out });
    commitLedger(`factory: ${id} merged`);
  }, operationToken());
  operation = readActiveOperation(context.commonDir)!;
  updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
    (active) => existing ? active : undefined, { ...fence, headRevision: git(["rev-parse", "HEAD"]).out });
  console.log(JSON.stringify({ id, result: "merged", branch }));
}

function gitTicketHistory(id: string, asOfMs: number): { intakeAt: string | null; statusAt: string | null; status: Status | null; started: boolean; outcomeAt: string | null; known: boolean } {
  try {
    const history = git(["log", "--follow", "--reverse", "--format=%H%x09%aI", "--", `factory/tickets/${id}.md`]).out
      .split("\n").filter(Boolean).map((line) => {
        const [hash, date] = line.split("\t");
        const time = Date.parse(date ?? "");
        if (!hash || !Number.isFinite(time)) throw new Error("unusable ticket Git history");
        return { hash, time };
      }).filter(({ time }) => time <= asOfMs);
    if (!history.length) return { intakeAt: null, statusAt: null, status: null, started: false, outcomeAt: null, known: true };

    let status: Status | null = null;
    let statusAt = history[0]!.time;
    let outcomeAt: number | null = null;
    let started = false;
    for (const entry of history) {
      const raw = git(["show", `${entry.hash}:factory/tickets/${id}.md`]).out;
      const historical = parseTicket(raw, join(TICKETS, `${id}.md`));
      if (historical.status !== status) {
        status = historical.status;
        statusAt = entry.time;
        if (status === "merged" || status === "rejected") outcomeAt = entry.time;
        else outcomeAt = null;
      }
      if (["building", "reviewing", "approved", "needs-human", "merged", "rejected"].includes(historical.status)) started = true;
    }
    return { intakeAt: new Date(history[0]!.time).toISOString(), statusAt: new Date(statusAt).toISOString(),
      status, started, outcomeAt: outcomeAt === null ? null : new Date(outcomeAt).toISOString(), known: true };
  } catch {
    return { intakeAt: null, statusAt: null, status: null, started: false, outcomeAt: null, known: false };
  }
}

function costFor(id: string): CostClassification {
  const file = join(RUNS, `${id}.claude.json`);
  if (!existsSync(file)) return { kind: "missing" };
  try {
    const value = (JSON.parse(readFileSync(file, "utf8")) as { total_cost_usd?: unknown }).total_cost_usd;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return { kind: "invalid", raw: value };
    return { kind: "known", usd: value };
  } catch {
    return { kind: "invalid", raw: "unreadable cost record" };
  }
}

function report(asOfValue?: string): void {
  const asOf = asOfValue ?? now();
  const asOfMs = Date.parse(asOf);
  if (!Number.isFinite(asOfMs) || !/^\d{4}-\d\d-\d\dT.*Z$/.test(asOf)) usage("report --as-of expects a UTC instant ending in Z");
  const rows: CensusInputRow[] = [];
  for (const ticket of allTickets().values()) {
    const history = gitTicketHistory(ticket.id, asOfMs);
    if (!history.known) warn(`${ticket.id}: ticket Git history is incomplete; timing classified unknown`);
    if (history.known && (!history.intakeAt || !history.status)) continue;
    let events: CensusRunEvent[] = [];
    const file = runPath(ticket.id);
    if (existsSync(file)) {
      try {
        const run = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
        if (!Array.isArray(run.events)) throw new Error("run events are missing");
        events = run.events.filter((event) => typeof event.at === "string" && Date.parse(event.at) <= asOfMs)
          .map((event) => ({ stage: event.stage, at: event.at,
            ...(typeof event.to === "string" ? { to: event.to } : {}),
            ...(typeof event.result === "string" ? { result: event.result } : {}),
            ...(typeof event.verdict === "string" ? { verdict: event.verdict } : {}) }));
      } catch {
        warn(`${ticket.id}: run history is invalid; event counts may be incomplete`);
      }
    }
    const run = rowsForOutcomeEvent(ticket.id, asOfMs);
    const currentStatus = history.status ?? ticket.status;
    const statusEvent = events.findLast((event) => ["status", "needs-human"].includes(event.stage) && event.to === currentStatus);
    const rejectEvent = currentStatus === "rejected"
      ? events.findLast((event) => ["status", "needs-human"].includes(event.stage) && event.to === "rejected")?.at
      : null;
    const outcomeAt = currentStatus === "merged" ? run ?? history.outcomeAt
      : currentStatus === "rejected" ? rejectEvent ?? history.outcomeAt : history.outcomeAt;
    rows.push({ id: ticket.id, status: currentStatus, intakeAt: history.intakeAt,
      statusAt: statusEvent?.at ?? history.statusAt,
      outcomeAt, historyConfidence: history.known ? "known" : "unknown",
      currentStatusHasStarted: history.known ? history.started : ["building", "reviewing", "approved", "needs-human", "merged", "rejected"].includes(ticket.status),
      events, cost: costFor(ticket.id) });
  }
  const result = census(rows, asOf);
  if (jsonOutput) return output(result);
  const rate = result.m1.rate === null ? "n/a" : `${(100 * result.m1.rate).toFixed(1)}%`;
  const ci = result.m1.wilson95 ? ` (Wilson 95% ${(100 * result.m1.wilson95.low).toFixed(1)}–${(100 * result.m1.wilson95.high).toFixed(1)}%)` : "";
  console.log(`Factory census v${result.version} as of ${result.asOf}`);
  console.log(`Tickets: ${result.pipeline.intake} intake; ${result.counts.eligible} eligible; ${result.counts.pending} pending; ${result.counts["not-started"]} not started; ${result.counts["outside-window"]} outside window; ${result.counts.unknown} unknown`);
  console.log(`M1 first-pass merge: ${result.m1.numerator}/${result.m1.denominator} (${rate})${ci}`);
  console.log(`Pipeline: ${result.pipeline.attempted} attempted; ${result.pipeline.inspected} inspected; ${result.pipeline.firstPassAccepted} first-pass accepted; ${result.pipeline.merged} merged; ${result.pipeline.rejected} rejected; ${result.pipeline.humanAssisted} human-assisted`);
  console.log(`M6 model cost: $${result.m6.knownSubtotalUsd.toFixed(2)} known subtotal; ${result.m6.known}/${result.m6.total} known; ${result.m6.usdPerMerged === null ? "n/a" : `$${result.m6.usdPerMerged.toFixed(2)} per merged ticket`}; ${result.m6.missing} missing, ${result.m6.invalid} invalid, ${result.m6.trueZero} true zero`);
  for (const row of result.classifications) console.log(`${row.id}  ${row.classification}: ${row.reason}`);
}

function rowsForOutcomeEvent(id: string, asOfMs: number): string | null {
  const file = runPath(id);
  if (!existsSync(file)) return null;
  try {
    const run = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
    const event = run.events.findLast((entry) => entry.stage === "merge" && entry.result === "merged"
      && typeof entry.at === "string" && Date.parse(entry.at) <= asOfMs);
    return event?.at ?? null;
  } catch {
    return null;
  }
}

// ---------- utils ----------

function now(): string {
  return new Date().toISOString();
}

function fail(message: string): never {
  throw new FactoryError(message);
}

function usage(message: string): never {
  throw new FactoryError(message, 2);
}

function warn(message: string): void {
  warnings.push(message);
  console.error(`factory: warning: ${message}`);
}

function output(data: unknown): void {
  const envelopeData = data && typeof data === "object" && !Array.isArray(data)
    ? { ...data, sourceRevision: context.sourceRevision, snapshot: !context.registration }
    : data;
  console.log(JSON.stringify(jsonOutput ? { contractVersion: 1, data: envelopeData, warnings } : envelopeData, null, 2));
}

function preview(command: string, intent: Record<string, unknown>): void {
  output({ dryRun: true, command, intent, checkoutRoot: context.checkoutRoot, coordinatorRoot: ROOT,
    policyDigest: effective.digest, pendingReconciliation: pending });
}

function guardedWrite<T>(action: () => T, token?: { "operation-id"?: string; generation?: string; revision?: string }): T {
  const active = readActiveOperation(context.commonDir);
  if (active && (!token?.["operation-id"] || !token.generation || !token.revision
    || active.operationId !== token["operation-id"] || active.generation !== Number(token.generation)
    || active.expectedRevision !== token.revision)) {
    throw new FactoryError(`coordinator busy with operation ${active.operationId}; matching operation identity and revision are required`, 3);
  }
  if (!active && token?.["operation-id"]) throw new FactoryError("operation token is stale; no matching active operation exists", 3);
  return withWriterLock(context.commonDir, (owner) => {
    const current = readActiveOperation(context.commonDir);
    const revision = git(["rev-parse", "HEAD"]).out;
    const expectedRevision = current ? token?.revision : context.sourceRevision;
    validateCoordinator(context.commonDir, ROOT, config.defaultBranch, expectedRevision);
    if (current) {
      if (!token?.["operation-id"] || current.operationId !== token["operation-id"] || current.generation !== Number(token.generation)
        || current.expectedRevision !== token.revision || revision !== token.revision || expectedRevision !== revision) {
        throw new FactoryError(`coordinator busy with operation ${current.operationId}; matching operation identity and revision are required`, 3);
      }
    } else if (revision !== context.sourceRevision || expectedRevision !== revision) throw new FactoryError("coordinator HEAD changed; re-read before writing", 3);
    const result = action();
    if (current) {
      advanceOperationRevisionUnderLock(context.commonDir, owner, current.operationId, current.generation,
        current.expectedRevision, git(["rev-parse", "HEAD"]).out, { checkout: ROOT, expectedBranch: config.defaultBranch });
    }
    return result;
  });
}

function isCancellation(error: unknown): boolean {
  const child = error as { signal?: string; status?: number } | null;
  return child?.signal === "SIGINT" || child?.status === 130;
}

// ---------- dispatch ----------

function dispatch(): void {
  const parsed = parseArgs({ allowPositionals: true, tokens: true, options: {
    ...addOptions, root: { type: "string" }, file: { type: "string" }, "policy-digest": { type: "string" },
    "as-of": { type: "string" },
    "operation-id": { type: "string" }, generation: { type: "string" }, revision: { type: "string" },
    "child-pid": { type: "string" },
    "dry-run": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    "re-register": { type: "boolean" }, "reconciled-head": { type: "string" },
  } });
  const { values } = parsed;
  const [command, ...rest] = parsed.positionals;
  if (values.help || !command && !parsed.tokens.length) {
    console.log(`Usage: factory <command> [args] [--root <checkout>] [--policy-digest <digest>] [--json] [--dry-run]\nCommands: ${[...READS, ...WRITES].join(", ")}`);
    return;
  }
  if (!command || ![...READS, ...WRITES].includes(command)) usage(`unknown command: ${command ?? "(none)"}; use --help`);
  if (command !== "add" && Object.keys(addOptions).some((key) => Object.hasOwn(values, key))) usage(`unexpected option for ${command}`);
  if (command !== "coordinator-register" && ["re-register", "reconciled-head"].some((key) => Object.hasOwn(values, key))) {
    usage("--re-register and --reconciled-head are only supported by coordinator-register");
  }
  if (values.file !== undefined && command !== "config") usage("--file is only supported by config");
  if (values["as-of"] !== undefined && command !== "report") usage("--as-of is only supported by report");
  dryRun = values["dry-run"] ?? false;
  jsonOutput = values.json ?? false;
  const write = WRITES.includes(command);
  const controlWrite = ["coordinator-register", "operation-begin", "operation-handoff", "operation-resume", "operation-cancel", "operation-finish", "operation-recover", "operation-child-register", "operation-child-unregister"].includes(command);
  if (jsonOutput && write && !dryRun && !controlWrite) usage("--json is supported for reads and coordinator controls only");
  if (["operation-handoff", "operation-resume", "operation-cancel", "operation-finish",
    "operation-child-register", "operation-child-unregister"].includes(command)
    && (!values["operation-id"] || !values.generation || !values.revision || !/^\d+$/.test(values.generation)
      || !/^[a-f0-9]{40,64}$/.test(values.revision))) {
    usage(`${command} requires --operation-id, --generation, and a full --revision`);
  }
  if (["set", "add", "log", "human-approve", "merge", "commit-ledger"].includes(command)
    && (values["operation-id"] || values.generation || values.revision)
    && (!values["operation-id"] || !values.generation || !values.revision || !/^\d+$/.test(values.generation)
      || !/^[a-f0-9]{40,64}$/.test(values.revision))) {
    usage(`${command} operation token requires --operation-id, --generation, and a full --revision`);
  }
  const minimum = ({ show: 1, "escalation-check": 1, set: 2, log: 2, "human-approve": 3, merge: 2 } as Record<string, number>)[command] ?? 0;
  const maximum = ({ next: 1, log: 3, set: Infinity, "commit-ledger": Infinity } as Record<string, number>)[command] ?? minimum;
  if (rest.length < minimum || rest.length > maximum) usage(`wrong number of arguments for ${command}; use --help`);
  if (["show", "set", "log", "merge"].includes(command) && !/^T-\d{3,}$/.test(rest[0])) usage("expected a ticket ID (T-###)");
  if (command === "next" && rest.length && (!/^\d+$/.test(rest[0]) || !Number.isSafeInteger(Number(rest[0])) || Number(rest[0]) < 1)) {
    usage("next expects a positive integer");
  }
  const envDigest = process.env.FACTORY_POLICY_DIGEST;
  const expected = values["policy-digest"] ?? envDigest;
  if (expected !== undefined && !/^sha256:[a-f0-9]{64}$/.test(expected)) usage("invalid policy digest (expected sha256:<64 hex digits>)");
  if (envDigest !== undefined && values["policy-digest"] !== undefined && expected !== envDigest) {
    throw new FactoryError("conflicting policy digest pins", 3);
  }
  context = resolveContext({ root: values.root, file: values.file,
    allowUnregistered: READS.includes(command) || command === "coordinator-register" });
  ROOT = context.coordinatorRoot;
  TICKETS = join(ROOT, "factory/tickets");
  SPECS = join(ROOT, "factory/specs");
  RUNS = join(ROOT, "factory/runs");
  effective = loadPolicy(ROOT, expected);
  config = effective.policy;
  for (const warning of effective.warnings) warn(warning);
  pending = reconciliation(context.commonDir);
  if (existsSync(join(ROOT, "factory/.lock"))) pending.push("factory/.lock");
  if (pending.length) warn(`pending reconciliation: ${pending.join(", ")}; no recovery attempted`);
  if (write && !dryRun) {
    if (context.checkoutRoot !== ROOT || context.cwdRoot !== ROOT) {
      throw new FactoryError(`writes must run from the coordinator checkout at ${ROOT}`, 3);
    }
    if (pending.length) throw new FactoryError("reconcile pending state in the coordinator before writing", 3);
    if (command !== "coordinator-register") validateCoordinator(context.commonDir, context.checkoutRoot, config.defaultBranch);
  }
  const coordinatorFence = { checkout: ROOT, expectedBranch: config.defaultBranch };
  switch (command) {
    case "config":
      output({ checkoutRoot: context.checkoutRoot, coordinatorRoot: ROOT, editedPath: context.editedPath ?? null,
        configPath: effective.path, overridePath: effective.overridePath, policy: config,
        policyDigest: effective.digest, sessionPolicyPinned: envDigest !== undefined, pendingReconciliation: pending,
        sourceRevision: context.sourceRevision, snapshot: !context.registration });
      break;
    case "coordinator-status":
      output({ registration: readRegistration(context.commonDir) ?? null,
        activeOperation: readActiveOperation(context.commonDir) ?? null, sourceRevision: context.sourceRevision,
        snapshot: true, statePath: coordinatorPaths(context.commonDir).stateDir });
      break;
    case "coordinator-register":
      output({ registration: registerCoordinator(context.commonDir, context.checkoutRoot, config.defaultBranch,
        { reRegister: values["re-register"], reconciledHead: values["reconciled-head"] }),
        effectiveCapacity: 1, configuredMaxParallel: config.maxParallel });
      break;
    case "operation-begin":
      output({ operation: reserveOperation(context.commonDir, context.sourceRevision, coordinatorFence) });
      break;
    case "operation-handoff":
      output({ operation: handoffOperation(context.commonDir, values["operation-id"]!, Number(values.generation),
        values.revision!, coordinatorFence) });
      break;
    case "operation-resume":
      output({ operation: resumeOperation(context.commonDir, values["operation-id"]!, Number(values.generation),
        values.revision!, ROOT, config.defaultBranch) });
      break;
    case "operation-finish":
      updateOperation(context.commonDir, values["operation-id"]!, Number(values.generation), values.revision!,
        () => undefined, coordinatorFence);
      output({ finished: true });
      break;
    case "operation-cancel":
      output({ operation: requestCancellation(context.commonDir, values["operation-id"]!, Number(values.generation),
        values.revision!, coordinatorFence) });
      break;
    case "operation-child-register":
      if (!values["child-pid"] || !/^\d+$/.test(values["child-pid"])) usage("operation-child-register requires --child-pid");
      output({ operation: registerOperationChild(context.commonDir, values["operation-id"]!, Number(values.generation),
        values.revision!, Number(values["child-pid"]), coordinatorFence) });
      break;
    case "operation-child-unregister":
      if (!values["child-pid"] || !/^\d+$/.test(values["child-pid"])) usage("operation-child-unregister requires --child-pid");
      output({ operation: unregisterOperationChild(context.commonDir, values["operation-id"]!, Number(values.generation),
        values.revision!, Number(values["child-pid"]), coordinatorFence) });
      break;
    case "operation-recover":
      recoverOperation(context.commonDir, { ...coordinatorFence, headRevision: context.sourceRevision });
      output({ recovered: true });
      break;
    case "preflight":
      preflight();
      break;
    case "board":
      board();
      break;
    case "next":
      next(Number(rest[0] ?? config.maxParallel));
      break;
    case "show":
      show(rest[0]);
      break;
    case "set":
      if (dryRun) setStatus(rest[0], rest[1], rest.slice(2).join(" ") || undefined);
      else guardedWrite(() => setStatus(rest[0], rest[1], rest.slice(2).join(" ") || undefined), values);
      break;
    case "add":
      if (dryRun) add(values);
      else guardedWrite(() => add(values), values);
      break;
    case "log":
      if (dryRun) log(rest[0], rest[1], rest[2]);
      else guardedWrite(() => log(rest[0], rest[1], rest[2]), values);
      break;
    case "human-approve":
      if (dryRun) humanApprove(rest[0], rest[1], rest[2]);
      else guardedWrite(() => humanApprove(rest[0], rest[1], rest[2]), values);
      break;
    case "escalation-check":
      escalationCheck(rest[0]);
      break;
    case "merge":
      if (dryRun) merge(rest[0], rest[1]);
      else merge(rest[0], rest[1], values);
      break;
    case "commit-ledger":
      if (dryRun) preview(command, { paths: ["factory/"], message: rest.join(" ") || "factory: update ledger" });
      else guardedWrite(() => console.log(commitLedger(rest.join(" ") || "factory: update ledger") ? "committed" : "nothing to commit"), values);
      break;
    case "report":
      report(values["as-of"]);
      break;
  }
}

process.on("SIGINT", () => process.exit(130));

try {
  dispatch();
} catch (error) {
  const err = error as NodeJS.ErrnoException & { stderr?: Buffer | string };
  console.error(`factory: ${isCancellation(error) ? "cancelled" : String(err.stderr || err.message || error).trim()}`);
  process.exitCode = isCancellation(error) ? 130 : error instanceof FactoryError ? error.code
    : err.code?.startsWith("ERR_PARSE_ARGS_") ? 2 : err.code === "EEXIST" ? 3 : 1;
}
