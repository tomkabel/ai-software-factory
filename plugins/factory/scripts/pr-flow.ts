// ADR 007: pull requests as the human review gate. Pure decisions only; `pr-sync.ts`
// runs Git, `gh` and the factory CLI around them.

export interface RunEvent {
  at: string;
  stage: string;
  [key: string]: unknown;
}

export interface PullRequestEvent {
  number: number;
  url: string;
  branch: string;
  head: string;
}

export interface PullRequestComment {
  body: string;
  createdAt: string;
  author?: { login?: string } | null;
}

export interface PullRequestState {
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  createdAt: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  headRefOid: string;
  mergeCommit?: { oid: string } | null;
  mergedBy?: { login?: string } | null;
  comments?: PullRequestComment[];
}

export type Plan =
  | { kind: "open"; branch: string; candidate?: string }
  | { kind: "poll"; pr: PullRequestEvent; branch: string }
  | { kind: "skip"; reason: string };

const REVIEWABLE = new Set(["approved", "needs-human"]);

function lastIndex(events: RunEvent[], stage: string): number {
  for (let index = events.length - 1; index >= 0; index -= 1) if (events[index]!.stage === stage) return index;
  return -1;
}

/** What `pr-sync` should do for one ticket, judged only from its status and run record. */
/** `personOpens`: with a ledger branch (ADR 010) a person's `human-approve` leads to a pull request too. */
export function planTicket(status: string, events: RunEvent[], personOpens = false): Plan {
  if (!REVIEWABLE.has(status)) return { kind: "skip", reason: `status ${status}` };
  const buildAt = lastIndex(events, "build");
  if (buildAt < 0) return { kind: "skip", reason: "no build to review" };
  const branch = events[buildAt]!.branch;
  if (typeof branch !== "string" || !branch) return { kind: "skip", reason: "last build has no branch" };

  const prAt = lastIndex(events, "pr");
  if (prAt >= 0) {
    const pr = events[prAt]! as unknown as RunEvent & PullRequestEvent;
    // A newer build means this PR reviews superseded work; never keep polling it.
    if (prAt < buildAt) {
      return { kind: "skip", reason: `PR #${pr.number} predates the latest build; close it and resolve the ticket by hand` };
    }
    const decided = events.slice(prAt).some((event) => event.stage === "pr-decision" && event.number === pr.number);
    if (decided) return { kind: "skip", reason: `PR #${pr.number} already decided` };
    return { kind: "poll", branch, pr: { number: pr.number, url: pr.url, branch: pr.branch, head: pr.head } };
  }

  const approvedAt = lastIndex(events, "human-approval");
  if (personOpens && status === "approved" && approvedAt > buildAt) {
    // The pull request must show what the person approved, which is not always the build branch's tip.
    const approved = events[approvedAt]!;
    if (approved.branch !== branch) {
      return { kind: "skip", reason: `approved branch ${String(approved.branch)} differs from the latest build's branch ${branch}; approve ${branch} instead` };
    }
    if (typeof approved.candidate !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(approved.candidate)) {
      return { kind: "skip", reason: "human approval records no candidate commit" };
    }
    return { kind: "open", branch, candidate: approved.candidate };
  }

  // Otherwise a PR is opened only for work that passed inspection and reached the approval gate for
  // its latest build: approver MERGE (status approved) or ESCALATE (status needs-human).
  const approveAt = lastIndex(events, "approve");
  const evaluateAt = lastIndex(events, "evaluate");
  if (approveAt < buildAt || evaluateAt < buildAt) return { kind: "skip", reason: "latest build has no approval decision" };
  if (events[evaluateAt]!.verdict !== "PASS") return { kind: "skip", reason: "latest evaluation did not pass" };
  const decision = events[approveAt]!.decision;
  if (status === "approved" && decision !== "MERGE") return { kind: "skip", reason: "approved without an approver MERGE" };
  if (status === "needs-human" && decision !== "ESCALATE" && events[approveAt]!.mustEscalate !== true) {
    return { kind: "skip", reason: "needs-human without an escalation" };
  }
  return { kind: "open", branch };
}

const DIRECTIVE = /^\s*(review|kaizen)\s*:\s*(.*?)\s*$/i;

/** Minutes from `review: 12`, `review: 12m`, `review: 1h 5m`, `review: 90 min`. */
export function parseReviewMinutes(value: string): number | undefined {
  const match = value.trim().match(/^(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*(?:m|min|mins|minutes?)?)?$/i);
  if (!match || (match[1] === undefined && match[2] === undefined)) return undefined;
  const minutes = Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
  return Number.isSafeInteger(minutes) ? minutes : undefined;
}

export interface CommentDirectives {
  reviewMinutes?: number;
  kaizen?: string;
  /** The last comment with directive lines removed, as one line. */
  note?: string;
}

/** Reads the person's decision notes from PR comments. Later comments win. */
export function readDirectives(comments: PullRequestComment[] = []): CommentDirectives {
  const result: CommentDirectives = {};
  const ordered = [...comments].sort((first, second) => Date.parse(first.createdAt) - Date.parse(second.createdAt));
  for (const comment of ordered) {
    const prose: string[] = [];
    for (const line of comment.body.split(/\r?\n/)) {
      const directive = line.match(DIRECTIVE);
      if (!directive) {
        prose.push(line);
        continue;
      }
      const value = directive[2]!;
      if (directive[1]!.toLowerCase() === "review") {
        const minutes = parseReviewMinutes(value);
        if (minutes !== undefined) result.reviewMinutes = minutes;
      } else if (value) {
        result.kaizen = oneLine(value, 300);
      }
    }
    const note = oneLine(prose.join(" "), 500);
    if (note) result.note = note;
  }
  return result;
}

