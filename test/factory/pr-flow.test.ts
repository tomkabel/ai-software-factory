import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, parseReviewMinutes, planTicket, prBody, readDirectives, type RunEvent } from "../../plugins/factory/scripts/pr-flow.ts";

const at = "2020-01-01T00:00:00.000Z";
const build: RunEvent = { at, stage: "build", round: 1, branch: "build-1", worktree: "/tmp/w" };
const pass: RunEvent = { at, stage: "evaluate", round: 1, verdict: "PASS", feedback: "all criteria met" };
const merge: RunEvent = { at, stage: "approve", decision: "MERGE", reason: "small change", mustEscalate: false };
const escalate: RunEvent = { at, stage: "approve", decision: "ESCALATE", reason: "touches a migration", mustEscalate: true };
const head = "a".repeat(40);

test("opens a PR only for work that reached the approval gate on its latest build", () => {
  assert.deepEqual(planTicket("approved", [build, pass, merge]), { kind: "open", branch: "build-1" });
  assert.deepEqual(planTicket("needs-human", [build, pass, escalate]), { kind: "open", branch: "build-1" });
  assert.equal(planTicket("ready", [build, pass, merge]).kind, "skip");
  assert.equal(planTicket("merged", [build, pass, merge]).kind, "skip");
  assert.match((planTicket("needs-human", [build]) as { reason: string }).reason, /no approval decision/);
  // An approval from an earlier round does not cover a newer build.
  assert.match((planTicket("approved", [build, pass, merge, { ...build, round: 2, branch: "build-2" }]) as { reason: string }).reason,
    /no approval decision/);
  assert.match((planTicket("needs-human", [build, { ...pass, verdict: "FAIL" }, escalate]) as { reason: string }).reason, /did not pass/);
  assert.match((planTicket("needs-human", [build, { ...pass, verdict: "BLOCKED" }, escalate]) as { reason: string }).reason, /did not pass/);
  assert.match((planTicket("needs-human", [build, pass, merge]) as { reason: string }).reason, /without an escalation/);
  assert.match((planTicket("approved", []) as { reason: string }).reason, /no build/);
});

test("a person's approval opens the PR at the candidate they approved, on the branch of the latest build", () => {
  const approved: RunEvent = { at, stage: "human-approval", branch: "build-1", candidate: head, reason: "looks good" };
  assert.deepEqual(planTicket("approved", [build, approved], true), { kind: "open", branch: "build-1", candidate: head });
  // Without the person-opens rule an approval is not enough: the approver must have passed the work.
  assert.equal(planTicket("approved", [build, approved], false).kind, "skip");
  assert.match((planTicket("approved", [build, { ...approved, branch: "build-2" }], true) as { reason: string }).reason, /differs from the latest build/);
  assert.match((planTicket("approved", [build, { ...approved, candidate: undefined }], true) as { reason: string }).reason, /no candidate commit/);
});

test("polls an open PR and stops once it is decided", () => {
  const pr: RunEvent = { at, stage: "pr", number: 7, url: "https://x/pull/7", branch: "factory/T-001", head };
  assert.deepEqual(planTicket("approved", [build, pass, merge, pr]),
    { kind: "poll", branch: "build-1", pr: { number: 7, url: "https://x/pull/7", branch: "factory/T-001", head } });
  const decided: RunEvent = { at, stage: "pr-decision", number: 7, decision: "MERGED" };
  assert.match((planTicket("needs-human", [build, pass, merge, pr, decided]) as { reason: string }).reason, /already decided/);
  // A PR opened before a newer build reviews superseded work and is never polled.
  const rebuilt: RunEvent = { ...build, round: 2, branch: "build-2" };
  for (const events of [[build, pass, merge, pr, rebuilt, pass, merge], [build, pass, merge, pr, decided, rebuilt, pass, merge]]) {
    assert.match((planTicket("approved", events) as { reason: string }).reason, /predates the latest build/);
  }
});

