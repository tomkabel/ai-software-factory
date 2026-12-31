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
//   baseline <commit> <dir>           export the commit where <commit> left the default branch into a new directory
//   spec-accept <id> --content <md> publish a validated spec under an active operation
//   kaizen-add <id> --item <text>   append one rejection improvement under an active operation
//   coordinator-release --target-root <checkout> release authority to another clone
//   coordinator-accept --nonce <nonce> --checkpoint <digest> accept a released authority
//   set <id> <status> [note]        move a ticket to a new status
//   human-approve <id> <branch> <reason> record explicit approval of an escalation
//   add --title <t> [--body <b>] [--body-file <f>] [--source <s>] [--type <t>]
//   log <id> <stage> [json]         append an event to the ticket's run record
//   escalation-check <branch>       hard rules the approver must respect (JSON)
//   merge <id> <branch>             merge one approved branch (the merge queue)
//   commit-ledger                   fail (exit 3) on pending factory/ changes, else print "nothing to commit"
//   report [--as-of <UTC instant>]  yield, rework and escalation numbers
//   ledger-init [--path <dir>]      move the factory's records to their own branch and worktree (ADR 010)
//   record-merge <id> <commit> <reason> record a pull request a person merged on GitHub (ADR 010)
//   coordinator-status              read the coordinator registration and operation state
//   coordinator-register            register this checkout as the coordinator (state lives under the Git common directory)
//   migrate-ledger --dry-run|--check|--write  plan, verify or apply the legacy ledger migration
//   operation-begin, operation-exec, operation-handoff, operation-resume, operation-cancel, operation-finish,
//   operation-recover, operation-child-register, operation-child-unregister
//                                   manage the coordinator operation that typed writes run under
//   pr-sync                         open PRs for tickets awaiting a person; record merged/closed PRs
//                                   (separate entry point: scripts/pr-sync.ts, ADR 007)
//
//   Read commands accept --json (contract version 1: { contractVersion, data, warnings }).
//   set, log, add, human-approve, spec-accept and kaizen-add take their text from --text-file <f> too, or from stdin with `-`,
//   so the shell never reads it.
//   --dry-run prints the intended write and writes nothing.
//
import { randomUUID } from "node:crypto";
import { execFileSync, execSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FactoryError, gitEnv, loadPolicy, reconciliation, resolveContext, type Policy } from "./policy.ts";
import { publishFactoryCheckpoint } from "./authority-checkpoint.ts";
import { acceptCoordinatorHandover, advanceOperationRevisionUnderLock, coordinatorPaths, readActiveOperation, readOperationStatus, readRegistration,
  registerCoordinator, releaseCoordinatorHandover, reserveOperation,
  handoffOperation, recoverOperation, registerOperationChild, requestCancellation, resumeOperation,
  unregisterOperationChild, updateOperation, validateCoordinator,
  verifyFactoryCheckpoint, verifyOperationOwner, withDesignatedAuthority, withWriterLock } from "./coordinator.ts";
import { initLedger, planLedger, restoreLedgerWorktree } from "./ledger.ts";
import { inspectChanges } from "./git-changes.ts";
import { census, type CensusInputRow, type CostClassification, type CensusRunEvent } from "./census.ts";
import { parseLogEvent } from "./log-events.ts";
import { checkMigratedLedger, planLegacyMigration, verifyLegacyMigrationSource, withDiscrepancyResolutions,
  writeMigrationGenesis } from "./legacy-migration.ts";
import { readHistory } from "./history.ts";
import {
  STATUSES, TicketError, createTicket, isStatus, parseTicket, pathWarnings, replaceTicketStatus, validateDependencies,
  type Status, type Ticket,
} from "./tickets.ts";

// Where the records are written. With a ledger branch that is its worktree; CODE is the main checkout.
let ROOT: string;
let CODE: string;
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
let publication: { paths: Set<string>; messages: Array<() => void> } | undefined;
let operationEnvironment: NodeJS.ProcessEnv = {};

const TERMINAL: Status[] = ["merged", "rejected"];
const READS = ["config", "preflight", "board", "next", "show", "escalation-check", "report", "coordinator-status", "baseline"];
const WRITES = ["set", "add", "log", "human-approve", "merge", "record-merge", "commit-ledger", "spec-accept", "kaizen-add", "migrate-ledger", "ledger-init", "coordinator-register",
  "coordinator-release", "coordinator-accept",
  "operation-begin", "operation-exec", "operation-handoff", "operation-resume", "operation-cancel", "operation-finish",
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
  atomicProjectionWrite(ticket.file, replaceTicketStatus(ticket, status), assertRegularProjection(ticket.file, "ticket"));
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
    if (tickets.has(ticket.id)) throw new TicketError(`${entry.name}: duplicate ticket id ${ticket.id}`);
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
  const path = runPath(t.id);
  atomicProjectionWrite(path, `${JSON.stringify(run, null, 2)}\n`, assertRegularProjection(path, "run record"));
}

// ---------- git helpers ----------

