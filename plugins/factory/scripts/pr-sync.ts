// factory pr-sync [--root <checkout>] [--dry-run] [--json]
//
// ADR 007. Opens a pull request for every ticket waiting on a person and turns each
// decided pull request into the ledger: merged on GitHub -> `human-approve` + `merge`
// of the GitHub merge commit; closed -> `set rejected` (+ `kaizen-add`). Every ledger
// write goes through the factory CLI as a child process, so the coordinator, policy
// and merge checks stay the single path. With a ledger branch (ADR 010) nothing is merged or
// pushed to the default branch: the merge is recorded, and the ledger branch is pushed. Needs `git` and an authenticated `gh`.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_STALE_MINUTES, STUCK_LABEL, issueBody, issueTitle, readMarker, rejectReason, stuckState } from "./stuck.ts";
import { decide, planTicket, prBody, readDirectives, type PullRequestState, type RunEvent } from "./pr-flow.ts";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

interface Envelope<T> { contractVersion: number; data: T; warnings: string[] }
interface Outcome { id: string; result: string; detail?: string; url?: string; error?: boolean }

class StepError extends Error {}

const { values } = parseArgs({ options: {
  root: { type: "string" }, "dry-run": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
} });
if (values.help) {
  console.log("Usage: factory pr-sync [--root <checkout>] [--dry-run] [--json]");
  process.exit(0);
}
const dryRun = values["dry-run"] ?? false;
let ROOT = resolve(values.root ?? process.cwd());
// Git and gh run where the code is: the repository's push hooks need it.
let CODE = ROOT;

// Only these read commands (a subset of READS in cli.ts) get a deadline. Every other command writes the ledger
// or holds a coordinator reservation (`merge` runs policy checks), and a timed-out write can stop partway through,
// so those run untimed.
const READ_COMMANDS = new Set(["config", "board", "show", "escalation-check", "coordinator-status"]);

function factory(args: string[], { allowFail, untimed }: { allowFail?: boolean; untimed?: boolean } = {}):
  { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", CLI, ...args], {
    cwd: ROOT, encoding: "utf8", env: process.env,
    timeout: !untimed && READ_COMMANDS.has(args[0]!) ? 600_000 : undefined,
  });
  if (result.error) throw result.error;
  const outcome = { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  if (outcome.status !== 0 && !allowFail) {
    throw new StepError(`factory ${args[0]} failed (exit ${outcome.status}): ${outcome.stderr.trim() || outcome.stdout.trim()}`);
  }
  return outcome;
}

function factoryJson<T>(args: string[], options: { untimed?: boolean } = {}): T {
  const envelope = JSON.parse(factory([...args, "--json"], options).stdout) as Envelope<T>;
  if (envelope.contractVersion !== 1) throw new StepError(`unexpected factory contract version ${envelope.contractVersion}`);
  return envelope.data;
}

function isTimeout(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
}

function run(command: string, args: string[], input?: string): string {
  try {
    return execFileSync(command, args, { cwd: CODE, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 120_000,
      env:{ ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } }).trimEnd();
  } catch (error) {
    if (isTimeout(error)) throw error;
    const err = error as { stderr?: string; stdout?: string; message: string };
    throw new StepError(`${command} ${args.slice(0, 2).join(" ")} failed: ${(err.stderr || err.stdout || err.message).trim()}`);
  }
}

const git = (...args: string[]) => run("git", ["-c", "core.fsmonitor=false", ...args]);
const gh = (...args: string[]) => run("gh", args);

function succeeds(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, { cwd: CODE, stdio: "ignore", timeout: 120_000 });
  // A hung probe is an operational failure, not a negative answer.
  if (isTimeout(result.error)) throw result.error;
  return result.status === 0;
}

interface Policy { defaultBranch: string; pullRequests?: { remote: string; branchPrefix: string }; ledger?: { branch: string } }
interface ShowData { ticket: { id: string; title: string; status: string }; markdown: string; spec: string | null;
  run: { events: RunEvent[] } | null }

const outcomes: Outcome[] = [];

