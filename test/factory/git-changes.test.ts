import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Policy } from "../../plugins/factory/scripts/policy.ts";
import { inspectChanges, type ChangeInspectionSuccess } from "../../plugins/factory/scripts/git-changes.ts";

const testPolicy = (overrides: Partial<Policy> = {}): Policy => ({
  defaultBranch: "main",
  maxParallel: 1,
  maxRounds: 1,
  maxDiffLines: 400,
  commands: { setup: "true", check: "true", e2e: "true", screenshot: null },
  editChecks: {},
  alwaysEscalate: [],
  migrations: null,
  models: { "spec-writer": "sonnet", builder: "sonnet", evaluator: "sonnet", approver: "sonnet" },
  supervisedCanary: null,
  ...overrides,
});

class DiffRepo {
  readonly root = mkdtempSync(join(tmpdir(), "factory-diff-evidence-"));
  private readonly env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Diff evidence test",
    GIT_AUTHOR_EMAIL: "diff-evidence@example.invalid",
    GIT_COMMITTER_NAME: "Diff evidence test",
    GIT_COMMITTER_EMAIL: "diff-evidence@example.invalid",
  };

  constructor() {
    this.git("init", "-q", "-b", "main");
    this.write("README.md", "baseline\n");
    this.commit("base");
  }

  git(...args: string[]): string {
    return execFileSync("git", args, {
      cwd: this.root,
      env: this.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  }

  candidate(): void {
    this.git("checkout", "-qb", "candidate");
  }

  write(path: string, contents: string | Uint8Array): void {
    const target = join(this.root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }

  commit(message: string): void {
    this.git("add", "-A");
    this.git("commit", "-qm", message);
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

function expectEscalation(result: ReturnType<typeof inspectChanges>): asserts result is ChangeInspectionSuccess {
  assert.equal(result.ok, true);
  assert.equal(result.mustEscalate, true);
}

function migrationRepo(context: { after(callback: () => void): void }): DiffRepo {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.write("migrations/001_base.sql", "CREATE TABLE accounts (id INTEGER);\n");
  repo.commit("migration baseline");
  repo.candidate();
  return repo;
}

const migrationPolicy = testPolicy({
  migrations: { path: "migrations/", destructive: "\\b(DROP|DELETE|RENAME)\\b" },
});

test("R100 renames into and out of a protected directory check both paths", (context) => {
  const into = new DiffRepo();
  const out = new DiffRepo();
  context.after(() => { into.dispose(); out.dispose(); });

  into.write("outside/incoming.ts", "same content\n");
  into.commit("add incoming source");
  into.candidate();
  mkdirSync(dirname(join(into.root, "plugins/factory/incoming.ts")), { recursive: true });
  renameSync(join(into.root, "outside/incoming.ts"), join(into.root, "plugins/factory/incoming.ts"));
  into.commit("rename into plugins");
  const intoResult = inspectChanges(into.root, "main", "candidate", testPolicy({ alwaysEscalate: ["plugins/"] }));
  expectEscalation(intoResult);
  assert.equal(intoResult.files[0]?.status, "R100");
  assert.equal(intoResult.files[0]?.previousPath, "outside/incoming.ts");
  assert.equal(intoResult.files[0]?.path, "plugins/factory/incoming.ts");
  assert.ok(intoResult.reasons.some((reason) => reason.includes("plugins/factory/incoming.ts")));

  out.write("plugins/factory/outgoing.ts", "same content\n");
  out.commit("add protected source");
  out.candidate();
  mkdirSync(dirname(join(out.root, "outside/outgoing.ts")), { recursive: true });
  renameSync(join(out.root, "plugins/factory/outgoing.ts"), join(out.root, "outside/outgoing.ts"));
  out.commit("rename out of plugins");
  const outResult = inspectChanges(out.root, "main", "candidate", testPolicy({ alwaysEscalate: ["plugins/"] }));
  expectEscalation(outResult);
  assert.equal(outResult.files[0]?.status, "R100");
  assert.equal(outResult.files[0]?.previousPath, "plugins/factory/outgoing.ts");
  assert.equal(outResult.files[0]?.path, "outside/outgoing.ts");
  assert.ok(outResult.reasons.some((reason) => reason.includes("plugins/factory/outgoing.ts")));
});

test("copy detection checks the source and destination of a C100 record", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.write("plugins/source.ts", "copied exactly\n");
  repo.commit("add copy source");
  repo.candidate();
  repo.write("outside/copy.ts", "copied exactly\n");
  repo.commit("copy protected source");

  const result = inspectChanges(repo.root, "main", "candidate", testPolicy({ alwaysEscalate: ["plugins/"] }));
  expectEscalation(result);
  assert.equal(result.files[0]?.status, "C100");
  assert.equal(result.files[0]?.previousPath, "plugins/source.ts");
  assert.equal(result.files[0]?.path, "outside/copy.ts");
  assert.ok(result.reasons.some((reason) => reason.includes("plugins/source.ts")));
});

test("NUL-delimited paths preserve tabs, newlines, and Unicode", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.candidate();
  const paths = ["src/tab\tname.ts", "src/line\nbreak.ts", "unicode/Grüße/東京.ts"];
  for (const path of paths) repo.write(path, "export {}\n");
  repo.commit("add unusual paths");

  const result = inspectChanges(repo.root, "main", "candidate", testPolicy());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(new Set(result.files.map((file) => file.path)), new Set(paths));
  assert.equal(result.diffLines, paths.length);
  assert.equal(result.mustEscalate, false);
});

test("binary numstat produces an unknown line count and escalates", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.candidate();
  repo.write("assets/payload.bin", Buffer.from([0, 255, 1, 2, 0, 127]));
  repo.commit("add binary payload");

  const result = inspectChanges(repo.root, "main", "candidate", testPolicy());
  expectEscalation(result);
  assert.equal(result.diffLines, null);
  assert.deepEqual(result.files.map(({ path, added, deleted, binary }) => ({ path, added, deleted, binary })), [
    { path: "assets/payload.bin", added: null, deleted: null, binary: true },
  ]);
  assert.ok(result.reasons.some((reason) => reason.includes("line count is unknown")));
});

test("missing and malformed refs return fail-closed structured errors", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.candidate();

  for (const [base, branch] of [["missing-base", "candidate"], ["main", "missing-branch"], ["bad ref", "candidate"]]) {
    const result = inspectChanges(repo.root, base!, branch!, testPolicy());
    assert.equal(result.ok, false);
    assert.equal(result.mustEscalate, true);
    assert.equal(result.diffLines, null);
    assert.deepEqual(result.files, []);
    assert.equal(result.reasons.length, 1);
    if (!result.ok) assert.ok(["INVALID_REF", "GIT_ERROR", "INDETERMINATE"].includes(result.error.code));
  }
});

