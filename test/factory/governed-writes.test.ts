import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FactoryRepo } from "./harness.ts";

interface OperationToken {
  operationId: string;
  generation: number;
  revision: string;
}

function begin(repo: FactoryRepo): OperationToken {
  const result = repo.cli(["operation-begin", "--supervisor-pid", String(process.pid), "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const operation = JSON.parse(result.stdout).data.operation;
  return { operationId: operation.operationId, generation: operation.generation, revision: operation.expectedRevision };
}

function tokenArgs(token: OperationToken): string[] {
  return ["--operation-id", token.operationId, "--generation", String(token.generation), "--revision", token.revision];
}

const validSpec = `# T-002: Ready work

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

function withCriteria(count: number): string {
  const lines = Array.from({ length: count }, (_, index) => `${index + 1}. Behavior ${index + 1} holds (check: unit test)`);
  return validSpec.replace(/1\. The expected[\s\S]*?\(check: screenshot\)/, lines.join("\n"));
}

test("spec-accept takes one criterion per behavior, up to twelve", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const accepted = repo.cli(["spec-accept", "T-002", "--content", withCriteria(12), "--json", ...tokenArgs(begin(repo))]);
  assert.equal(accepted.status, 0, accepted.stderr);
});

test("spec-accept publishes only a matching validated draft under an active operation", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());

  const missingToken = repo.cli(["spec-accept", "T-002", "--content", validSpec]);
  assert.equal(missingToken.status, 2);
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), "# Example specification\n");

  const token = begin(repo);
  const accepted = repo.cli(["spec-accept", "T-002", "--content", validSpec, "--json", ...tokenArgs(token)]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).data.path, "factory/specs/T-002.md");
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), validSpec);
  assert.equal(JSON.parse(repo.cli(["show", "T-002", "--json"]).stdout).data.spec, validSpec);
});

test("spec-accept rejects ticket mismatch, unsafe declared paths, invalid criteria, and stale revisions", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const token = begin(repo);
  for (const draft of [
    validSpec.replace("# T-002:", "# T-003:"),
    validSpec.replace("src/feature.ts", "../../outside.ts"),
    validSpec.replace("(check: e2e test)", ""),
    withCriteria(2),
    withCriteria(13),
  ]) {
    const result = repo.cli(["spec-accept", "T-002", "--content", draft, ...tokenArgs(token)]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(existsSync(join(repo.root, "factory/specs/T-002.md")), true);
    assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), "# Example specification\n");
  }

  for (const invalidToken of [
    { ...token, operationId: "00000000-0000-4000-8000-000000000000" },
    { ...token, generation: token.generation + 1 },
  ]) {
    const result = repo.cli(["spec-accept", "T-002", "--content", validSpec, ...tokenArgs(invalidToken)]);
    assert.equal(result.status, 3, result.stderr);
    assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), "# Example specification\n");
  }

  const stale = { ...token, revision: "0".repeat(token.revision.length) };
  const rejected = repo.cli(["spec-accept", "T-002", "--content", validSpec, ...tokenArgs(stale)]);
  assert.equal(rejected.status, 3);
  assert.match(rejected.stderr, /coordinator busy|stale operation|revision/);
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), "# Example specification\n");
});

test("spec-accept refuses a symlinked destination without touching its target", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const outside = join(repo.root, "outside.md");
  repo.write("outside.md", "outside stays unchanged\n");
  const token = begin(repo);
  const target = join(repo.root, "factory/specs/T-002.md");
  unlinkSync(target);
  symlinkSync(outside, target);
  assert.equal(lstatSync(target).isSymbolicLink(), true);
  assert.equal(readFileSync(target, "utf8"), "outside stays unchanged\n");
  const result = repo.cli(["spec-accept", "T-002", "--content", validSpec, ...tokenArgs(token)]);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /factory\/ has unreviewed changes/);
  assert.equal(readFileSync(outside, "utf8"), "outside stays unchanged\n");
  assert.equal(readFileSync(target, "utf8"), "outside stays unchanged\n");
});

test("kaizen-add associates a single safe actionable line with a rejected ticket", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  repo.write("factory/kaizen.md", "# Kaizen\n\n## Open\n\n## Done\n");
  repo.git("add", "factory/kaizen.md");
  repo.git("commit", "-qm", "add kaizen fixture");
  const reconciled = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD")]);
  assert.equal(reconciled.status, 0, reconciled.stderr);
  const token = begin(repo);
  const preflight = repo.cli(["kaizen-add", "T-002", "--item", "Require clearer acceptance criteria", "--dry-run", "--json"]);
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.equal(readFileSync(join(repo.root, "factory/kaizen.md"), "utf8"), "# Kaizen\n\n## Open\n\n## Done\n");
  const wrongStatus = repo.cli(["kaizen-add", "T-002", "--item", "Require clearer acceptance criteria", ...tokenArgs(token)]);
  assert.equal(wrongStatus.status, 1);
  assert.match(wrongStatus.stderr, /requires T-002 to be rejected/);

  const rejected = repo.cli(["set", "T-002", "rejected", "fixture rejection", ...tokenArgs(token)]);
  assert.equal(rejected.status, 0, rejected.stderr);
  const refreshed = { ...token, revision: repo.git("rev-parse", "HEAD") };
  assert.notEqual(refreshed.revision, token.revision);
  const invalid = repo.cli(["kaizen-add", "T-002", "--item", "line one\n## Done", ...tokenArgs(refreshed)]);
  assert.equal(invalid.status, 2);
  const added = repo.cli(["kaizen-add", "T-002", "--item", "Require clearer acceptance criteria", "--json", ...tokenArgs(refreshed)]);
  assert.equal(added.status, 0, added.stderr);
  const kaizen = readFileSync(join(repo.root, "factory/kaizen.md"), "utf8");
  assert.equal(kaizen.match(/- \[T-002\] Require clearer acceptance criteria/g)?.length, 1);
  assert.ok(kaizen.indexOf("- [T-002]") < kaizen.indexOf("## Done"));
  const beforeCommit = JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation;
  assert.equal(beforeCommit.expectedRevision, repo.git("rev-parse", "HEAD"));
  assert.notEqual(beforeCommit.expectedRevision, refreshed.revision);
  const commit = repo.cli(["commit-ledger", "factory: reject T-002", ...tokenArgs({
    ...token, revision: beforeCommit.expectedRevision,
  })]);
  assert.equal(commit.status, 0, commit.stderr);
  const afterCommit = JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation;
  assert.equal(afterCommit.expectedRevision, beforeCommit.expectedRevision);
  const staleDuplicate = repo.cli(["kaizen-add", "T-002", "--item", "Require clearer acceptance criteria", ...tokenArgs(token)]);
  assert.equal(staleDuplicate.status, 3);
  const currentToken = { ...token, revision: afterCommit.expectedRevision };
  const duplicate = repo.cli(["kaizen-add", "T-002", "--item", "Require clearer acceptance criteria", ...tokenArgs(currentToken)]);
  assert.equal(duplicate.status, 1);
  assert.equal(readFileSync(join(repo.root, "factory/kaizen.md"), "utf8"), kaizen);
  const finish = repo.cli(["operation-finish", "--json", ...tokenArgs(currentToken)]);
  assert.equal(finish.status, 0, finish.stderr);
});