function finish(): never {
  if (values.json) console.log(JSON.stringify({ contractVersion: 1, data: { dryRun, outcomes }, warnings: [] }, null, 2));
  else for (const outcome of outcomes) {
    console.log(`${outcome.id}  ${outcome.result}${outcome.detail ? `: ${outcome.detail}` : ""}${outcome.url ? ` ${outcome.url}` : ""}`);
  }
  process.exit(outcomes.some((outcome) => outcome.error) ? 1 : 0);
}

// A failed run-level read ends the run with the JSON summary (and exit 1) instead of an uncaught exception.
function readOrFinish<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    outcomes.push({ id: "-", result: "error reading factory state", detail: describeError(error), error: true });
    finish();
  }
}

const config = readOrFinish(() => factoryJson<{ coordinatorRoot: string; codeRoot: string; policy: Policy }>(["config"]));
ROOT = config.coordinatorRoot;
CODE = config.codeRoot;
const policy = config.policy;

if (!policy.pullRequests) {
  outcomes.push({ id: "-", result: "pull requests are disabled (factory/config.json has no pullRequests)" });
  finish();
}
const { remote, branchPrefix } = policy.pullRequests!;
const main = policy.defaultBranch;
const tracking = `refs/remotes/${remote}/${main}`;

const status = readOrFinish(() => factoryJson<{ activeOperation: unknown }>(["coordinator-status"]));
if (status.activeOperation) {
  outcomes.push({ id: "-", result: "coordinator busy with an operation; try again later", error: true });
  finish();
}
if (!dryRun) {
  let authenticated: boolean;
  try {
    authenticated = succeeds("gh", ["auth", "status"]);
  } catch (error) {
    outcomes.push({ id: "-", result: "error checking gh authentication", detail: describeError(error), error: true });
    finish();
  }
  if (!authenticated) {
    outcomes.push({ id: "-", result: "gh is not authenticated; run gh auth login", error: true });
    finish();
  }
}

function fetchDefault(): void {
  git("fetch", "--quiet", "--no-tags", remote, `+refs/heads/${main}:${tracking}`);
}

function show(id: string): ShowData {
  return factoryJson<ShowData>(["show", id]);
}

function logEvent(id: string, stage: string, payload: Record<string, unknown>): void {
  factory(["log", id, stage, JSON.stringify(payload)]);
}

// ---------- decisions ----------

function closedBy(number: number): string | undefined {
  try {
    return gh("api", `repos/{owner}/{repo}/issues/${number}`, "--jq", ".closed_by.login") || undefined;
  } catch (error) {
    if (isTimeout(error)) throw error;
    return undefined;
  }
}

function lastJson(stdout: string): { result?: string } {
  const start = stdout.lastIndexOf("\n{") + 1;
  try {
    return JSON.parse(stdout.slice(start)) as { result?: string };
  } catch {
    return {};
  }
}