function git(args: string[], opts: { allowFail?: boolean; cwd?: string; env?: NodeJS.ProcessEnv } = {}): { ok: boolean; out: string } {
  try {
    const out = execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: opts.cwd ?? ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...gitEnv, ...operationEnvironment, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", ...opts.env },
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
  const lines = git(["status", "--porcelain"], { cwd: CODE }).out.split("\n").filter(Boolean);
  // With a ledger branch, factory/ in the main checkout is reviewed content like any other.
  return lines.map((l) => l.slice(3)).filter((p) => config.ledger || !p.startsWith("factory/"));
}

function warnAboutTicketPaths(tickets: Iterable<Ticket>): void {
  const tracked = new Set(git(["ls-files", "-z", "--cached"], { cwd: CODE }).out.split("\0").filter(Boolean));
  for (const ticket of tickets) {
    for (const warning of pathWarnings(ticket, tracked)) warn(warning);
  }
}

function publishProjections(message: string, paths: Set<string>): void {
  const changes = git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", "factory/"])
    .out.split("\0").filter(Boolean).map((entry) => entry.slice(3));
  if (changes.some((path) => !paths.has(path))) {
    throw new FactoryError("unexpected factory/ changes; reconcile them before publishing", 3);
  }
  if (changes.length === 0) return;
  const pathspecs = changes.map((path) => `:(literal)${path}`);
  git(["add", "--", ...pathspecs]);
  // The repository's hooks expect its code, which a ledger branch does not have.
  const hooks = config.ledger ? ["-c", "core.hooksPath=/dev/null"] : [];
  git([...hooks, "commit", "--only", "--no-verify", "-m", message, "--", ...pathspecs]);
}

// ---------- commands ----------

/** A build starts from the local default branch, so what it has and the remote lacks would end up in the pull request. */
function unpublishedDefault(refresh: boolean): string[] {
  const main = config.defaultBranch;
  const remote = config.pullRequests!.remote;
  // The remote-tracking ref is only as current as its last fetch, so a check that must judge the remote fetches first.
  if (refresh) {
    const fetched = git(["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${main}:refs/remotes/${remote}/${main}`], { allowFail: true });
    if (!fetched.ok) return [`cannot fetch ${main} from ${remote}; check the remote and run preflight again`];
  }
  const counts = git(["rev-list", "--left-right", "--count", `refs/heads/${main}...refs/remotes/${remote}/${main}`], { allowFail: true });
  if (!counts.ok) return [`cannot compare ${main} with ${remote}/${main}; run git fetch ${remote}`];
  const [ahead, behind] = counts.out.split("\t").map(Number);
  return [
    ...(ahead ? [`${main} has ${ahead} commit(s) that are not on ${remote}/${main}; get them merged through a pull request first`] : []),
    ...(behind ? [`${main} is ${behind} commit(s) behind ${remote}/${main}; run git pull --ff-only`] : []),
  ];
}

/** The policy this run loads must be the default branch's, byte for byte: a diff misses files git does not track. */
function policyMatchesDefault(): boolean {
  let committed: string;
  try {
    committed = execFileSync("git", ["-c", "core.fsmonitor=false", "show", `refs/heads/${config.defaultBranch}:factory/config.json`], {
      cwd: CODE, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...gitEnv, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch {
    return false;
  }
  return readFileSync(join(CODE, "factory/config.json"), "utf8") === committed;
}

function preflight(): void {
  const problems: string[] = [];
  if (context.checkoutRoot !== CODE) problems.push(`run preflight from the ${config.ledger ? "main" : "coordinator"} checkout at ${CODE}`);
  const branch = git(["branch", "--show-current"], { cwd: CODE }).out;
  if (branch !== config.defaultBranch) problems.push(`main checkout is on '${branch}', expected '${config.defaultBranch}'`);
  const dirty = dirtyOutsideFactory();
  if (dirty.length) problems.push(`uncommitted changes${config.ledger ? "" : " outside factory/"}: ${dirty.join(", ")}`);
  if (config.ledger) problems.push(...unpublishedDefault(!dryRun));
  if (existsSync(join(CODE, "package.json")) && !existsSync(join(CODE, "node_modules")))
    problems.push(`dependencies missing, run: ${config.commands.setup}`);
  const ignore = existsSync(join(CODE, ".gitignore")) ? readFileSync(join(CODE, ".gitignore"), "utf8") : "";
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
  if (status === "merged") usage("set cannot move a ticket to merged; use merge");
  const t = getTicket(id);
  const from = t.status;
  const run = readRun(t);
  if (dryRun) return preview("set", { id, from, to: status, note: note ?? null });
  saveStatus(t, status);
  appendEvent(t, status === "needs-human" ? "needs-human" : "status", { from, to: status, ...(note ? { note } : {}) }, run);
  writeResult(() => console.log(`${id}: ${from} -> ${status}`));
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
  const previous = assertRegularProjection(ticket.file, "ticket");
  if (previous) fail(`${id} already exists at ${relative(ROOT, ticket.file)}`);
  atomicProjectionWrite(ticket.file, ticket.raw);
  writeResult(() => console.log(id));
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
  writeResult(() => console.log(`${id}: logged ${stage}`));
}

/** Exports what a candidate started from, so an inspector can run the same probe with and without the change. */
function baseline(revision: string, directory: string): void {
  if (revision.startsWith("-")) usage("baseline expects a branch or commit");
  // The caller's checkout, or the one --root names: for an evaluator that is the worktree, where HEAD is the candidate.
  const cwd = context.checkoutRoot;
  const target = resolve(directory);
  const candidate = git(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], { cwd, allowFail: true });
  if (!candidate.ok) fail(`unknown revision ${revision}`);
  const base = git(["merge-base", `refs/heads/${config.defaultBranch}`, candidate.out], { cwd, allowFail: true });
  if (!base.ok) fail(`${revision} shares no commit with ${config.defaultBranch}`);
  if (existsSync(target)) usage(`baseline needs a directory that does not exist yet: ${target}`);
  const parent = resolve(target, "..");
  if (!existsSync(parent)) usage(`baseline needs an existing parent directory: ${parent}`);
  const repository = git(["rev-parse", "--absolute-git-dir"], { cwd: parent, allowFail: true });
  if (repository.ok) usage(`baseline must be outside every checkout and Git directory; ${parent} belongs to ${repository.out}`);
  const data = { commit: base.out, defaultBranch: config.defaultBranch, path: target, setup: config.commands.setup };
  if (dryRun) return preview("baseline", data);
  mkdirSync(target);
  const index = `${target}.${randomUUID()}.index`;
  try {
    // A private index leaves the checkout alone, and the target as work tree keeps the candidate's
    // .gitattributes and hooks out of the export: only the base commit decides what the files contain.
    const env = { GIT_DIR: git(["rev-parse", "--absolute-git-dir"], { cwd }).out, GIT_WORK_TREE: target, GIT_INDEX_FILE: index };
    git(["-c", "core.hooksPath=/dev/null", "read-tree", base.out], { cwd: target, env });
    git(["-c", "core.hooksPath=/dev/null", "checkout-index", "--all"], { cwd: target, env });
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(index, { force: true });
  }
  output(data);
}

function escalationCheck(branch: string): void {
  if (branch.startsWith("-")) usage("escalation-check expects a branch or commit");
  const base = config.defaultBranch;
  const inspection = inspectChanges(CODE, base, branch, config);
  if (!inspection.ok && inspection.error.code === "CANCELLED") {
    const cancelled = Object.assign(new Error("Git inspection was interrupted"), { signal: "SIGINT" });
    throw cancelled;
  }
  output({ branch, base, policyDigest: effective.digest, ...inspection });
  if (!inspection.ok) process.exitCode = 1;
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
  const inspection = inspectChanges(CODE, base, candidate, config);
  if (!inspection.ok) {
    if (inspection.error.code === "CANCELLED") {
      const cancelled = Object.assign(new Error("Git inspection was interrupted"), { signal: "SIGINT" });
      throw cancelled;
    }
    fail(`human approval policy inspection failed: ${inspection.error.message}`);
  }
  const previousApproval = readRun(ticket).events.findLast((event) => event.stage === "human-approval");
  if (ticket.status === "approved" && previousApproval?.candidate === candidate
    && approvalBaseMatches(previousApproval.base, base, id) && previousApproval.policyDigest === effective.digest) {
    fail(`${id} already has a current human approval`);
  }
  const run = readRun(ticket);
  if (dryRun) return preview("human-approve", { id, branch, candidate, reason, policyDigest: effective.digest,
    mustEscalate: inspection.mustEscalate });
  saveStatus(ticket, "approved");
  appendEvent(ticket, "human-approval", { branch, base, candidate, policyDigest: effective.digest, reason: reason.trim() }, run);
  writeResult(() => console.log(`${id}: explicitly approved by human`));
}

function approvalBaseMatches(approved: unknown, current: string, id: string): boolean {
  if (approved === current) return true;
  if (typeof approved !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(approved)) return false;
  if (git(["show", "-s", "--format=%P", current]).out !== approved) return false;
  const paths = git(["diff", "--name-only", "-z", approved, current]).out.split("\0").filter(Boolean);
  return paths.includes(`factory/runs/${id}.json`)
    && paths.every((path) => path === `factory/runs/${id}.json` || path === `factory/tickets/${id}.md`);
}

const SPEC_HEADINGS = ["Goal", "Acceptance criteria", "Out of scope", "Files likely to change", "Needs human"] as const;
const MAX_CRITERIA = 12;
const MAX_SPEC_BYTES = 64 * 1024;
const MAX_KAIZEN_BYTES = 1000;

function specSection(content: string, heading: string): string {
  const headings = [...content.matchAll(/^## (.+)$/gm)];
  const index = headings.findIndex((match) => match[1] === heading);
  if (index < 0) usage(`spec draft is missing the ## ${heading} section`);
  const current = headings[index]!;
  const start = current.index! + current[0].length;
  const end = headings[index + 1]?.index ?? content.length;
  return content.slice(start, end).trim();
}

function validateSpecDraft(ticket: Ticket, content: string): string {
  if (typeof content !== "string" || !content.trim()) usage("spec-accept requires non-empty --content");
  if (Buffer.byteLength(content, "utf8") > MAX_SPEC_BYTES) usage(`spec draft exceeds ${MAX_SPEC_BYTES} UTF-8 bytes`);
  if (content.includes("\0") || content.includes("\r") || !content.endsWith("\n")) {
    usage("spec draft must be NUL-free UTF-8 with LF line endings and a final newline");
  }
  if (content.split("\n", 1)[0] !== `# ${ticket.id}: ${ticket.title}`) {
    usage(`spec heading must match ${ticket.id}: ${ticket.title}`);
  }
  const headings = [...content.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  if (headings.length !== SPEC_HEADINGS.length || headings.some((heading, index) => heading !== SPEC_HEADINGS[index])) {
    usage(`spec sections must appear exactly in this order: ${SPEC_HEADINGS.join(", ")}`);
  }
  if (!specSection(content, "Goal")) usage("spec Goal section cannot be blank");

  const criteria = specSection(content, "Acceptance criteria").split("\n").map((line) => line.trim()).filter(Boolean);
  if (criteria.length < 3 || criteria.length > MAX_CRITERIA || criteria.some((line, index) =>
    !new RegExp(`^${index + 1}\\.\\s+.+\\(\\s*check:\\s*\\S[^)]*\\)\\s*$`, "i").test(line))) {
    usage(`spec needs 3 to ${MAX_CRITERIA} numbered acceptance criteria, each ending with a non-empty (check: ...)`);
  }

  const outOfScope = specSection(content, "Out of scope").split("\n").map((line) => line.trim()).filter(Boolean);
  if (outOfScope.length === 0 || outOfScope.some((line) => !/^-\s+\S/.test(line))) {
    usage("spec Out of scope section must contain one or more non-empty bullets");
  }

  const files = specSection(content, "Files likely to change").split("\n").map((line) => line.trim()).filter(Boolean);
  if (files.length === 0) usage("spec Files likely to change section must name at least one repository path");
  for (const line of files) {
    const match = /^-\s+(.+?):\s+(\S.*)$/.exec(line);
    if (!match) usage("spec file entries must use '- <repository-relative-path>: <reason>'");
    const path = match[1]!.replace(/^`(.+)`$/, "$1").trim();
    const segments = path.split("/");
    if (!path || path.startsWith("~") || path.startsWith("/") || /[\u0000-\u001f\u007f\\:]/.test(path)
      || segments.some((part) => !part || part === "." || part === "..")) {
      usage(`spec file path must stay within the repository: ${JSON.stringify(path)}`);
    }
  }
  const needsHuman = specSection(content, "Needs human");
  if (!/^(?:no|yes,\s+\S.*)$/i.test(needsHuman)) usage("spec Needs human must be 'no' or 'yes, <decision>'");
  return join(SPECS, `${ticket.id}.md`);
}

function existingFileStat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertFactoryDirectory(): void {
  const factoryDir = join(ROOT, "factory");
  const stat = existingFileStat(factoryDir);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new FactoryError(`factory state directory is missing or unsafe: ${factoryDir}`, 3);
  }
}

function assertRegularProjection(path: string, label: string): Stats | undefined {
  const stat = existingFileStat(path);
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) {
    throw new FactoryError(`${label} must be a regular file, not a symlink or special file: ${path}`, 3);
  }
  return stat;
}

function atomicProjectionWrite(path: string, content: string, previous?: Stats): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: previous ? previous.mode & 0o777 : 0o666 });
    publication?.paths.add(relative(ROOT, path));
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Keep the original write failure. */ }
    throw error;
  }
}

function assertActiveWriteOperation(): void {
  const operation = readActiveOperation(context.commonDir);
  if (!operation || operation.state !== "active" || operation.cancelRequested) {
    throw new FactoryError("typed factory writes require a matching active, non-cancelled coordinator operation", 3);
  }
}

function acceptSpec(id: string, content: string): void {
  assertFactoryDirectory();
  const ticket = getTicket(id);
  if (ticket.status !== "ready") fail(`spec-accept requires ${id} to be ready, found ${ticket.status}`);
  const target = validateSpecDraft(ticket, content);
  assertRegularProjection(target, "spec projection");
  if (dryRun) return preview("spec-accept", { id, path: relative(ROOT, target), bytes: Buffer.byteLength(content, "utf8") });
  assertActiveWriteOperation();
  const specsDir = join(ROOT, "factory/specs");
  const specsStat = existingFileStat(specsDir);
  if (specsStat && (!specsStat.isDirectory() || specsStat.isSymbolicLink())) {
    throw new FactoryError(`spec directory must be a regular directory: ${specsDir}`, 3);
  }
  if (!specsStat) mkdirSync(specsDir);
  atomicProjectionWrite(target, content);
  output({ ticket: id, path: relative(ROOT, target), bytes: Buffer.byteLength(content, "utf8") });
}

function kaizenContent(id: string, item: string): { path: string; content: string; previous: Stats } {
  assertFactoryDirectory();
  const ticket = getTicket(id);
  if (ticket.status !== "rejected" && !(dryRun && !TERMINAL.includes(ticket.status))) {
    fail(`kaizen-add requires ${id} to be rejected, found ${ticket.status}`);
  }
  if (typeof item !== "string" || !item.trim()) usage("kaizen-add requires non-empty --item");
  const cleanItem = item.trim();
  if (Buffer.byteLength(cleanItem, "utf8") > MAX_KAIZEN_BYTES) usage(`kaizen item exceeds ${MAX_KAIZEN_BYTES} UTF-8 bytes`);
  if (/[\r\n\0]/.test(cleanItem)) usage("kaizen item must be one NUL-free line");
  const path = join(ROOT, "factory/kaizen.md");
  const previous = assertRegularProjection(path, "kaizen projection");
  if (!previous) throw new FactoryError(`kaizen projection is missing: ${path}`, 3);
  const bytes = readFileSync(path);
  const content = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(content))) throw new FactoryError(`kaizen projection is not valid UTF-8: ${path}`, 3);
  if (content.includes("\0") || content.includes("\r")) throw new FactoryError(`kaizen projection has invalid line endings: ${path}`, 3);
  const openHeaders = [...content.matchAll(/^## Open\s*$/gm)];
  const doneHeaders = [...content.matchAll(/^## Done\s*$/gm)];
  if (openHeaders.length !== 1 || doneHeaders.length !== 1 || openHeaders[0]!.index! >= doneHeaders[0]!.index!) {
    throw new FactoryError(`kaizen projection must have one ## Open before one ## Done section: ${path}`, 3);
  }
  const entry = `- [${ticket.id}] ${cleanItem}`;
  const openEnd = doneHeaders[0]!.index!;
  const openBody = content.slice(openHeaders[0]!.index! + openHeaders[0]![0].length, openEnd);
  if (openBody.split("\n").some((line) => line.trim() === entry)) fail(`kaizen item already recorded for ${ticket.id}`);
  const prefix = content.slice(0, openEnd).replace(/\n*$/, "\n\n");
  return { path, content: `${prefix}${entry}\n\n${content.slice(openEnd)}`, previous };
}

function addKaizen(id: string, item: string): void {
  const draft = kaizenContent(id, item);
  if (dryRun) return preview("kaizen-add", { id, path: relative(ROOT, draft.path), item: item.trim() });
  assertActiveWriteOperation();
  atomicProjectionWrite(draft.path, draft.content, draft.previous);
  output({ ticket: id, path: relative(ROOT, draft.path), item: item.trim() });
}

/** Squash and rebase merges leave no trace of the pull request's head in Git, so only GitHub can say what was merged. */
function assertMergedOnGitHub(id: string, number: unknown, commit: string): void {
  let state: { state?: string; mergeCommit?: { oid?: string } | null };
  try {
    state = JSON.parse(execFileSync("gh", ["pr", "view", String(number), "--json", "state,mergeCommit"], { cwd: CODE, encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } })) as typeof state;
  } catch (error) {
    fail(`cannot read pull request #${number} of ${id}: ${String((error as { stderr?: unknown }).stderr || (error as Error).message).trim()}`);
  }
  if (state.state !== "MERGED" || state.mergeCommit?.oid !== commit) {
    fail(`pull request #${number} of ${id} is ${state.state ?? "in an unknown state"}, not merged as ${commit}`);
  }
}

/** The person's merge on GitHub is the approval and the merge; the ledger only records it. */
function recordMerge(id: string, commit: string, reason: string): void {
  if (!config.ledger) fail("record-merge needs a ledger branch in factory/config.json; use human-approve and merge");
  if (commit.startsWith("-")) usage("record-merge expects a commit");
  if (!reason.trim()) usage("record-merge requires a reason");
  const ticket = getTicket(id);
  if (ticket.status !== "approved" && ticket.status !== "needs-human") {
    fail(`record-merge requires ${id} to be approved or needs-human, found ${ticket.status}`);
  }
  const run = readRun(ticket);
  const pr = run.events.findLast((event) => event.stage === "pr");
  if (!pr) fail(`record-merge requires a pull request on record for ${id}`);
  const upstream = `refs/remotes/${config.pullRequests!.remote}/${config.defaultBranch}`;
  const merged = git(["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`]).out;
  if (!git(["merge-base", "--is-ancestor", merged, upstream], { allowFail: true }).ok) {
    fail(`${merged} is not on ${upstream}; nothing was merged`);
  }
  const base = git(["rev-parse", "--verify", "--end-of-options", `${merged}^1`]).out;
  if (!dryRun) assertMergedOnGitHub(id, pr.number, merged);
  if (dryRun) return preview("record-merge", { id, commit: merged, base, reason, policyDigest: effective.digest });
  saveStatus(ticket, "merged");
  appendEvent(ticket, "human-approval", { branch: pr.branch, base, candidate: merged, policyDigest: effective.digest, reason: reason.trim() }, run);
  appendEvent(ticket, "merge", { result: "merged", branch: pr.branch, commit: merged.slice(0, 12) }, run);
  writeResult(() => console.log(`${id}: merged on GitHub as ${merged.slice(0, 12)}`));
}

function merge(id: string, branch: string,
  token?: { "operation-id"?: string; generation?: string; revision?: string }): void {
  if (config.ledger) fail(`the factory never merges into ${config.defaultBranch}; merge the pull request that factory pr-sync opens`);
  if (branch.startsWith("-")) usage("merge expects a branch or commit");
  const t = getTicket(id);
  const candidate = git(["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`]).out;
  const base = git(["rev-parse", "--verify", "--end-of-options", `${config.defaultBranch}^{commit}`]).out;
  const fork = git(["merge-base", base, candidate]).out;
  if (git(["diff", "--name-only", fork, candidate, "--", "factory/"]).out) {
    throw new FactoryError("merge candidate changes coordinator-owned factory/ files; reconcile separately", 3);
  }
  const inspection = inspectChanges(CODE, base, candidate, config);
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
    if (!approvalBaseMatches(approval?.base, base, id) || approval?.candidate !== candidate || approval?.policyDigest !== effective.digest) {
      fail(`merge requires current human approval for ${branch}: ${inspection.reasons.join("; ")}`);
    }
  }
  const current = git(["branch", "--show-current"]).out;
  if (current !== config.defaultBranch) fail(`merge must run on ${config.defaultBranch}, not ${current}`);
  const dirty = dirtyOutsideFactory();
  if (dirty.length) fail(`main checkout has uncommitted changes: ${dirty.join(", ")}`);
  const fence = { checkout: ROOT, expectedBranch: config.defaultBranch };
  const existing = readActiveOperation(context.commonDir);
  if (existing && (existing.operationId !== token?.["operation-id"] || existing.generation !== Number(token?.generation)
    || existing.expectedRevision !== token?.revision || git(["rev-parse", "HEAD"]).out !== token.revision)) {
    throw new FactoryError(`coordinator busy with operation ${existing.operationId}; matching operation identity and revision are required`, 3);
  }
  let operation = existing
    ? withMutationAuthority(() => updateOperation(context.commonDir, existing.operationId, existing.generation, existing.expectedRevision,
      (active) => active, { ...fence, requireOwner: true })!)
    : withMutationAuthority(() => reserveOperation(context.commonDir, context.sourceRevision, fence));
  operationEnvironment = { FACTORY_OPERATION_ID: operation.operationId };
  const operationToken = () => ({ "operation-id": operation.operationId, generation: String(operation.generation), revision: operation.expectedRevision });
  // Before any commit, an escaping error leaves nothing to recover, so release what this call reserved.
  const releaseReservation = (): void => {
    if (existing) return;
    const reserved = readActiveOperation(context.commonDir)!;
    withMutationAuthority(() => updateOperation(context.commonDir, reserved.operationId, reserved.generation, reserved.expectedRevision,
      () => undefined, { ...fence, headRevision: git(["rev-parse", "HEAD"]).out }));
  };

  let attempt: { ok: boolean; out: string };
  try {
    attempt = git(["merge", "--no-ff", "--no-commit", candidate], { allowFail: true });
  } catch (error) {
    withMutationAuthority(() => git(["merge", "--abort"], { allowFail: true }));
    releaseReservation();
    throw error;
  }
  if (!attempt.ok) {
    withMutationAuthority(() => git(["merge", "--abort"], { allowFail: true }));
    guardedWrite(() => {
      appendEvent(t, "merge", { result: "conflict", branch });
    }, operationToken(), `factory: ${id} merge conflict`);
    console.error(`factory: ${id} merge conflict: ${attempt.out.split("\n").slice(-5).join("\n")}`);
    output({ id, result: "conflict" });
    operation = readActiveOperation(context.commonDir)!;
    withMutationAuthority(() => updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
      (active) => existing ? active : undefined, { ...fence, headRevision: git(["rev-parse", "HEAD"]).out }));
    process.exitCode = 3;
    return;
  }

  try {
    execSync(config.commands.check, { cwd: ROOT, stdio: "pipe", env: { ...process.env, ...operationEnvironment } });
  } catch (err) {
    withMutationAuthority(() => git(["merge", "--abort"], { allowFail: true }));
    if (isCancellation(err)) throw err;
    const out = [String((err as { stdout?: Buffer }).stdout ?? ""), String((err as { stderr?: Buffer }).stderr ?? "")]
      .join("\n").split("\n").slice(-15).join("\n").trim();
    guardedWrite(() => {
      appendEvent(t, "merge", { result: "checks-failed", branch });
    }, operationToken(), `factory: ${id} failed checks after merge`);
    console.error(`factory: ${id} checks failed${out ? `:\n${out}` : ""}`);
    output({ id, result: "checks-failed" });
    operation = readActiveOperation(context.commonDir)!;
    withMutationAuthority(() => updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
      (active) => existing ? active : undefined, { ...fence, headRevision: git(["rev-parse", "HEAD"]).out }));
    process.exitCode = 4;
    return;
  }

  let mergedTicket: Ticket;
  try {
    verifyFactoryCheckpoint(context.commonDir, ROOT);
    const candidateTicket = allTickets().get(id);
    if (!candidateTicket) throw new TicketError(`merged candidate is missing ticket ${id}`);
    mergedTicket = candidateTicket;
  } catch (error) {
    withMutationAuthority(() => git(["merge", "--abort"], { allowFail: true }));
    releaseReservation();
    throw error;
  }

  withMutationAuthority(() => git(["commit", "--no-verify", "-m", `factory: merge ${id} ${mergedTicket.title}`]));
  const mergeRevision = git(["rev-parse", "HEAD"]).out;
  withDesignatedAuthority(context.commonDir, ROOT, config.defaultBranch, () => withWriterLock(context.commonDir, () => {
    validateCoordinator(context.commonDir, ROOT, config.defaultBranch, mergeRevision);
    publishFactoryCheckpoint(coordinatorPaths(context.commonDir).stateDir, ROOT);
  }));
  operation = withMutationAuthority(() => updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
    (active) => ({ ...active, expectedRevision: mergeRevision }), { ...fence, headRevision: mergeRevision })!);
  guardedWrite(() => {
    saveStatus(mergedTicket, "merged");
    appendEvent(mergedTicket, "merge", { result: "merged", branch, commit: git(["rev-parse", "--short", "HEAD"]).out });
  }, operationToken(), `factory: ${id} merged`);
  operation = readActiveOperation(context.commonDir)!;
  withMutationAuthority(() => updateOperation(context.commonDir, operation.operationId, operation.generation, operation.expectedRevision,
    (active) => existing ? active : undefined, { ...fence, headRevision: git(["rev-parse", "HEAD"]).out }));
  console.log(JSON.stringify({ id, result: "merged", branch }));
}

function gitTicketHistory(id: string, asOfMs: number): { intakeAt: string | null; statusAt: string | null; status: Status | null; started: boolean; outcomeAt: string | null; known: boolean } {
  try {
    const history = git(["log", "--follow", "--reverse", "--format=%H%x09%cI", "--", `factory/tickets/${id}.md`]).out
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
    const mergedAt = rowsForOutcomeEvent(ticket.id, asOfMs);
    const currentStatus = history.status ?? ticket.status;
    const statusEvent = events.findLast((event) => ["status", "needs-human"].includes(event.stage) && event.to === currentStatus);
    const rejectEvent = currentStatus === "rejected"
      ? events.findLast((event) => ["status", "needs-human"].includes(event.stage) && event.to === "rejected")?.at
      : null;
    const outcomeAt = currentStatus === "merged" ? mergedAt ?? history.outcomeAt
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
  writeResult(() => printOutput(data));
}

function writeResult(emit: () => void): void {
  if (publication) publication.messages.push(emit);
  else emit();
}

function printOutput(data: unknown): void {
  const envelopeData = data && typeof data === "object" && !Array.isArray(data)
    ? { ...data, sourceRevision: context.sourceRevision, snapshot: !context.registration }
    : data;
  console.log(JSON.stringify(jsonOutput ? { contractVersion: 1, data: envelopeData, warnings } : envelopeData, null, 2));
}

function preview(command: string, intent: Record<string, unknown>): void {
  output({ dryRun: true, command, intent, checkoutRoot: context.checkoutRoot, coordinatorRoot: ROOT,
    policyDigest: effective.digest, pendingReconciliation: pending });
}

function coordinatorBranch(): string {
  return config.ledger?.branch ?? config.defaultBranch;
}

function withMutationAuthority<T>(action: () => T): T {
  verifyFactoryCheckpoint(context.commonDir, ROOT);
  return withDesignatedAuthority(context.commonDir, ROOT, coordinatorBranch(), action);
}

function executeSupervised(program: string, args: string[]): void {
  const fence = { checkout: ROOT, expectedBranch: coordinatorBranch(), requireOwner: true };
  const operation = withMutationAuthority(() => reserveOperation(context.commonDir, context.sourceRevision, fence));
  let failure: unknown;
  try {
    execFileSync(program, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env,
      FACTORY_OPERATION_ID: operation.operationId, FACTORY_OPERATION_GENERATION: String(operation.generation),
      FACTORY_OPERATION_REVISION: operation.expectedRevision } });
  } catch (error) {
    failure = error;
  }
  const finished = withMutationAuthority(() => {
    const active = readActiveOperation(context.commonDir);
    if (!active || active.operationId !== operation.operationId || active.generation !== operation.generation) {
      throw new FactoryError("supervised operation changed before completion", 3);
    }
    updateOperation(context.commonDir, operation.operationId, operation.generation, active.expectedRevision, () => undefined, fence);
    return active;
  });
  if (finished.cancelRequested) throw new FactoryError("operation cancelled after its workers stopped", 130);
  if (failure) throw failure;
  output({ operationId: operation.operationId, finished: true });
}

function guardedWrite<T>(action: () => T, token?: { "operation-id"?: string; generation?: string; revision?: string },
  message = "factory: publish coordinator update"): T {
  const active = readActiveOperation(context.commonDir);
  if (active && (!token?.["operation-id"] || !token.generation || !token.revision
    || active.operationId !== token["operation-id"] || active.generation !== Number(token.generation)
    || active.expectedRevision !== token.revision)) {
    throw new FactoryError(`coordinator busy with operation ${active.operationId}; matching operation identity and revision are required`, 3);
  }
  if (!active && token?.["operation-id"]) throw new FactoryError("operation token is stale; no matching active operation exists", 3);
  return withMutationAuthority(() => withWriterLock(context.commonDir, (owner) => {
    const current = readActiveOperation(context.commonDir);
    const revision = git(["rev-parse", "HEAD"]).out;
    const expectedRevision = current ? token?.revision : context.sourceRevision;
    validateCoordinator(context.commonDir, ROOT, coordinatorBranch(), expectedRevision);
    verifyFactoryCheckpoint(context.commonDir, ROOT);
    if (current) {
      verifyOperationOwner(current);
      if (!token?.["operation-id"] || current.operationId !== token["operation-id"] || current.generation !== Number(token.generation)
        || current.expectedRevision !== token.revision || revision !== token.revision || expectedRevision !== revision) {
        throw new FactoryError(`coordinator busy with operation ${current.operationId}; matching operation identity and revision are required`, 3);
      }
    } else if (revision !== context.sourceRevision || expectedRevision !== revision) throw new FactoryError("coordinator HEAD changed; re-read before writing", 3);
    const changes = { paths: new Set<string>(), messages: [] as Array<() => void> };
    publication = changes;
    const revisionBefore = git(["rev-parse", "HEAD"]).out;
    try {
      const result = action();
      publishProjections(message, changes.paths);
      if (changes.paths.size) publishFactoryCheckpoint(coordinatorPaths(context.commonDir).stateDir, ROOT);
      if (current) {
        advanceOperationRevisionUnderLock(context.commonDir, owner, current.operationId, current.generation,
          current.expectedRevision, git(["rev-parse", "HEAD"]).out, { checkout: ROOT, expectedBranch: coordinatorBranch() });
      }
      for (const emit of changes.messages) emit();
      return result;
    } catch (error) {
      if (git(["rev-parse", "HEAD"]).out === revisionBefore) rollbackUnpublishedProjections(changes.paths, revisionBefore);
      throw error;
    } finally {
      publication = undefined;
    }
  }));
}

function rollbackUnpublishedProjections(paths: Set<string>, revision: string): void {
  for (const path of paths) {
    if (!path.startsWith("factory/") || path.split("/").includes("..")) {
      throw new FactoryError(`cannot safely roll back an unexpected projection path: ${path}`, 3);
    }
    const trackedAtStart = git(["cat-file", "-e", `${revision}:${path}`], { allowFail: true }).ok;
    if (trackedAtStart) {
      git(["restore", `--source=${revision}`, "--staged", "--worktree", "--", `:(literal)${path}`]);
      continue;
    }
    git(["rm", "--cached", "--force", "--ignore-unmatch", "--", `:(literal)${path}`], { allowFail: true });
    const absolute = resolve(ROOT, path);
    if (existsSync(absolute)) unlinkSync(absolute);
  }
}

function isCancellation(error: unknown): boolean {
  const child = error as { signal?: string; status?: number } | null;
  return child?.signal === "SIGINT";
}

// ---------- dispatch ----------

/** Where each command takes its free text; --text-file fills the same place without a shell in between. */
const TEXT_ARGUMENT: Record<string, "content" | "item" | "body" | number> = {
  "spec-accept": "content", "kaizen-add": "item", add: "body", set: 2, log: 2, "human-approve": 2,
};

function readTextFile(path: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path === "-" ? 0 : resolve(path));
  } catch (error) {
    usage(`cannot read --text-file ${path}: ${(error as Error).message}`);
  }
  const text = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(text)) || text.includes("\0")) usage("--text-file must be NUL-free UTF-8");
  if (!text.trim()) usage("--text-file is empty");
  return text;
}