test("new additive migrations pass, while destructive additions escalate", (context) => {
  const additive = migrationRepo(context);
  additive.write("migrations/002_add_preferences.sql", "CREATE TABLE preferences (id INTEGER);\n");
  additive.commit("add additive migration");
  const additiveResult = inspectChanges(additive.root, "main", "candidate", migrationPolicy);
  assert.equal(additiveResult.ok, true);
  if (additiveResult.ok) {
    assert.equal(additiveResult.mustEscalate, false);
    assert.equal(additiveResult.diffLines, 1);
  }

  const destructive = migrationRepo(context);
  destructive.write("migrations/002_drop_accounts.sql", "DROP TABLE accounts;\n");
  destructive.commit("add destructive migration");
  const destructiveResult = inspectChanges(destructive.root, "main", "candidate", migrationPolicy);
  expectEscalation(destructiveResult);
  assert.ok(destructiveResult.reasons.some((reason) => reason.includes("migration migrations/002_drop_accounts.sql contains DROP")));
});

test("editing or deleting an existing migration escalates even when the new text is additive", (context) => {
  const edited = migrationRepo(context);
  edited.write("migrations/001_base.sql", "CREATE TABLE accounts (id INTEGER, label TEXT);\n");
  edited.commit("edit existing migration");
  const editResult = inspectChanges(edited.root, "main", "candidate", migrationPolicy);
  expectEscalation(editResult);
  assert.ok(editResult.reasons.some((reason) => reason.includes("edits existing migration migrations/001_base.sql")));

  const deleted = migrationRepo(context);
  rmSync(join(deleted.root, "migrations/001_base.sql"));
  deleted.commit("delete existing migration");
  const deleteResult = inspectChanges(deleted.root, "main", "candidate", migrationPolicy);
  expectEscalation(deleteResult);
  assert.ok(deleteResult.reasons.some((reason) => reason.includes("deletes migrations/001_base.sql")));
  assert.ok(deleteResult.reasons.some((reason) => reason.includes("edits existing migration migrations/001_base.sql")));
});

test("protected files match exactly and protected directories match only on a path boundary", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.candidate();
  for (const path of ["secrets/config.json.backup", "plugins-old/module.ts", "secrets/config.json", "plugins/module.ts"]) {
    repo.write(path, "fixture\n");
  }
  repo.commit("exercise protected boundaries");

  const result = inspectChanges(repo.root, "main", "candidate", testPolicy({
    alwaysEscalate: ["secrets/config.json", "plugins/"],
  }));
  expectEscalation(result);
  assert.ok(result.reasons.some((reason) => reason === "touches protected path secrets/config.json"));
  assert.ok(result.reasons.some((reason) => reason === "touches protected path plugins/module.ts"));
  assert.ok(!result.reasons.some((reason) => reason.includes("config.json.backup")));
  assert.ok(!result.reasons.some((reason) => reason.includes("plugins-old")));
});

