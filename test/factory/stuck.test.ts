import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plan, RunEvent } from "../../plugins/factory/scripts/pr-flow.ts";
import { issueBody, readMarker, rejectReason, stuckState } from "../../plugins/factory/scripts/stuck.ts";

const now = Date.parse("2020-01-01T12:00:00Z");
const skip = (reason: string): Plan => ({ kind: "skip", reason });
const ev = (stage: string, at: string, extra: Record<string, unknown> = {}): RunEvent => ({ stage, at, ...extra });

test("needs-human without a PR is stuck; with an open or pollable PR it is not", () => {
  const events = [ev("build", "2020-01-01T10:00:00Z", { branch: "b1" }), ev("evaluate", "2020-01-01T10:10:00Z", { verdict: "FAIL", feedback: "lock" }),
    ev("needs-human", "2020-01-01T10:11:00Z", { note: "e2e lock stuck" })];
  const stuck = stuckState("T-004", "needs-human", events, skip("latest evaluation did not pass"), now)!;
  assert.equal(stuck.kind, "needs-human");
  assert.equal(stuck.since, "2020-01-01T10:11:00Z");
  assert.equal(stuck.branch, "b1");
  assert.equal(stuck.feedback, "FAIL: lock");
  assert.match(stuck.reason, /^e2e lock stuck \(no pull request: latest evaluation did not pass\)$/);
  assert.equal(stuckState("T-004", "needs-human", events, { kind: "open", branch: "b1" }, now), undefined);
  // A GitHub merge the coordinator could not integrate still needs a person.
  assert.ok(stuckState("T-004", "needs-human", events, skip("PR #3 already decided"), now));
  assert.equal(stuckState("T-004", "approved", events, skip("PR #3 already decided"), now), undefined);
  assert.equal(stuckState("T-004", "approved", events, skip("approved without an approver MERGE"), now)!.kind, "approved");
  assert.equal(stuckState("T-004", "ready", events, skip("status ready"), now), undefined);
  assert.equal(stuckState("T-004", "merged", events, skip("status merged"), now), undefined);
});

test("in-flight tickets are stuck only after the stale window; the signature follows the reason and time", () => {
  const events = [ev("status", "2020-01-01T11:00:00Z", { to: "building" })];
  assert.equal(stuckState("T-005", "building", events, skip("x"), now, 120), undefined);
  const stale = stuckState("T-005", "building", events, skip("x"), now, 30)!;
  assert.equal(stale.kind, "stale");
  assert.match(stale.reason, /no progress in building for 60 min/);
  assert.equal(stuckState("T-005", "building", events, skip("x"), now + 60_000, 30)!.signature, stale.signature,
    "the same stall keeps its signature as time passes");
  const later = [...events, ev("build", "2020-01-01T11:20:00Z", { branch: "b" })];
  assert.notEqual(stuckState("T-005", "reviewing", later, skip("x"), now, 30)!.signature, stale.signature);
  assert.match(stuckState("T-005", "specced", [], skip("x"), now, 30)!.reason, /with no run record/);
});

test("the issue body carries its marker; reject comments are parsed, last one wins", () => {
  const stuck = stuckState("T-004", "needs-human", [ev("needs-human", "2020-01-01T10:00:00Z", { note: "why" })], skip("s"), now)!;
  const body = issueBody({ id: "T-004", title: "t", status: "needs-human", stuck });
  assert.deepEqual(readMarker(body), { id: "T-004", signature: stuck.signature });
  assert.equal(readMarker("no marker"), undefined);
  assert.ok(!body.includes("/factory:approve"), "no branch, no approve-as-is option");
  assert.equal(rejectReason([{ body: "looks off", createdAt: "2020-01-01T00:00:00Z" }]), undefined);
  assert.equal(rejectReason([
    { body: "Reject: second thought", createdAt: "2020-01-01T00:02:00Z" },
    { body: "x\nreject: first", createdAt: "2020-01-01T00:01:00Z" },
  ]), "second thought");
});

test("the issue body shows the evaluator's notes when the last evaluation has them", () => {
  const body = (extra: Record<string, unknown>): string => {
    const events = [ev("evaluate", "2020-01-01T10:00:00Z", { verdict: "BLOCKED", feedback: "lock", ...extra }), ev("needs-human", "2020-01-01T10:01:00Z")];
    return issueBody({ id: "T-004", title: "t", status: "needs-human", stuck: stuckState("T-004", "needs-human", events, skip("s"), now)! });
  };
  assert.ok(body({ notes: "1. Empty reply: handled" }).includes("**Evaluator notes:** 1. Empty reply: handled"));
  assert.ok(!body({}).includes("Evaluator notes"));
});