function dispatch(): void {
  const parsed = parseArgs({ allowPositionals: true, tokens: true, options: {
    ...addOptions, root: { type: "string" }, file: { type: "string" }, "policy-digest": { type: "string" },
    content: { type: "string" }, item: { type: "string" }, "text-file": { type: "string" },
    "as-of": { type: "string" },
    actor: { type: "string" }, "resolution-file": { type: "string" }, "source-digest": { type: "string" }, "source-revision": { type: "string" },
    "operation-id": { type: "string" }, generation: { type: "string" }, revision: { type: "string" },
    "child-pid": { type: "string" }, "supervisor-pid": { type: "string" },
    "target-root": { type: "string" }, nonce: { type: "string" }, checkpoint: { type: "string" },
    "dry-run": { type: "boolean" }, check: { type: "boolean" }, write: { type: "boolean" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    "re-register": { type: "boolean" }, "reconciled-head": { type: "string" }, path: { type: "string" },
  } });
  const { values } = parsed;
  const [command, ...rest] = parsed.positionals;
  if (values.help || !command && !parsed.tokens.length) {
    console.log(`Usage: factory <command> [args] [--root <checkout>] [--policy-digest <digest>] [--json] [--dry-run]\nCommands: ${[...READS, ...WRITES].join(", ")}`);
    return;
  }
  if (!command || ![...READS, ...WRITES].includes(command)) usage(`unknown command: ${command ?? "(none)"}; use --help`);
  if (command !== "add" && Object.keys(addOptions).some((key) => Object.hasOwn(values, key))) usage(`unexpected option for ${command}`);
  if (command !== "migrate-ledger" && ["actor", "resolution-file", "source-digest", "source-revision", "check", "write"].some((key) => Object.hasOwn(values, key))) {
    usage("--actor, --resolution-file, --source-digest, --source-revision, --check and --write are only supported by migrate-ledger");
  }
  if (command !== "spec-accept" && Object.hasOwn(values, "content")) usage("--content is only supported by spec-accept");
  if (command !== "kaizen-add" && Object.hasOwn(values, "item")) usage("--item is only supported by kaizen-add");
  if (values["text-file"] !== undefined) {
    const place = TEXT_ARGUMENT[command];
    if (place === undefined) usage(`--text-file is only supported by ${Object.keys(TEXT_ARGUMENT).join(", ")}`);
    if (typeof place === "string" ? values[place] !== undefined : rest.length > place) usage("provide the text or --text-file, not both");
    if (place === "body" && values["body-file"] !== undefined) usage("provide --body-file or --text-file, not both");
    if (typeof place === "number" && rest.length < place) usage(`wrong number of arguments for ${command}; use --help`);
    const text = readTextFile(values["text-file"]);
    // A spec keeps its final newline; everything else is a value, not a file.
    if (place === "content") values.content = text;
    else if (place === "item") values.item = text.trimEnd();
    else if (place === "body" && values.title === undefined) {
      // Like a commit message: the first line is the title, the rest the request.
      const [title, ...body] = text.trim().split("\n");
      values.title = title!.trim();
      values.body = body.join("\n").trim();
    } else if (place === "body") values.body = text;
    else rest.push(text.trimEnd());
  }
  if (command !== "coordinator-register" && ["re-register", "reconciled-head"].some((key) => Object.hasOwn(values, key))) {
    usage("--re-register and --reconciled-head are only supported by coordinator-register");
  }
  if (values.path !== undefined && command !== "ledger-init") usage("--path is only supported by ledger-init");
  if (values.file !== undefined && command !== "config") usage("--file is only supported by config");
  if (values["as-of"] !== undefined && command !== "report") usage("--as-of is only supported by report");
  dryRun = values["dry-run"] ?? false;
  jsonOutput = values.json ?? false;
  const write = WRITES.includes(command);
  const migrationModeCount = command === "migrate-ledger" ? [dryRun, values.check ?? false, values.write ?? false].filter(Boolean).length : 0;
  if (command === "migrate-ledger" && migrationModeCount !== 1) usage("migrate-ledger requires exactly one of --dry-run, --check or --write");
  if (command === "migrate-ledger" && !values.actor?.trim() && !values.check) usage("migrate-ledger requires --actor");
  if (command === "migrate-ledger" && values.write && (!/^sha256:[a-f0-9]{64}$/.test(values["source-digest"] ?? "") ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(values["source-revision"] ?? ""))) {
    usage("migrate-ledger --write requires the --source-digest and --source-revision returned by --dry-run");
  }
  if (command === "migrate-ledger" && !values.write && (values["source-digest"] !== undefined || values["source-revision"] !== undefined)) {
    usage("--source-digest and --source-revision are only supported by migrate-ledger --write");
  }
  const migrationRead = command === "migrate-ledger" && (dryRun || values.check);
  const mutates = write && !dryRun && !migrationRead;
  const operationControl = command.startsWith("operation-");
  const supervisorControl = command === "operation-begin" || command === "operation-resume";
  const controlWrite = operationControl || (write && command.startsWith("coordinator-"));
  if (controlWrite && dryRun) usage(`${command} does not support --dry-run`);
  if (supervisorControl && values["supervisor-pid"] !== String(process.ppid)) {
    usage(`${command} requires --supervisor-pid matching its live parent; use operation-exec for supervised work`);
  }
  if (!supervisorControl && values["supervisor-pid"] !== undefined) usage("unexpected --supervisor-pid");
  if (command === "coordinator-release" ? !values["target-root"]?.trim() : values["target-root"] !== undefined) {
    usage("coordinator-release requires --target-root; other commands do not accept it");
  }
  if (command === "coordinator-accept") {
    if (!values.nonce || !/^[a-f0-9-]{32,36}$/i.test(values.nonce) || !values.checkpoint
      || !/^sha256:[a-f0-9]{64}$/.test(values.checkpoint)) usage("coordinator-accept requires a valid --nonce and --checkpoint");
  } else if (values.nonce !== undefined || values.checkpoint !== undefined) {
    usage("--nonce and --checkpoint are only supported by coordinator-accept");
  }
  const typedWrite = ["spec-accept", "kaizen-add"].includes(command);
  // Inside `operation-exec` the CLI exports the operation token to its child; use it when no flags were given.
  // verifyOperationOwner still requires the caller to be the owner or its direct child.
  if (typedWrite && !values["operation-id"] && !values.generation && !values.revision
    && process.env.FACTORY_OPERATION_ID && process.env.FACTORY_OPERATION_GENERATION && process.env.FACTORY_OPERATION_REVISION) {
    values["operation-id"] = process.env.FACTORY_OPERATION_ID;
    values.generation = process.env.FACTORY_OPERATION_GENERATION;
    values.revision = process.env.FACTORY_OPERATION_REVISION;
  }
  if (jsonOutput && write && !dryRun && !migrationRead && !controlWrite && !typedWrite && command !== "ledger-init") usage("--json is supported for reads and coordinator controls only");
  if (["operation-handoff", "operation-resume", "operation-cancel", "operation-finish",
    "operation-child-register", "operation-child-unregister"].includes(command)
    && (!values["operation-id"] || !values.generation || !values.revision || !/^\d+$/.test(values.generation)
      || !/^[a-f0-9]{40,64}$/.test(values.revision))) {
    usage(`${command} requires --operation-id, --generation, and a full --revision`);
  }
  if (["set", "add", "log", "human-approve", "merge", "record-merge", "commit-ledger", "spec-accept", "kaizen-add"].includes(command)
    && (values["operation-id"] || values.generation || values.revision)
    && (!values["operation-id"] || !values.generation || !values.revision || !/^\d+$/.test(values.generation)
      || !/^[a-f0-9]{40,64}$/.test(values.revision))) {
    usage(`${command} operation token requires --operation-id, --generation, and a full --revision`);
  }
  if (typedWrite && !dryRun && (!values["operation-id"] || !values.generation || !values.revision
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(values["operation-id"])
    || !/^\d+$/.test(values.generation) || !Number.isSafeInteger(Number(values.generation)) || Number(values.generation) < 1
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(values.revision))) {
    usage(`${command} requires --operation-id, --generation, and a full --revision`);
  }
  const minimum = ({ show: 1, "escalation-check": 1, baseline: 2, set: 2, log: 2, "human-approve": 3, merge: 2, "record-merge": 3, "operation-exec": 1,
    "spec-accept": 1, "kaizen-add": 1 } as Record<string, number>)[command] ?? 0;
  const maximum = ({ next: 1, log: 3, set: Infinity, "commit-ledger": Infinity, "operation-exec": Infinity } as Record<string, number>)[command] ?? minimum;
  if (rest.length < minimum || rest.length > maximum) usage(`wrong number of arguments for ${command}; use --help`);
  if (["show", "set", "log", "merge", "record-merge", "spec-accept", "kaizen-add"].includes(command) && !/^T-\d{3,}$/.test(rest[0])) usage("expected a ticket ID (T-###)");
  if (command === "next" && rest.length && (!/^\d+$/.test(rest[0]) || !Number.isSafeInteger(Number(rest[0])) || Number(rest[0]) < 1)) {
    usage("next expects a positive integer");
  }
  const envDigest = process.env.FACTORY_POLICY_DIGEST;
  const expected = values["policy-digest"] ?? envDigest;
  if (expected !== undefined && !/^sha256:[a-f0-9]{64}$/.test(expected)) usage("invalid policy digest (expected sha256:<64 hex digits>)");
  if (envDigest !== undefined && values["policy-digest"] !== undefined && expected !== envDigest) {
    throw new FactoryError("conflicting policy digest pins", 3);
  }
  const accepting = command === "coordinator-accept";
  if (command === "ledger-init" && !dryRun) restoreLedgerWorktree(resolve(values.root ?? process.cwd()));
  context = resolveContext({ root: values.root, file: values.file, handoverAcceptance: accepting,
    allowUnregistered: READS.includes(command) || migrationRead || ["coordinator-register", "ledger-init"].includes(command) || accepting });
  ROOT = context.coordinatorRoot;
  CODE = context.codeRoot;
  TICKETS = join(ROOT, "factory/tickets");
  SPECS = join(ROOT, "factory/specs");
  RUNS = join(ROOT, "factory/runs");
  effective = loadPolicy(CODE, expected);
  config = effective.policy;
  // `config` and `coordinator-status` still answer, so the hooks and the operator can see the state.
  if (!["config", "coordinator-status", "ledger-init", "coordinator-accept"].includes(command)) {
    const on = context.registration?.branch;
    if (config.ledger && on !== config.ledger.branch) {
      throw new FactoryError(`the records are not on ${config.ledger.branch} yet; run factory ledger-init from ${CODE}`, 3);
    }
    if (!config.ledger && CODE !== ROOT) {
      throw new FactoryError(`the records are on ${on ?? "a ledger branch"}, but ${effective.path} sets no ledger`, 3);
    }
  }
  for (const warning of effective.warnings) warn(warning);
  pending = reconciliation(context.commonDir);
  if (existsSync(join(ROOT, "factory/.lock"))) pending.push("factory/.lock");
  if (pending.length) warn(`pending reconciliation: ${pending.join(", ")}; no recovery attempted`);
  if (mutates) {
    // With a ledger branch the line runs from the main checkout and its records land in the ledger's.
    const writers = config.ledger ? [ROOT, CODE] : [ROOT];
    if (!writers.includes(context.checkoutRoot) || !context.cwdRoot || !writers.includes(context.cwdRoot)) {
      throw new FactoryError(`writes must run from the coordinator checkout at ${writers.join(" or ")}`, 3);
    }
    // Policy and code are in the person's checkout, which may be on any branch: only the default branch's policy counts.
    if (config.ledger && !policyMatchesDefault()) {
      throw new FactoryError(`${effective.path} differs from the one on ${config.defaultBranch}; writes use only that policy`, 3);
    }
    if (pending.length) throw new FactoryError("reconcile pending state in the coordinator before writing", 3);
    if (!["coordinator-register", "ledger-init"].includes(command) && !accepting) {
      validateCoordinator(context.commonDir, ROOT, coordinatorBranch());
    }
  }
  const coordinatorFence = { checkout: ROOT, expectedBranch: coordinatorBranch() };
  const execute = () => { switch (command) {
    case "config":
      output({ checkoutRoot: context.checkoutRoot, coordinatorRoot: ROOT, codeRoot: CODE, editedPath: context.editedPath ?? null,
        configPath: effective.path, overridePath: effective.overridePath, policy: config,
        policyDigest: effective.digest, sessionPolicyPinned: envDigest !== undefined, pendingReconciliation: pending,
        sourceRevision: context.sourceRevision, snapshot: !context.registration });
      break;
    case "coordinator-status": {
      const slots = readOperationStatus(context.commonDir);
      output({ registration: readRegistration(context.commonDir) ?? null,
        activeOperation: slots.active ?? null, handoffs: slots.handoffs, authority: context.authority ?? null,
        effectiveCapacity: 1, configuredMaxParallel: config.maxParallel, statePath: coordinatorPaths(context.commonDir).stateDir });
      break;
    }
    case "coordinator-register":
      output({ registration: registerCoordinator(context.commonDir, ROOT, coordinatorBranch(),
        { reRegister: values["re-register"], reconciledHead: values["reconciled-head"] }),
        effectiveCapacity: 1, configuredMaxParallel: config.maxParallel });
      break;
    case "coordinator-release":
      output({ handover: releaseCoordinatorHandover(context.commonDir, ROOT, coordinatorBranch(),
        resolve(values["target-root"]!), effective.digest) });
      break;
    case "coordinator-accept":
      output({ registration: acceptCoordinatorHandover(context.commonDir, ROOT, coordinatorBranch(),
        values.nonce!, values.checkpoint!, effective.digest) });
      break;
    case "operation-begin":
      output({ operation: reserveOperation(context.commonDir, context.sourceRevision, { ...coordinatorFence, ownerPid: process.ppid }) });
      break;
    case "operation-exec":
      executeSupervised(rest[0], rest.slice(1));
      break;
    case "operation-handoff":
      output({ operation: handoffOperation(context.commonDir, values["operation-id"]!, Number(values.generation),
        values.revision!, { ...coordinatorFence, requireOwner: true }) });
      break;
    case "operation-resume":
      output({ operation: resumeOperation(context.commonDir, values["operation-id"]!, Number(values.generation),
        values.revision!, ROOT, coordinatorBranch(), process.ppid) });
      break;
    case "operation-finish":
      updateOperation(context.commonDir, values["operation-id"]!, Number(values.generation), values.revision!,
        () => undefined, { ...coordinatorFence, requireOwner: true });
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
    case "spec-accept":
      if (dryRun) acceptSpec(rest[0], values.content ?? "");
      else guardedWrite(() => acceptSpec(rest[0], values.content ?? ""), values);
      break;
    case "kaizen-add":
      if (dryRun) addKaizen(rest[0], values.item ?? "");
      else guardedWrite(() => addKaizen(rest[0], values.item ?? ""), values);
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
    case "baseline":
      baseline(rest[0], rest[1]);
      break;
    case "escalation-check":
      escalationCheck(rest[0]);
      break;
    case "merge":
      if (dryRun) merge(rest[0], rest[1]);
      else merge(rest[0], rest[1], values);
      break;
    case "record-merge":
      if (dryRun) recordMerge(rest[0], rest[1], rest[2]);
      else guardedWrite(() => recordMerge(rest[0], rest[1], rest[2]), values, `factory: ${rest[0]} merged`);
      break;
    case "ledger-init":
      if (dryRun) preview(command, { ...planLedger(context.checkoutRoot, context.commonDir, config, values.path, false) });
      else output({ ledger: initLedger(context.checkoutRoot, context.commonDir, config, values.path) });
      break;
    case "commit-ledger":
      if (dryRun) preview(command, { paths: ["factory/"], message: rest.join(" ") || "factory: update ledger" });
      else guardedWrite(() => writeResult(() => console.log("nothing to commit")), values);
      break;
    case "report":
      report(values["as-of"]);
      break;
    case "migrate-ledger": {
      let resolutions: Record<string, string> = {};
      if (values["resolution-file"]) {
        try {
          const value = JSON.parse(readFileSync(resolve(ROOT, values["resolution-file"]!), "utf8")) as unknown;
          if (!value || typeof value !== "object" || Array.isArray(value) ||
            Object.values(value).some((entry) => typeof entry !== "string" || !entry.trim())) {
            usage("--resolution-file must map exact discrepancy keys to non-empty operator decisions");
          }
          resolutions = value as Record<string, string>;
        } catch (error) {
          if (error instanceof FactoryError) throw error;
          throw new FactoryError(`cannot read discrepancy resolutions: ${(error as Error).message}`, 2);
        }
      }
      const existingHistory = values.check ? readHistory(join(ROOT, "factory/history/v1")) : undefined;
      const snapshotActor = existingHistory?.[0]?.actor ?? values.actor;
      if (!snapshotActor) usage("migrate-ledger needs --actor when no migration history exists");
      const snapshotTime = existingHistory?.[0]?.recordedAt ?? now();
      const frozenRevision = existingHistory?.[0]?.payload.sourceRevision as string | undefined;
      const plan = withDiscrepancyResolutions(planLegacyMigration(ROOT, snapshotActor!, snapshotTime, frozenRevision), resolutions);
      const summary = { sourceRevision: plan.sourceRevision, sourceDigest: plan.sourceDigest, inventory: plan.inventory,
        ticketCount: plan.ticketCount, runCount: plan.runCount, specCount: plan.specCount,
        eventCount: (plan.snapshot.payload.events as unknown[]).length,
        explicitUnknownCount: (plan.snapshot.payload.unknowns as unknown[]).length,
        baselineCensus: plan.snapshot.payload.baselineCensus,
        discrepancies: plan.discrepancies, unresolved: plan.unresolved ?? [], historyPath: "factory/history/v1/00000000.json" };
      if (dryRun) { output({ mode: "dry-run", ...summary }); break; }
      if (values.check) {
        const history = checkMigratedLedger(ROOT, plan);
        if (plan.discrepancies.some((item) => !(item as typeof item & { resolution?: string }).resolution)) {
          throw new FactoryError("migration history contains unresolved source discrepancies", 3);
        }
        output({ mode: "check", ...summary, records: history.length, tailDigest: history.at(-1)!.digest });
        break;
      }
      if (plan.unresolved?.length) throw new FactoryError(`record operator resolutions for discrepancies: ${plan.unresolved.join("; ")}`, 3);
      if (plan.sourceDigest !== values["source-digest"] || plan.sourceRevision !== values["source-revision"]) {
        throw new FactoryError("migration source revision or digest differs from the dry-run; rerun migrate-ledger --dry-run", 3);
      }
      verifyLegacyMigrationSource(ROOT, plan);
      guardedWrite(() => {
        verifyLegacyMigrationSource(ROOT, plan);
        const path = writeMigrationGenesis(ROOT, plan.snapshot);
        publication?.paths.add(relative(ROOT, path));
        output({ mode: "write", ...summary, digest: plan.snapshot.digest });
      }, values, "factory: bootstrap immutable history genesis");
      break;
    }
  } };
  if (operationControl && command !== "operation-exec") withMutationAuthority(execute);
  else execute();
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