function settle(id: string, prNumber: number, url: string): void {
  const state = JSON.parse(gh("pr", "view", String(prNumber), "--json",
    "number,url,state,createdAt,mergedAt,closedAt,headRefOid,mergeCommit,mergedBy,comments")) as PullRequestState;
  if (state.state === "OPEN") {
    outcomes.push({ id, result: `awaiting review in PR #${prNumber}`, url });
    return;
  }
  const decision = decide(state, state.state === "CLOSED" ? closedBy(prNumber) : undefined)!;
  const event = { number: decision.number, decision: decision.decision, by: decision.by, head: decision.head,
    latencyMinutes: decision.latencyMinutes, reason: decision.reason,
    ...(decision.reviewMinutes !== undefined ? { reviewMinutes: decision.reviewMinutes } : {}) };
  if (dryRun) {
    outcomes.push({ id, result: `would record ${decision.decision.toLowerCase()} PR #${prNumber}`, detail: decision.reason, url });
    return;
  }

  // `pr-decision` ends polling, so it is logged only once the ticket's own state change has
  // succeeded. A failure before that leaves it unlogged and the next pr-sync retries.
  if (decision.decision === "CLOSED") {
    factory(["set", id, "rejected", decision.reason]);
    logEvent(id, "pr-decision", event);
    if (decision.kaizen) {
      // The ticket is rejected now, so a failed kaizen cannot be retried; report it instead of hiding it.
      try {
        addKaizen(id, decision.kaizen);
      } catch (error) {
        outcomes.push({ id, result: "rejected, but the kaizen item was not filed",
          detail: `${describeError(error)} (item: ${decision.kaizen})`, url, error: true });
        return;
      }
    }
    outcomes.push({ id, result: "rejected", detail: decision.reason, url });
    return;
  }

  // Merged on GitHub: bring GitHub's merge commit through the factory's own merge path.
  fetchDefault();
  const commit = decision.mergeCommit!;
  if (!succeeds("git", ["cat-file", "-e", `${commit}^{commit}`])) {
    throw new StepError(`merge commit ${commit} of PR #${prNumber} is not reachable from ${remote}/${main}`);
  }
  if (policy.ledger) {
    factory(["record-merge", id, commit, decision.reason]);
    logEvent(id, "pr-decision", event);
    outcomes.push({ id, result: "merged", detail: `PR #${prNumber} by ${decision.by}, ${decision.latencyMinutes} min`, url });
    return;
  }
  if (!alreadyApproved(id, commit)) factory(["human-approve", id, commit, decision.reason]);
  const merged = factory(["merge", id, commit], { allowFail: true });
  const result = lastJson(merged.stdout).result;
  if (merged.status === 0) {
    logEvent(id, "pr-decision", event);
    outcomes.push({ id, result: "merged", detail: `PR #${prNumber} by ${decision.by}, ${decision.latencyMinutes} min`, url });
    return;
  }
  const why = merged.status === 3 && result === "conflict"
    ? `merged on GitHub in PR #${prNumber}, but it conflicts with the coordinator's ${main}; merge ${remote}/${main} into ${main} and re-register`
    : merged.status === 4
      ? `merged on GitHub in PR #${prNumber}, but checks fail on the coordinator's ${main} after merging`
      : undefined;
  if (!why) throw new StepError(`factory merge failed (exit ${merged.status}): ${merged.stderr.trim() || merged.stdout.trim()}`);
  factory(["set", id, "needs-human", why]);
  logEvent(id, "pr-decision", event);
  outcomes.push({ id, result: "needs human", detail: why, url, error: true });
}

/** A retry after a failed `merge` must not repeat a `human-approve` that already succeeded. */
function alreadyApproved(id: string, commit: string): boolean {
  const data = show(id);
  const approval = (data.run?.events ?? []).findLast((item) => item.stage === "human-approval");
  return data.ticket.status === "approved" && approval?.candidate === commit;
}

function addKaizen(id: string, item: string): void {
  // kaizen-add is a typed write: it needs an operation that this process owns.
  const begun = JSON.parse(factory(["operation-begin", "--supervisor-pid", String(process.pid), "--json"]).stdout) as
    Envelope<{ operation: { operationId: string; generation: number; expectedRevision: string } }>;
  const { operationId, generation } = begun.data.operation;
  const revision = begun.data.operation.expectedRevision;
  const finish = () => {
    // Untimed: a deadline here could abandon the operation before operation-finish runs.
    const current = factoryJson<{ activeOperation: { operationId: string; generation: number; expectedRevision: string } | null }>(
      ["coordinator-status"], { untimed: true }).activeOperation;
    if (current?.operationId === operationId) {
      factory(["operation-finish", "--operation-id", operationId, "--generation", String(current.generation),
        "--revision", current.expectedRevision, "--json"]);
    }
  };
  try {
    factory(["kaizen-add", id, "--item", item, "--operation-id", operationId, "--generation", String(generation),
      "--revision", revision, "--json"]);
  } catch (error) {
    // The kaizen-add failure is the one to report; a failed finish is attached to it.
    try { finish(); }
    catch (finishError) { if (error instanceof Error) error.cause ??= finishError; }
    throw error;
  }
  finish();
}

