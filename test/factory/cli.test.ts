import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FactoryRepo, plugin } from "./harness.ts";

function smoke(repo: FactoryRepo, executable?: string): void {
  const result = repo.cli(["preflight", "--json"], executable);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { contractVersion, data, warnings } = JSON.parse(result.stdout);
  assert.equal(contractVersion, 1);
  assert.deepEqual(data, { ok: true, branch: "main", maxParallel: 3, maxRounds: 2,
    policyDigest: data.policyDigest, pendingReconciliation: [], sourceRevision: repo.git("rev-parse", "HEAD"), snapshot: false });
  assert.match(data.policyDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(warnings.join("\n"), /legacy "true" disables screenshots/);
}

function success(repo: FactoryRepo, ...args: string[]): string {
  const result = repo.cli(args);
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

test("factory CLI smoke: real entry point and broken CLI negative control", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  smoke(repo);
  assert.throws(() => smoke(repo, repo.brokenCli()), assert.AssertionError);
});

test("operation-cancel records a request without releasing the active slot", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  const begun = repo.cli(["operation-begin", "--supervisor-pid", String(process.pid), "--json"]);
  assert.equal(begun.status, 0, begun.stderr);
  const operation = JSON.parse(begun.stdout).data.operation;
  const cancelled = repo.cli(["operation-cancel", "--operation-id", operation.operationId,
    "--generation", String(operation.generation), "--revision", operation.expectedRevision, "--json"]);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).data.operation.cancelRequested, true);
  const status = repo.cli(["coordinator-status", "--json"]);
  assert.equal(JSON.parse(status.stdout).data.activeOperation.cancelRequested, true);
});

test("factory public reads and writes in a disposable repository", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  smoke(repo);
  const report = success(repo, "report");
  assert.match(report, /Factory census v1 as of/);
  assert.match(report, /M1 first-pass merge:/);
  assert.match(report, /M6 model cost:/);
  const historical = JSON.parse(success(repo, "report", "--as-of", "2020-01-01T00:01:00.000Z", "--json"));
  assert.deepEqual([historical.data.m1.numerator, historical.data.m1.denominator], [1, 1]);
  const id = success(repo, "add", "--title", "New work", "--body", "Do the work", "--priority", "1").trim();
  assert.equal(id, "T-004");
  const next = JSON.parse(success(repo, "next", "3")) as Array<{ id: string; file: string }>;
  assert.deepEqual(next.map((item) => item.id), ["T-004", "T-002"]);
  assert.equal(next[0].file, "factory/tickets/T-004.md");
  const show = success(repo, "show", "T-002");
  assert.match(show, /Ready work/);
  assert.match(show, /----- spec -----\n# Example specification/);
  const board = success(repo, "board");
  assert.match(board, /READY \(3\)/);
  assert.match(board, /T-004  New work/);
  assert.match(board, /MERGED \(1\)/);
  assert.match(success(repo, "log", id, "build", '{"round":1,"branch":"feature","worktree":"/tmp/build"}'), /T-004: logged build/);
  const run = JSON.parse(readFileSync(join(repo.root, "factory/runs/T-004.json"), "utf8"));
  assert.equal(run.ticket, id);
  assert.equal(run.events[0].stage, "build");
  assert.equal(run.events[0].round, 1);
  assert.match(success(repo, "show", id), /----- run -----/);
});

test("usage, operational failure and failed checks have distinct exit codes", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  const usage = repo.cli(["add"]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /add needs --title/);
  for (const args of [["help-me"], ["show"], ["next", "0"], ["board", "--extra"], ["set", "T-002", "ready", "--json"]]) {
    const result = repo.cli(args);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "");
  }
  const missing = repo.cli(["show", "T-999"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /unknown ticket T-999/);
  repo.write("outside.txt", "uncommitted\n");
  const preflight = repo.cli(["preflight", "--json"]);
  assert.equal(preflight.status, 4);
  assert.match(JSON.parse(preflight.stdout).data.problems.join("\n"), /uncommitted changes outside factory/);
  assert.match(preflight.stderr, /uncommitted changes outside factory/);
});

test("factory read commands emit one versioned envelope and preserve old run records", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  repo.git("branch", "feature");
  const read = (...args: string[]) => {
    const value = JSON.parse(success(repo, ...args, "--json"));
    assert.deepEqual(Object.keys(value), ["contractVersion", "data", "warnings"]);
    assert.equal(value.contractVersion, 1);
    assert.ok(value.warnings.every((warning: unknown) => typeof warning === "string"));
    return value.data;
  };
  assert.equal(read("config").policy.commands.screenshot, null);
  assert.ok(read("preflight").ok);
  assert.match(read("board").find(({ status }: { status: string }) => status === "ready").tickets[1].blocked, /T-002/);
  assert.equal(read("next", "3").ready[0].id, "T-002");
  assert.equal(read("next").blocked[0].id, "T-003");
  assert.equal(read("show", "T-002").ticket.status, "ready");
  assert.equal(read("show", "T-002").spec, "# Example specification\n");
  assert.deepEqual(read("show", "T-001").run.events[0], { at: "2020-01-01T00:01:00.000Z", stage: "build", round: 1 });
  assert.equal(read("escalation-check", "feature").mustEscalate, false);
  assert.equal(read("report").contract, "factory.census");
  assert.equal(read("report").version, 1);
});