test("alwaysEscalate globs anchor to the full path and keep * inside one directory", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.candidate();
  const paths = [
    "src/lib/x/a.server.ts", "src/lib/x/d/a.server.ts", "src/lib/x/a.ts",
    "docker-compose.yml", "docker-compose.prod.yml", "deploy/docker-compose.yml",
    "src/lib/x/answer-check.ts", "docs/LISA_3_K.xlsx", "docs/LISA_4_K.xlsx",
  ];
  for (const path of paths) repo.write(path, "fixture\n");
  repo.commit("exercise globs");

  const result = inspectChanges(repo.root, "main", "candidate", testPolicy({
    alwaysEscalate: ["src/lib/x/**/*.server.ts", "docker-compose*.yml", "src/lib/x/answer-*.ts", "docs/LISA_3_*"],
  }));
  expectEscalation(result);
  const hit = (path: string) => result.reasons.includes(`touches protected path ${path}`);
  for (const path of ["src/lib/x/a.server.ts", "src/lib/x/d/a.server.ts", "docker-compose.yml",
    "docker-compose.prod.yml", "src/lib/x/answer-check.ts", "docs/LISA_3_K.xlsx"]) {
    assert.ok(hit(path), `${path} should match`);
  }
  for (const path of ["src/lib/x/a.ts", "deploy/docker-compose.yml", "docs/LISA_4_K.xlsx"]) {
    assert.ok(!hit(path), `${path} should not match`);
  }
});

test("400 changed lines are allowed and 401 changed lines escalate", (context) => {
  const atLimit = new DiffRepo();
  const overLimit = new DiffRepo();
  context.after(() => { atLimit.dispose(); overLimit.dispose(); });
  atLimit.candidate();
  overLimit.candidate();
  atLimit.write("generated/limit.txt", `${Array.from({ length: 400 }, (_, index) => `line ${index}`).join("\n")}\n`);
  overLimit.write("generated/over-limit.txt", `${Array.from({ length: 401 }, (_, index) => `line ${index}`).join("\n")}\n`);
  atLimit.commit("add 400 lines");
  overLimit.commit("add 401 lines");

  const atLimitResult = inspectChanges(atLimit.root, "main", "candidate", testPolicy());
  assert.equal(atLimitResult.ok, true);
  if (atLimitResult.ok) {
    assert.equal(atLimitResult.diffLines, 400);
    assert.equal(atLimitResult.mustEscalate, false);
  }
  const overLimitResult = inspectChanges(overLimit.root, "main", "candidate", testPolicy());
  expectEscalation(overLimitResult);
  assert.equal(overLimitResult.diffLines, 401);
  assert.ok(overLimitResult.reasons.some((reason) => reason === "diff is 401 lines (limit 400)"));
});

const lines = (count: number, tag = "line") => `${Array.from({ length: count }, (_, index) => `${tag} ${index}`).join("\n")}\n`;

test("maxTestDiffLines caps test and non-test files separately and names the crossed cap", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.candidate();
  repo.write("src/a.ts", lines(3, "source"));
  for (const [index, path] of ["a.test.ts", "src/b.spec.ts", "src/c.selftest.ts", "src/d.selftest.tsx", "e2e/helper.txt"].entries()) {
    repo.write(path, lines(2, `test ${index}`));
  }
  repo.commit("source and tests");
  const inspect = (overrides: Partial<Policy>) => {
    const result = inspectChanges(repo.root, "main", "candidate", testPolicy(overrides));
    assert.equal(result.ok, true);
    return result.reasons;
  };
  assert.deepEqual(inspect({ maxDiffLines: 3, maxTestDiffLines: 10 }), []);
  assert.deepEqual(inspect({ maxDiffLines: 2, maxTestDiffLines: 10 }), ["non-test diff is 3 lines (maxDiffLines limit 2)"]);
  assert.deepEqual(inspect({ maxDiffLines: 3, maxTestDiffLines: 9 }), ["test diff is 10 lines (maxTestDiffLines limit 9)"]);
  assert.deepEqual(inspect({ maxDiffLines: 2, maxTestDiffLines: 9 }).length, 2);
  assert.deepEqual(inspect({ maxDiffLines: 12 }), ["diff is 13 lines (limit 12)"]);
});

test("a rename counts as test lines only when both paths are tests", (context) => {
  const repo = new DiffRepo();
  context.after(() => repo.dispose());
  repo.write("src/out.ts", lines(20, "out"));
  repo.write("src/in.test.ts", lines(20, "in"));
  repo.write("e2e/stay.ts", lines(20, "stay"));
  repo.commit("files to rename");
  repo.candidate();
  repo.git("mv", "src/out.ts", "src/out.test.ts");
  repo.git("mv", "src/in.test.ts", "src/in.ts");
  repo.git("mv", "e2e/stay.ts", "e2e/moved.ts");
  for (const [path, tag] of [["src/out.test.ts", "out"], ["src/in.ts", "in"], ["e2e/moved.ts", "stay"]] as const) {
    repo.write(path, `${lines(20, tag)}extra\n`);
  }
  repo.commit("rename");

  const result = inspectChanges(repo.root, "main", "candidate", testPolicy({ maxDiffLines: 1, maxTestDiffLines: 0 }));
  expectEscalation(result);
  assert.deepEqual(result.reasons, [
    "non-test diff is 2 lines (maxDiffLines limit 1)",
    "test diff is 1 lines (maxTestDiffLines limit 0)",
  ]);
});
