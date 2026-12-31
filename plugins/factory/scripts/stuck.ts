// ADR 007 amendment: tickets that wait on a person without a pull request, or that stopped
// moving, get a GitHub issue. Pure decisions only; `pr-sync.ts` runs `gh` around them.
import { createHash } from "node:crypto";
import { evaluationNotes, oneLine, type Plan, type PullRequestComment, type RunEvent } from "./pr-flow.ts";

export const STUCK_LABEL = "factory:stuck";
export const DEFAULT_STALE_MINUTES = 120;
const IN_FLIGHT = new Set(["specced", "building", "reviewing"]);

export interface Stuck {
  kind: "needs-human" | "approved" | "stale";
  reason: string;
  since: string;
  /** Changes whenever the ticket gets stuck again for a new reason or at a new time. */
  signature: string;
  branch?: string;
  feedback?: string;
  notes?: string;
}

function last(events: RunEvent[], predicate: (event: RunEvent) => boolean): RunEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) if (predicate(events[index]!)) return events[index];
  return undefined;
}

function signature(id: string, status: string, since: string, reason: string): string {
  return createHash("sha256").update(`${id}\0${status}\0${since}\0${reason}`).digest("hex").slice(0, 12);
}

/** Whether a ticket is stuck, judged from its status, run record and pull request plan. */
export function stuckState(id: string, status: string, events: RunEvent[], plan: Plan, nowMs: number,
  staleMinutes = DEFAULT_STALE_MINUTES): Stuck | undefined {
  const build = last(events, (event) => event.stage === "build");
  const branch = typeof build?.branch === "string" ? build.branch : undefined;
  const evaluation = last(events, (event) => event.stage === "evaluate");
  const feedback = evaluation ? oneLine(`${String(evaluation.verdict)}: ${String(evaluation.feedback ?? "")}`, 1500) : undefined;
  const notes = evaluationNotes(evaluation);
  const extra = { ...(branch ? { branch } : {}), ...(feedback ? { feedback } : {}), ...(notes ? { notes } : {}) };
  const lastEvent = events.at(-1);

  if (status === "needs-human" || status === "approved") {
    // A ticket with a pull request is visible already; the PR is where the person decides.
    if (plan.kind !== "skip") return undefined;
    // A decided PR on an approved ticket is a merge in progress; on needs-human it is a
    // GitHub merge the coordinator could not integrate, which does need a person.
    if (status === "approved" && /already decided/.test(plan.reason)) return undefined;
    const marker = status === "needs-human" ? last(events, (event) => event.stage === "needs-human") : lastEvent;
    const since = marker?.at ?? lastEvent?.at ?? "unknown";
    const note = typeof marker?.note === "string" && marker.note.trim() ? marker.note : undefined;
    const reason = oneLine(status === "needs-human"
      ? `${note ?? "needs a person"} (no pull request: ${plan.reason})`
      : `approved, but no pull request can open: ${plan.reason}`, 1000);
    return { kind: status, reason, since, signature: signature(id, status, since, reason), ...extra };
  }

  if (IN_FLIGHT.has(status)) {
    const since = lastEvent?.at;
    const age = since ? nowMs - Date.parse(since) : Number.POSITIVE_INFINITY;
    if (!(age > staleMinutes * 60_000)) return undefined;
    const minutes = Number.isFinite(age) ? Math.round(age / 60_000) : undefined;
    const reason = since
      ? `no progress in ${status} for ${minutes} min (last event: ${lastEvent!.stage} at ${since}); the run likely died`
      : `in ${status} with no run record`;
    const stamp = since ?? "none";
    return { kind: "stale", reason, since: stamp, signature: signature(id, status, stamp, `stale ${status}`), ...extra };
  }
  return undefined;
}

export interface IssueMarker { id: string; signature: string }

const MARKER = /<!-- factory-stuck: (T-\d{3,}) sig:([a-f0-9]{12}) -->/;

export function readMarker(body: string | null | undefined): IssueMarker | undefined {
  const match = (body ?? "").match(MARKER);
  return match ? { id: match[1]!, signature: match[2]! } : undefined;
}

/** `reject: <reason>` in the person's comments; the last one wins. */
export function rejectReason(comments: PullRequestComment[] = []): string | undefined {
  let reason: string | undefined;
  const ordered = [...comments].sort((first, second) => Date.parse(first.createdAt) - Date.parse(second.createdAt));
  for (const comment of ordered) {
    for (const line of comment.body.split(/\r?\n/)) {
      const match = line.match(/^\s*reject\s*:\s*(.+?)\s*$/i);
      if (match && match[1]!.trim()) reason = oneLine(match[1]!, 500);
    }
  }
  return reason;
}

export interface IssueInput { id: string; title: string; status: string; stuck: Stuck }

export function issueTitle(input: IssueInput): string {
  const what = input.stuck.kind === "stale" ? `stalled in ${input.status}` : input.status === "approved" ? "approved without a PR" : "needs a person";
  return oneLine(`${input.id} ${what}: ${input.title}`, 240);
}

export function issueBody(input: IssueInput): string {
  const { id, stuck } = input;
  const lines = [
    `Factory ticket **${id}** (\`${input.status}\`) is waiting on you and has no pull request.`,
    "",
    `**Why:** ${stuck.reason}`,
    `**Since:** ${stuck.since}`,
  ];
  if (stuck.branch) lines.push(`**Last build branch:** \`${stuck.branch}\``);
  if (stuck.feedback) lines.push(`**Last evaluation:** ${stuck.feedback}`);
  if (stuck.notes) lines.push(`**Evaluator notes:** ${stuck.notes}`);
  lines.push("", "## What you can do", "");
  if (stuck.kind === "stale") {
    lines.push("- **The run died?** Retry it: `factory set " + id + " ready \"retry after a dead run\"`, then start a run for " + id + ".");
  } else {
    lines.push("- **Retry:** fix the cause, then `factory set " + id + " ready \"<why>\"` and start a run for " + id + ".");
    if (stuck.branch) lines.push(`- **Accept the branch as is:** \`/factory:approve ${id}\`.`);
  }
  lines.push(
    "- **Reject:** close this issue with a comment containing `reject: <reason>` (an optional `kaizen: <improvement>` line files a kaizen item).",
    "- **Snooze:** close this issue without `reject:`. It stays closed until the ticket gets stuck again for a new reason.",
    "",
    "This issue closes itself once the ticket moves on.",
    "",
    `<!-- factory-stuck: ${id} sig:${stuck.signature} -->`);
  return lines.join("\n");
}