test("P6 rejects unknown stages and malformed payloads without creating a run", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  for (const [stage, payload] of [["anything", '{"verdict":"PASS"}'], ["merge", "{}"], ["build", '{"round":1}'],
    ["evaluate", '{"round":1,"verdict":"pass","feedback":""}'], ["approve", '{"decision":"MERGE","reason":"yes","stage":"merge"}'],
    ["approve", '{"decision":"MERGE","reason":"yes"}'], ["approve", '{"decision":"MERGE","reason":"yes","mustEscalate":"no"}']]) {
    const result = repo.cli(["log", "T-002", stage, payload]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(!existsSync(join(repo.root, "factory/runs/T-002.json")));
  }
});

test("merge conflict exits 3 and records the failure", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  repo.git("checkout", "-qb", "feature");
  repo.write("work.txt", "feature\n");
  repo.git("commit", "-qam", "feature change");
  repo.git("checkout", "-q", "main");
  repo.write("work.txt", "main\n");
  repo.git("commit", "-qam", "main change");
  success(repo, "coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD"));
  success(repo, "set", "T-002", "approved", "fixture approval");
  const result = repo.cli(["merge", "T-002", "feature"]);
  assert.equal(result.status, 3, result.stderr);
  assert.equal(JSON.parse(result.stdout).result, "conflict");
  const run = JSON.parse(readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8"));
  assert.ok(run.events.some((event: { stage: string; result: string }) => event.stage === "merge" && event.result === "conflict"));
});

