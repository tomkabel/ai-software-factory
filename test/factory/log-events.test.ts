import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLogEvent } from "../../plugins/factory/scripts/log-events.ts";

test("accepts the documented build, evaluation and approval event shapes", () => {
  assert.deepEqual(parseLogEvent("build", '{"round":2,"branch":"worktree-123","worktree":"/tmp/worktree"}'), {
    round: 2, branch: "worktree-123", worktree: "/tmp/worktree",
  });
  assert.deepEqual(parseLogEvent("evaluate", '{"round":1,"verdict":"PASS","feedback":"All criteria passed"}'), {
    round: 1, verdict: "PASS", feedback: "All criteria passed",
  });
  const noted = { round: 1, verdict: "PASS", feedback: "All criteria passed", notes: "1. Sent an empty reply: handled" };
  assert.deepEqual(parseLogEvent("evaluate", JSON.stringify(noted)), noted);
  assert.deepEqual(parseLogEvent("approve", '{"decision":"ESCALATE","reason":"Review the migration","mustEscalate":true}'), {
    decision: "ESCALATE", reason: "Review the migration", mustEscalate: true,
  });
});

test("accepts the ADR 007 pull request events, with reviewMinutes optional", () => {
  const head = "c".repeat(40);
  assert.deepEqual(parseLogEvent("pr", `{"number":4,"url":"https://x/pull/4","branch":"factory/T-004","head":"${head}"}`), {
    number: 4, url: "https://x/pull/4", branch: "factory/T-004", head,
  });
  const decision = { number: 4, decision: "MERGED", by: "reviewer", head, latencyMinutes: 0, reason: "merged on GitHub" };
  assert.deepEqual(parseLogEvent("pr-decision", JSON.stringify(decision)), decision);
  assert.deepEqual(parseLogEvent("pr-decision", JSON.stringify({ ...decision, reviewMinutes: 12 })), { ...decision, reviewMinutes: 12 });
  for (const [stage, payload, message] of [
    ["pr", { number: 4, url: "u", branch: "b", head: "abc" }, /"head" must be a full commit id/],
    ["pr-decision", { ...decision, decision: "APPROVED" }, /"decision" must be one of MERGED, CLOSED/],
    ["pr-decision", { ...decision, latencyMinutes: -1 }, /"latencyMinutes" must be a non-negative integer/],
    ["pr-decision", { ...decision, reviewMinutes: 1.5 }, /"reviewMinutes" must be a non-negative integer/],
    ["pr-decision", { number: 4, decision: "CLOSED", by: "x", head, latencyMinutes: 1 }, /missing required field "reason"/],
  ] as const) {
    assert.throws(() => parseLogEvent(stage, JSON.stringify(payload)), message);
  }
});

test("rejects unknown and internal stages", () => {
  for (const stage of ["unknown", "status", "merge"]) {
    assert.throws(() => parseLogEvent(stage, "{}"), new RegExp(`unsupported log stage.*${stage}`));
  }
});

test("rejects malformed, non-object, incomplete and extra-field payloads", () => {
  for (const [stage, json, message] of [
    ["build", "{", /not valid JSON/],
    ["build", "null", /JSON object/],
    ["build", "[]", /JSON object/],
    ["build", undefined, /expected JSON/],
    ["build", '{"round":1,"branch":"main"}', /missing required field "worktree"/],
    ["approve", '{"decision":"MERGE","reason":"ok","mustEscalate":false,"actor":"operator"}', /unexpected field "actor"/],
    ["approve", '{"decision":"MERGE","reason":"ok"}', /missing required field "mustEscalate"/],
  ] as const) {
    assert.throws(() => parseLogEvent(stage, json), message);
  }
});

test("validates positive rounds, non-empty text and closed decision values", () => {
  for (const [stage, json, message] of [
    ["build", '{"round":0,"branch":"feature","worktree":"/tmp/w"}', /"round" must be a positive integer/],
    ["build", '{"round":1.5,"branch":"feature","worktree":"/tmp/w"}', /"round" must be a positive integer/],
    ["build", '{"round":1,"branch":" ","worktree":"/tmp/w"}', /"branch" must be a non-empty string/],
    ["evaluate", '{"round":1,"verdict":"pass","feedback":"ok"}', /"verdict" must be one of PASS, FAIL, BLOCKED/],
    ["evaluate", '{"round":1,"verdict":"PASS","feedback":"ok","notes":" "}', /"notes" must be a non-empty string/],
    ["approve", '{"decision":"MAYBE","reason":"ok","mustEscalate":false}', /"decision" must be one of MERGE, ESCALATE/],
    ["approve", '{"decision":"MERGE","reason":"","mustEscalate":false}', /"reason" must be a non-empty string/],
    ["approve", '{"decision":"MERGE","reason":"ok","mustEscalate":"no"}', /"mustEscalate" must be a boolean/],
    ["approve", '{"decision":"MERGE","reason":"ok","mustEscalate":null}', /"mustEscalate" must be a boolean/],
  ] as const) {
    assert.throws(() => parseLogEvent(stage, json), message);
  }
});