test("reads review time, kaizen and the note from comments; later comments win", () => {
  assert.equal(parseReviewMinutes("12"), 12);
  assert.equal(parseReviewMinutes("12m"), 12);
  assert.equal(parseReviewMinutes("90 min"), 90);
  assert.equal(parseReviewMinutes("1h 5m"), 65);
  assert.equal(parseReviewMinutes("2h"), 120);
  assert.equal(parseReviewMinutes("soon"), undefined);
  assert.equal(parseReviewMinutes("9".repeat(400)), undefined);
  assert.equal(parseReviewMinutes(`${"9".repeat(20)}h`), undefined);
  assert.equal(parseReviewMinutes(""), undefined);
  const directives = readDirectives([
    { createdAt: "2020-01-01T00:10:00Z", body: "Wrong approach entirely.\nkaizen: spec writer must name the target file\nreview: 20m" },
    { createdAt: "2020-01-01T00:05:00Z", body: "first look\nreview: 5" },
  ]);
  assert.deepEqual(directives, { reviewMinutes: 20, kaizen: "spec writer must name the target file", note: "Wrong approach entirely." });
  assert.deepEqual(readDirectives([{ createdAt: at, body: "review: 3m" }]), { reviewMinutes: 3 });
  assert.deepEqual(readDirectives(), {});
});

test("turns a decided PR into a ledger decision", () => {
  const base = { number: 3, url: "u", createdAt: "2020-01-01T00:00:00Z", headRefOid: head };
  assert.equal(decide({ ...base, state: "OPEN" }), undefined);
  assert.deepEqual(decide({ ...base, state: "MERGED", mergedAt: "2020-01-01T00:14:29Z", mergeCommit: { oid: "b".repeat(40) },
    mergedBy: { login: "reviewer" }, comments: [{ createdAt: at, body: "LGTM\nreview: 12m", author: { login: "reviewer" } },
      { createdAt: "2030-01-01T00:00:00Z", body: "Review limit reached\nreview: 9h", author: { login: "review-bot" } }] }), {
    decision: "MERGED", number: 3, by: "reviewer", head, latencyMinutes: 14, reviewMinutes: 12,
    reason: "merged on GitHub in PR #3 by reviewer: LGTM", mergeCommit: "b".repeat(40),
  });
  assert.deepEqual(decide({ ...base, state: "CLOSED", closedAt: "2020-01-01T01:00:00Z" }, "closer"), {
    decision: "CLOSED", number: 3, by: "closer", head, latencyMinutes: 60, reason: "PR #3 closed by closer without a comment",
  });
  const botOnly = [{ createdAt: at, body: "Summary\nkaizen: buy a plan", author: { login: "review-bot" } }];
  for (const closer of ["closer", undefined]) {
    const closed = decide({ ...base, state: "CLOSED", closedAt: at, comments: botOnly }, closer)!;
    assert.match(closed.reason, /without a comment$/);
    assert.equal(closed.kaizen, undefined);
  }
  assert.throws(() => decide({ ...base, state: "MERGED", mergedAt: at }), /no merge commit/);
});

test("the PR body carries the request, spec, verdicts, escalation rules and the decision instructions", () => {
  const body = prBody({ id: "T-009", title: "Do it", status: "needs-human",
    ticketMarkdown: "---\nid: T-009\n---\n\n## Request\n\nMake the button blue.\n",
    spec: "# T-009: Do it\n\n## Goal\n\nBlue button.\n\n## Acceptance criteria\n\n1. It is blue (check: e2e)\n\n## Out of scope\n\n- red\n",
    events: [build, pass, escalate], escalation: { mustEscalate: true, reasons: ["touches migrations/"] }, candidate: head });
  for (const expected of ["Make the button blue.", "## Goal\n\nBlue button.", "1. It is blue (check: e2e)", "Escalated to a person",
    "Evaluator: PASS, all criteria met", "Approver: ESCALATE, touches a migration", "Hard escalation rules: touches migrations/",
    "**Accept:** merge this PR", "**Reject:** close this PR", "`review: 15m`", "<!-- factory-ticket: T-009 -->", head]) {
    assert.ok(body.includes(expected), `body is missing ${JSON.stringify(expected)}`);
  }
  assert.ok(!body.includes("## Out of scope"));
});

test("the PR body shows the evaluator's notes on one line, and no notes line for runs without them", () => {
  const input = { id: "T-009", title: "Do it", status: "approved", ticketMarkdown: "## Request\n\nx\n",
    spec: null, escalation: null, candidate: head };
  const noted = prBody({ ...input, events: [build, { ...pass, notes: "1. Empty reply: handled.\n2. Late reply: already broken on main." }, merge] });
  assert.ok(noted.includes("- Evaluator notes: 1. Empty reply: handled. 2. Late reply: already broken on main.\n"));
  assert.ok(!prBody({ ...input, events: [build, pass, merge] }).includes("Evaluator notes"));
});