test("failed merge check exits 4 and records the failure", (t) => {
  const repo = new FactoryRepo('node -e "process.exit(1)"');
  t.after(() => repo.dispose());
  repo.git("checkout", "-qb", "feature");
  repo.write("feature.txt", "feature\n");
  repo.git("add", "feature.txt");
  repo.git("commit", "-qm", "feature change");
  repo.git("checkout", "-q", "main");
  success(repo, "set", "T-002", "approved", "fixture approval");
  const result = repo.cli(["merge", "T-002", "feature"]);
  assert.equal(result.status, 4, result.stderr);
  assert.equal(JSON.parse(result.stdout).result, "checks-failed");
  const run = JSON.parse(readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8"));
  assert.ok(run.events.some((event: { stage: string; result: string }) => event.stage === "merge" && event.result === "checks-failed"));
});

test("cancellation of the merge check exits 130, aborts the merge and does not record a failed check", (t) => {
  const repo = new FactoryRepo("kill -INT $$");
  t.after(() => repo.dispose());
  repo.git("checkout", "-qb", "feature");
  repo.write("feature.txt", "feature\n");
  repo.git("add", "feature.txt");
  repo.git("commit", "-qm", "feature change");
  repo.git("checkout", "-q", "main");
  success(repo, "set", "T-002", "approved", "fixture approval");
  success(repo, "commit-ledger", "fixture approval");
  const head = repo.git("rev-parse", "HEAD");
  const run = readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8");
  const result = repo.cli(["merge", "T-002", "feature"]);
  assert.equal(result.status, 130, result.stderr);
  assert.match(result.stderr, /cancelled/);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.ok(!existsSync(join(repo.root, ".git/MERGE_HEAD")));
  assert.equal(readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8"), run);
});

test("cancellation while Git starts the merge aborts it and exits 130", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  repo.git("checkout", "-qb", "feature");
  repo.write("feature.txt", "feature\n");
  repo.git("add", "feature.txt");
  repo.git("commit", "-qm", "feature change");
  repo.git("checkout", "-q", "main");
  success(repo, "set", "T-002", "approved", "fixture approval");
  success(repo, "commit-ledger", "fixture approval");
  const run = readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8");
  const realGit = "/usr/bin/git";
  const bin = join(repo.root, "home/bin");
  const wrapper = join(bin, "git");
  repo.write("home/bin/git", `#!/bin/sh\nif [ "$1" = "-c" ] && [ "$3" = "merge" ]; then\n  "${realGit}" "$@"\n  kill -INT "$$"\nfi\nexec "${realGit}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const head = repo.git("rev-parse", "HEAD");
  const result = repo.cli(["merge", "T-002", "feature"], undefined, { env: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(result.status, 130, result.stderr);
  assert.match(result.stderr, /cancelled/);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.ok(!existsSync(join(repo.root, ".git/MERGE_HEAD")));
  assert.equal(readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8"), run);
});

test("escalation-check and merge share policy and require commit-pinned human approval", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  const config = JSON.parse(readFileSync(join(repo.root, "factory/config.json"), "utf8"));
  config.alwaysEscalate = ["plugins/factory/"];
  repo.write("factory/config.json", `${JSON.stringify(config, null, 2)}\n`);
  repo.git("add", "factory/config.json");
  repo.git("commit", "-qm", "protect factory configuration");
  success(repo, "coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD"));
  repo.git("checkout", "-qb", "feature");
  repo.write("plugins/factory/change.ts", "export {};\n");
  repo.git("add", "plugins/factory/change.ts");
  repo.git("commit", "-qm", "change protected path");
  repo.git("checkout", "-q", "main");

  const check = JSON.parse(success(repo, "escalation-check", "feature", "--json"));
  assert.equal(check.data.mustEscalate, true);
  assert.match(check.data.policyDigest, /^sha256:[a-f0-9]{64}$/);
  const blocked = repo.cli(["merge", "T-002", "feature"]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /requires human approval/);

  success(repo, "set", "T-002", "needs-human", "protected path requires review");
  success(repo, "human-approve", "T-002", "feature", "reviewed protected-path change");
  const approvedCandidate = repo.git("rev-parse", "feature");
  repo.git("checkout", "-q", "feature");
  repo.write("plugins/factory/followup.ts", "export {};\n");
  repo.git("add", "plugins/factory/followup.ts");
  repo.git("commit", "-qm", "change candidate after approval");
  repo.git("checkout", "-q", "main");
  const stale = repo.cli(["merge", "T-002", "feature"]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /current human approval/);
  assert.notEqual(repo.git("rev-parse", "feature"), approvedCandidate);
  success(repo, "human-approve", "T-002", "feature", "reviewed updated protected-path change");
  const merged = repo.cli(["merge", "T-002", "feature"]);
  assert.equal(merged.status, 0, merged.stderr || merged.stdout);
  const run = JSON.parse(readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8"));
  const approval = run.events.findLast((event: { stage: string }) => event.stage === "human-approval");
  assert.equal(approval.candidate, repo.git("rev-parse", "feature"));
  assert.match(approval.policyDigest, /^sha256:[a-f0-9]{64}$/);
});

const canarySpec = `# T-002: Ready work

## Goal
Improve the fixture behavior for a user.

## Acceptance criteria
1. The expected behavior is visible (check: unit test)
2. The invalid case is rejected (check: e2e test)
3. The visual result is clear (check: screenshot)

## Out of scope
- Unrelated product changes

## Files likely to change
- src/feature.ts: implement the behavior

## Needs human
no
`;

test("spec-accept works as an operation-exec child through the exported operation token", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  const executable = join(plugin, "bin/factory");
  const outside = repo.cli(["spec-accept", "T-002", "--content", canarySpec]);
  assert.equal(outside.status, 2, "no flags and no env token still fails closed");
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), "# Example specification\n");
  const accepted = repo.cli(["operation-exec", "--json", "--", executable, "spec-accept", "T-002", "--json", "--content", canarySpec]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), canarySpec);
  assert.equal(repo.git("status", "--porcelain=v1", "--", "factory/"), "");
  assert.equal(JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation, null);
  // kaizen-add shares the fallback: the child gets past token validation and fails on the ticket status (1), not usage (2).
  const kaizen = repo.cli(["operation-exec", "--", executable, "kaizen-add", "T-002", "--item", "Check the fixture"]);
  assert.notEqual(kaizen.status, 0);
  assert.match(kaizen.stderr, /kaizen-add requires T-002 to be rejected/);
  assert.doesNotMatch(kaizen.stderr, /requires --operation-id/);
  assert.equal(JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation, null);
});

test("an operation token in the environment is rejected for a process that is not the owner's direct child", (t) => {
  const repo = new FactoryRepo();
  t.after(() => repo.dispose());
  const executable = join(plugin, "bin/factory");
  const begun = repo.cli(["operation-begin", "--supervisor-pid", String(process.pid), "--json"]);
  assert.equal(begun.status, 0, begun.stderr);
  const operation = JSON.parse(begun.stdout).data.operation;
  const env = { FACTORY_OPERATION_ID: operation.operationId, FACTORY_OPERATION_GENERATION: String(operation.generation),
    FACTORY_OPERATION_REVISION: operation.expectedRevision };
  // The shell stays between this process and the CLI, so the CLI's parent is not the owner.
  const grandchild = repo.cli(["-c", '"$0" "$@"; exit $?', executable, "spec-accept", "T-002", "--content", canarySpec], "/bin/sh", { env });
  assert.equal(grandchild.status, 3, grandchild.stderr);
  assert.match(grandchild.stderr, /only the live operation supervisor or its direct child/);
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), "# Example specification\n");
  const direct = repo.cli(["spec-accept", "T-002", "--content", canarySpec], executable, { env });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), canarySpec);
});