// ---------- opening ----------

let defaultPushed = false;

function publishDefault(): void {
  // The PR diff is computed against the remote default branch, so it must already contain
  // the coordinator's ledger commits; otherwise every PR shows factory/ noise.
  if (defaultPushed) return;
  fetchDefault();
  const local = git("rev-parse", `refs/heads/${main}`);
  const upstream = git("rev-parse", tracking);
  if (local !== upstream) {
    if (!succeeds("git", ["merge-base", "--is-ancestor", upstream, local])) {
      throw new StepError(`${remote}/${main} has commits the coordinator's ${main} lacks; merge ${remote}/${main} into ${main}, `
        + "run factory coordinator-register --re-register --reconciled-head <HEAD>, then pr-sync again");
    }
    git("push", "--quiet", remote, `refs/heads/${main}:refs/heads/${main}`);
  }
  defaultPushed = true;
}

/** With a ledger branch the default branch is never pushed, so a build on unpublished commits cannot be shown alone. */
function assertPublishedBase(candidate: string): void {
  fetchDefault();
  const base = git("merge-base", `refs/heads/${main}`, candidate);
  if (!succeeds("git", ["merge-base", "--is-ancestor", base, tracking])) {
    throw new StepError(`the build starts from ${main} commits that are not on ${remote}/${main} (${base.slice(0, 12)}); `
      + "get them merged through a pull request first, then pr-sync again");
  }
}

