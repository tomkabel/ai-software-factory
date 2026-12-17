// factory pr-sync [--root <checkout>] [--dry-run] [--json]
//
// ADR 007. Opens a pull request for every ticket waiting on a person and turns each
// decided pull request into the ledger: merged on GitHub -> `human-approve` + `merge`
// of the GitHub merge commit; closed -> `set rejected` (+ `kaizen-add`). Every ledger
// write goes through the factory CLI as a child process, so the coordinator, policy
// and merge checks stay the single path. Needs `git` and an authenticated `gh`.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decide, planTicket, prBody, type PullRequestState, type RunEvent } from "./pr-flow.ts";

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

function factory(args: string[], options: { allowFail?: boolean } = {}): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", CLI, ...args], {
    cwd: ROOT, encoding: "utf8", env: process.env,
  });
  if (result.error) throw result.error;
  const outcome = { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  if (outcome.status !== 0 && !options.allowFail) {
    throw new StepError(`factory ${args[0]} failed (exit ${outcome.status}): ${outcome.stderr.trim() || outcome.stdout.trim()}`);
  }
  return outcome;
}

function factoryJson<T>(args: string[]): T {
  const envelope = JSON.parse(factory([...args, "--json"]).stdout) as Envelope<T>;
  if (envelope.contractVersion !== 1) throw new StepError(`unexpected factory contract version ${envelope.contractVersion}`);
  return envelope.data;
}

function run(command: string, args: string[], input?: string): string {
  try {
    return execFileSync(command, args, { cwd: ROOT, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } }).trimEnd();
  } catch (error) {
    const err = error as { stderr?: string; stdout?: string; message: string };
    throw new StepError(`${command} ${args.slice(0, 2).join(" ")} failed: ${(err.stderr || err.stdout || err.message).trim()}`);
  }
}

const git = (...args: string[]) => run("git", ["-c", "core.fsmonitor=false", ...args]);
const gh = (...args: string[]) => run("gh", args);

function succeeds(command: string, args: string[]): boolean {
  return spawnSync(command, args, { cwd: ROOT, stdio: "ignore" }).status === 0;
}

interface Policy { defaultBranch: string; pullRequests?: { remote: string; branchPrefix: string } }
interface ShowData { ticket: { id: string; title: string; status: string }; markdown: string; spec: string | null;
  run: { events: RunEvent[] } | null }

const config = factoryJson<{ coordinatorRoot: string; policy: Policy }>(["config"]);
ROOT = config.coordinatorRoot;
const policy = config.policy;
const outcomes: Outcome[] = [];

function finish(): never {
  if (values.json) console.log(JSON.stringify({ contractVersion: 1, data: { dryRun, outcomes }, warnings: [] }, null, 2));
  else for (const outcome of outcomes) {
    console.log(`${outcome.id}  ${outcome.result}${outcome.detail ? `: ${outcome.detail}` : ""}${outcome.url ? ` ${outcome.url}` : ""}`);
  }
  process.exit(outcomes.some((outcome) => outcome.error) ? 1 : 0);
}

if (!policy.pullRequests) {
  outcomes.push({ id: "-", result: "pull requests are disabled (factory/config.json has no pullRequests)" });
  finish();
}
const { remote, branchPrefix } = policy.pullRequests!;
const main = policy.defaultBranch;
const tracking = `refs/remotes/${remote}/${main}`;

const status = factoryJson<{ activeOperation: unknown }>(["coordinator-status"]);
if (status.activeOperation) {
  outcomes.push({ id: "-", result: "coordinator busy with an operation; try again later", error: true });
  finish();
}
if (!dryRun && !succeeds("gh", ["auth", "status"])) {
  outcomes.push({ id: "-", result: "gh is not authenticated; run gh auth login", error: true });
  finish();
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
  } catch {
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
          detail: `${(error as Error).message} (item: ${decision.kaizen})`, url, error: true });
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
  let revision = begun.data.operation.expectedRevision;
  try {
    factory(["kaizen-add", id, "--item", item, "--operation-id", operationId, "--generation", String(generation),
      "--revision", revision, "--json"]);
  } finally {
    const current = factoryJson<{ activeOperation: { operationId: string; generation: number; expectedRevision: string } | null }>(
      ["coordinator-status"]).activeOperation;
    if (current?.operationId === operationId) {
      revision = current.expectedRevision;
      factory(["operation-finish", "--operation-id", operationId, "--generation", String(current.generation),
        "--revision", revision, "--json"]);
    }
  }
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
  publishDefault();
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

// ---------- main ----------

const board = factoryJson<Array<{ status: string; tickets: Array<{ id: string }> }>>(["board"]);
const waiting = board.filter(({ status }) => status === "approved" || status === "needs-human").flatMap(({ tickets }) => tickets);
const plans = waiting.map(({ id }) => {
  const data = show(id);
  return { id, data, plan: planTicket(data.ticket.status, data.run?.events ?? []) };
});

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
if (!outcomes.length) outcomes.push({ id: "-", result: "nothing waiting on a person" });
finish();