export function oneLine(text: string, max: number): string {
  // Strip control characters so the result is safe as a single CLI argument and log field.
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export interface Decision {
  decision: "MERGED" | "CLOSED";
  number: number;
  by: string;
  head: string;
  latencyMinutes: number;
  reviewMinutes?: number;
  reason: string;
  kaizen?: string;
  mergeCommit?: string;
}

/** Turns a decided PR into the ledger event; undefined while the PR is still open. */
export function decide(pr: PullRequestState, closedBy?: string): Decision | undefined {
  if (pr.state === "OPEN") return undefined;
  const by = (pr.state === "MERGED" ? pr.mergedBy?.login : closedBy) || "unknown";
  // Only the person who decided speaks for the decision: review bots comment on the same PR.
  const directives = readDirectives(pr.comments?.filter((comment) => comment.author?.login === by));
  const decidedAt = pr.state === "MERGED" ? pr.mergedAt : pr.closedAt;
  const elapsed = Date.parse(decidedAt ?? "") - Date.parse(pr.createdAt);
  const latencyMinutes = Number.isFinite(elapsed) ? Math.max(0, Math.round(elapsed / 60000)) : 0;
  const base = { number: pr.number, head: pr.headRefOid, latencyMinutes,
    ...(directives.reviewMinutes !== undefined ? { reviewMinutes: directives.reviewMinutes } : {}) };
  if (pr.state === "MERGED") {
    const oid = pr.mergeCommit?.oid;
    if (!oid) throw new Error(`PR #${pr.number} is merged but reports no merge commit`);
    const reason = oneLine(`merged on GitHub in PR #${pr.number} by ${by}${directives.note ? `: ${directives.note}` : ""}`, 600);
    return { ...base, decision: "MERGED", by, reason, mergeCommit: oid };
  }
  const reason = oneLine(directives.note
    ? `PR #${pr.number} closed by ${by}: ${directives.note}`
    : `PR #${pr.number} closed by ${by} without a comment`, 600);
  return { ...base, decision: "CLOSED", by, reason, ...(directives.kaizen ? { kaizen: directives.kaizen } : {}) };
}

export interface BodyInput {
  id: string;
  title: string;
  status: string;
  ticketMarkdown: string;
  spec: string | null;
  events: RunEvent[];
  escalation: { mustEscalate: boolean; reasons: string[] } | null;
  candidate: string;
}

function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

function last(events: RunEvent[], stage: string): RunEvent | undefined {
  const index = lastIndex(events, stage);
  return index < 0 ? undefined : events[index];
}

/** What the evaluator tried and set aside; runs recorded before the field existed have none. */
export function evaluationNotes(evaluation: RunEvent | undefined): string | undefined {
  return typeof evaluation?.notes === "string" ? oneLine(evaluation.notes, 3000) || undefined : undefined;
}

const BODY_LIMIT = 60_000;

/** The PR description: everything a person needs to accept or reject without opening the ledger. */
export function prBody(input: BodyInput): string {
  const request = section(input.ticketMarkdown, "Request") || input.ticketMarkdown.replace(/^---[\s\S]*?---\s*/, "").trim();
  const goal = input.spec ? section(input.spec, "Goal") : "";
  const criteria = input.spec ? section(input.spec, "Acceptance criteria") : "";
  const evaluation = last(input.events, "evaluate");
  const approval = last(input.events, "approve");
  const builds = input.events.filter((event) => event.stage === "build").length;
  const escalated = input.status === "needs-human";
  const accepted = lastIndex(input.events, "human-approval") > lastIndex(input.events, "build");
  const parts = [
    `Factory ticket **${input.id}**, status \`${input.status}\`. Candidate \`${input.candidate}\`.`,
    "",
    escalated
      ? "**Escalated to a person.** The approver or a hard rule requires human review before this merges."
      : accepted ? "**Accepted by a person, not by the factory's approver.** The pull request is the way to main."
      : "**Approved by the factory.** The supervised canary stops here; a person decides.",
    "",
    "## Request",
    "",
    request || "_(no request text)_",
  ];
  if (goal) parts.push("", "## Goal", "", goal);
  if (criteria) parts.push("", "## Acceptance criteria", "", criteria);
  const notes = evaluationNotes(evaluation);
  parts.push("", "## Factory verdict", "",
    `- Build rounds: ${builds}`,
    `- Evaluator: ${evaluation ? `${String(evaluation.verdict)}, ${oneLine(String(evaluation.feedback ?? ""), 800)}` : "none"}`,
    ...(notes ? [`- Evaluator notes: ${notes}`] : []),
    `- Approver: ${approval ? `${String(approval.decision)}, ${oneLine(String(approval.reason ?? ""), 800)}` : "none"}`);
  if (input.escalation?.mustEscalate) {
    parts.push(`- Hard escalation rules: ${input.escalation.reasons.map((reason) => oneLine(reason, 300)).join("; ")}`);
  }
  parts.push("", "## Your decision", "",
    "- **Accept:** merge this PR. The factory records the merge on its next sync.",
    "- **Reject:** close this PR. Your own last comment becomes the rejection reason; other accounts' comments are ignored.",
    "- Optional comment lines: `review: 15m` records how long your review took; `kaizen: <improvement>` files a factory improvement when you reject.",
    "",
    `<!-- factory-ticket: ${input.id} -->`);
  const body = parts.join("\n");
  return body.length > BODY_LIMIT ? `${body.slice(0, BODY_LIMIT - 40)}\n\n_(truncated)_\n<!-- factory-ticket: ${input.id} -->` : body;
}