/** The records' only copy off this machine. Fast-forward only; a failure never blocks a decision. */
function publishLedger(branch: string): void {
  const local = git("rev-parse", `refs/heads/${branch}`);
  const pushed = succeeds("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`])
    ? git("rev-parse", `refs/remotes/${remote}/${branch}`) : undefined;
  if (local !== pushed) git("push", "--quiet", remote, `refs/heads/${branch}:refs/heads/${branch}`);
}

function open(id: string, data: ShowData, branch: string): void {
  const candidate = git("rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`);
  const head = `${branchPrefix}${id}`;
  const escalation = factoryJson<{ ok?: boolean; mustEscalate?: boolean; reasons?: string[] }>(["escalation-check", candidate]);
  const body = prBody({ id, title: data.ticket.title, status: data.ticket.status, ticketMarkdown: data.markdown, spec: data.spec,
    events: data.run?.events ?? [], candidate,
    escalation: escalation.mustEscalate === undefined ? null : { mustEscalate: escalation.mustEscalate, reasons: escalation.reasons ?? [] } });
  const title = `${id}: ${data.ticket.title}`;
  if (dryRun) {
    outcomes.push({ id, result: `would open a PR from ${head} at ${candidate.slice(0, 12)}`, detail: title });
    return;
  }
  if (policy.ledger) assertPublishedBase(candidate);
  else publishDefault();
  git("push", "--quiet", remote, `${candidate}:refs/heads/${head}`);
  // A previous run may have created the PR and failed before logging it; adopt that PR instead of
  // opening a second one for the same head.
  const existing = (JSON.parse(gh("pr", "list", "--head", head, "--state", "all", "--json", "number,url,headRefOid")) as
    Array<{ number: number; url: string; headRefOid: string }>).filter((item) => item.headRefOid === candidate);
  let created = existing.sort((first, second) => second.number - first.number)[0];
  const adopted = created !== undefined;
  if (!created) {
    const dir = mkdtempSync(join(tmpdir(), "factory-pr-"));
    let url: string;
    try {
      writeFileSync(join(dir, "body.md"), body);
      url = gh("pr", "create", "--base", main, "--head", head, "--title", title, "--body-file", join(dir, "body.md"))
        .split("\n").filter(Boolean).at(-1)!;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    created = JSON.parse(gh("pr", "view", url, "--json", "number,url,headRefOid")) as { number: number; url: string; headRefOid: string };
  }
  if (created.headRefOid !== candidate) throw new StepError(`PR ${created.url} head ${created.headRefOid} is not the candidate ${candidate}`);
  logEvent(id, "pr", { number: created.number, url: created.url, branch: head, head: candidate });
  outcomes.push({ id, result: `PR #${created.number} ${adopted ? "adopted" : "opened"}`, url: created.url });
}

// ---------- stuck tickets (issues) ----------

interface Issue { number: number; url: string; state: "OPEN" | "CLOSED"; body: string; comments?: Array<{ body: string; createdAt: string }> }

let labelReady = false;

function withBodyFile<T>(body: string, action: (file: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "factory-issue-"));
  try {
    writeFileSync(join(dir, "body.md"), body);
    return action(join(dir, "body.md"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function comment(number: number, body: string): void {
  withBodyFile(body, (file) => gh("issue", "comment", String(number), "--body-file", file));
}

function closeIssue(number: number, why: string): void {
  comment(number, why);
  gh("issue", "close", String(number));
}

function staleMinutes(): number {
  const raw = process.env.FACTORY_STUCK_AFTER_MINUTES;
  const value = raw === undefined ? DEFAULT_STALE_MINUTES : Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new StepError("FACTORY_STUCK_AFTER_MINUTES must be a non-negative number");
  return value;
}

function syncStuck(tickets: Array<{ id: string; data: ShowData; plan: ReturnType<typeof planTicket> }>,
  unreadable: ReadonlySet<string>): void {
  const issues = (JSON.parse(gh("issue", "list", "--label", STUCK_LABEL, "--state", "all", "--limit", "500",
    "--json", "number,url,state,body,comments")) as Issue[])
    .map((issue) => ({ ...issue, marker: readMarker(issue.body) }))
    .filter((issue) => issue.marker)
    .sort((first, second) => second.number - first.number);
  const latest = new Map<string, (typeof issues)[number]>();
  for (const issue of issues) if (!latest.has(issue.marker!.id)) latest.set(issue.marker!.id, issue);
  const now = Date.now();
  const limit = staleMinutes();
  const stuckIds = new Set<string>();

  for (const { id, data, plan } of tickets) {
    const stuck = stuckState(id, data.ticket.status, data.run?.events ?? [], plan, now, limit);
    if (!stuck) continue;
    stuckIds.add(id);
    const issue = latest.get(id);
    try {
      if (issue && issue.marker!.signature === stuck.signature) {
        if (issue.state === "OPEN") {
          outcomes.push({ id, result: `still stuck, issue #${issue.number} open`, url: issue.url });
          continue;
        }
        const reason = rejectReason(issue.comments);
        if (!reason) continue; // closed without reject: snoozed until the ticket gets stuck anew
        if (dryRun) {
          outcomes.push({ id, result: `would reject from issue #${issue.number}`, detail: reason, url: issue.url });
          continue;
        }
        factory(["set", id, "rejected", `rejected in issue #${issue.number}: ${reason}`]);
        const kaizen = readDirectives(issue.comments).kaizen;
        if (kaizen) {
          try {
            addKaizen(id, kaizen);
          } catch (error) {
            outcomes.push({ id, result: "rejected, but the kaizen item was not filed",
              detail: `${describeError(error)} (item: ${kaizen})`, url: issue.url, error: true });
            continue;
          }
        }
        outcomes.push({ id, result: "rejected", detail: `issue #${issue.number}: ${reason}`, url: issue.url });
        continue;
      }
      const input = { id, title: data.ticket.title, status: data.ticket.status, stuck };
      if (dryRun) {
        outcomes.push({ id, result: "would open a stuck issue", detail: stuck.reason });
        continue;
      }
      if (issue?.state === "OPEN") closeIssue(issue.number, `Superseded: ${id} is stuck for a new reason.`);
      if (!labelReady) {
        gh("label", "create", STUCK_LABEL, "--color", "B60205", "--description", "Factory ticket waiting on a person", "--force");
        labelReady = true;
      }
      const url = withBodyFile(issueBody(input), (file) => gh("issue", "create", "--title", issueTitle(input),
        "--label", STUCK_LABEL, "--assignee", "@me", "--body-file", file)).split("\n").filter(Boolean).at(-1)!;
      outcomes.push({ id, result: "stuck, issue opened", detail: stuck.reason, url });
    } catch (error) {
      outcomes.push({ id, result: "error", detail: (error as Error).message, error: true });
    }
  }

  // An open issue whose ticket moved on closes itself.
  for (const [id, issue] of latest) {
    // A ticket whose run record could not be read has no known status, so its issue stays open.
    if (issue.state !== "OPEN" || stuckIds.has(id) || unreadable.has(id)) continue;
    const status = tickets.find((ticket) => ticket.id === id)?.data.ticket.status ?? statusOf(id);
    if (dryRun) {
      outcomes.push({ id, result: `would close resolved issue #${issue.number}`, url: issue.url });
      continue;
    }
    try {
      closeIssue(issue.number, `Resolved: ${id} is now \`${status}\`.`);
      outcomes.push({ id, result: `issue #${issue.number} resolved (${status})`, url: issue.url });
    } catch (error) {
      outcomes.push({ id, result: "error", detail: (error as Error).message, error: true });
    }
  }
}

// Includes a cause (such as a failed operation-finish after a failed kaizen-add) so neither failure is hidden.
function describeError(error: unknown): string {
  const failure = error as Error;
  return failure.cause instanceof Error ? `${failure.message}; cause: ${failure.cause.message}` : failure.message;
}

function statusOf(id: string): string {
  try {
    return show(id).ticket.status;
  } catch {
    return "unknown";
  }
}

// ---------- main ----------

const WATCHED = new Set(["approved", "needs-human", "specced", "building", "reviewing"]);
const board = readOrFinish(() => factoryJson<Array<{ status: string; tickets: Array<{ id: string }> }>>(["board"]));
const unreadable = new Set<string>();
function loadTicket(id: string) {
  const data = show(id);
  return { id, data, plan: planTicket(data.ticket.status, data.run?.events ?? [], policy.ledger !== undefined) };
}
const watched = board.filter(({ status }) => WATCHED.has(status)).flatMap(({ tickets }) => tickets).flatMap(({ id }) => {
  try {
    return [loadTicket(id)];
  } catch (error) {
    outcomes.push({ id, result: "error", detail: describeError(error), error: true });
    unreadable.add(id);
    return [];
  }
});
const plans = watched.filter(({ data }) => data.ticket.status === "approved" || data.ticket.status === "needs-human");

// Decisions first, so the default branch already carries merged work before new PRs open.
for (const { id, plan } of plans) {
  if (plan.kind !== "poll") continue;
  try {
    settle(id, plan.pr.number, plan.pr.url);
  } catch (error) {
    outcomes.push({ id, result: "error", detail: (error as Error).message, error: true });
  }
}
for (const { id, data, plan } of plans) {
  if (plan.kind !== "open") continue;
  try {
    open(id, data, plan.branch);
  } catch (error) {
    outcomes.push({ id, result: "error", detail: (error as Error).message, error: true });
  }
}
// Re-read after the PR pass: merges and rejections above change what is stuck.
// A ticket that cannot be re-read is reported and kept out of the stuck-issue closure, but the others still sync.
const settled: ReturnType<typeof loadTicket>[] = [];
for (const { id } of watched) {
  try {
    const ticket = loadTicket(id);
    if (WATCHED.has(ticket.data.ticket.status)) settled.push(ticket);
  } catch (error) {
    outcomes.push({ id, result: "error", detail: describeError(error), error: true });
    unreadable.add(id);
  }
}
try {
  syncStuck(settled, unreadable);
} catch (error) {
  outcomes.push({ id: "-", result: "error checking stuck tickets", detail: (error as Error).message, error: true });
}
if (policy.ledger && !dryRun) {
  try {
    publishLedger(policy.ledger.branch);
  } catch (error) {
    outcomes.push({ id: "-", result: `error pushing ${policy.ledger.branch}`, detail: describeError(error), error: true });
  }
}
if (!outcomes.length) outcomes.push({ id: "-", result: "nothing waiting on a person" });
finish();
