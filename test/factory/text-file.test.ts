import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FactoryRepo, plugin } from "./harness.ts";

const executable = join(plugin, "bin/factory");
const hostile = "it's `date` and $(whoami) and \"quoted\" and '; touch pwned; '";
const spec = `# T-002: Ready work

## Goal
Use \`npm test\`, $(whoami) and it's "quoted".

## Acceptance criteria
1. First (check: unit test)
2. Second (check: unit test)
3. Third (check: unit test)

## Out of scope
- Unrelated changes

## Files likely to change
- src/feature.ts: implement it

## Needs human
no
`;

function fixture(context: TestContext): FactoryRepo {
  const repo = new FactoryRepo("true", executable, (fresh) => fresh.write("factory/kaizen.md", "# Kaizen\n\n## Open\n\n## Done\n"));
  context.after(() => repo.dispose());
  return repo;
}

function ok(repo: FactoryRepo, args: string[], options: { cwd?: string; input?: string } = {}): string {
  const result = repo.cli(args, executable, options);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const events = (repo: FactoryRepo): Record<string, unknown>[] =>
  JSON.parse(readFileSync(join(repo.root, "factory/runs/T-002.json"), "utf8")).events;

test("--text-file keeps hostile text intact through a real shell heredoc", (context) => {
  const repo = fixture(context);
  const script = `"$0" set T-002 needs-human --text-file - <<'FACTORY_TEXT'\n${hostile}\nFACTORY_TEXT\n`;
  const result = repo.cli(["-c", script, executable], "/bin/sh");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(events(repo).at(-1)!.note, hostile);
  assert.ok(!existsSync(join(repo.root, "pwned")));
});

test("--text-file feeds log from stdin or a path, and a bad payload is still a usage error", (context) => {
  const repo = fixture(context);
  const payload = { round: 1, verdict: "PASS", feedback: "ok", notes: hostile };
  ok(repo, ["log", "T-002", "evaluate", "--text-file", "-"], { input: `${JSON.stringify(payload)}\n` });
  assert.equal(events(repo).at(-1)!.notes, hostile);
  repo.write("home/payload.json", JSON.stringify({ ...payload, round: 2 }));
  ok(repo, ["log", "T-002", "evaluate", "--text-file", "home/payload.json"]);
  assert.equal(events(repo).at(-1)!.round, 2);
  assert.equal(repo.cli(["log", "T-002", "evaluate", "--text-file", "-"], executable, { input: "{" }).status, 2);
  assert.equal(events(repo).length, 2);
});

test("spec-accept and kaizen-add read stdin as operation-exec children; a spec keeps its bytes", (context) => {
  const repo = fixture(context);
  ok(repo, ["operation-exec", "--json", "--", executable, "spec-accept", "T-002", "--json", "--text-file", "-"], { input: spec });
  assert.equal(readFileSync(join(repo.root, "factory/specs/T-002.md"), "utf8"), spec);
  ok(repo, ["set", "T-002", "rejected", "--text-file", "-"], { input: hostile });
  ok(repo, ["operation-exec", "--json", "--", executable, "kaizen-add", "T-002", "--json", "--text-file", "-"], { input: `${hostile}\n` });
  assert.ok(readFileSync(join(repo.root, "factory/kaizen.md"), "utf8").includes(`- [T-002] ${hostile}\n`));
});

test("--text-file refuses a second source, other commands, and unreadable, empty or binary input", (context) => {
  const repo = fixture(context);
  for (const [args, input, message] of [
    [["set", "T-002", "needs-human", "note", "--text-file", "-"], "x", /not both/],
    [["spec-accept", "T-002", "--content", spec, "--text-file", "-", "--dry-run"], spec, /not both/],
    [["show", "T-002", "--text-file", "-"], "x", /only supported by/],
    [["set", "T-002", "--text-file", "-"], "needs-human", /wrong number of arguments/],
    [["set", "T-002", "needs-human", "--text-file", "missing.txt"], "", /cannot read --text-file/],
    [["set", "T-002", "needs-human", "--text-file", "-"], " \n", /empty/],
    [["set", "T-002", "needs-human", "--text-file", "-"], "a\0b", /NUL-free/],
  ] as const) {
    const result = repo.cli([...args], executable, { input });
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, message);
  }
  assert.ok(!existsSync(join(repo.root, "factory/runs/T-002.json")));
});

test("baseline exports where a worktree's change started, and leaves the worktree alone", (context) => {
  const repo = fixture(context);
  const scratch = mkdtempSync(join(tmpdir(), "factory-baseline-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  repo.write("run me.sh", "#!/bin/sh\n");
  repo.git("add", "run me.sh");
  repo.git("update-index", "--chmod=+x", "run me.sh");
  repo.git("commit", "-qm", "script");
  const started = repo.git("rev-parse", "HEAD");
  const worktree = join(repo.root, ".claude/worktrees/w");
  repo.git("worktree", "add", "-q", "-b", "build", worktree);
  repo.write(".claude/worktrees/w/work.txt", "changed\n");
  repo.git("-C", worktree, "commit", "-qam", "change");
  repo.write(".claude/worktrees/w/work.txt", "uncommitted\n");
  repo.write("work.txt", "main moved on\n");
  repo.git("commit", "-qam", "later");
  const before = repo.git("-C", worktree, "status", "--porcelain");

  const target = join(scratch, "baseline");
  const preview = JSON.parse(ok(repo, ["baseline", "HEAD", target, "--dry-run", "--json"], { cwd: worktree })).data;
  assert.equal(preview.intent.commit, started);
  assert.ok(!existsSync(target));
  const { data } = JSON.parse(ok(repo, ["baseline", "HEAD", target, "--json"], { cwd: join(worktree, "factory") }));
  assert.deepEqual([data.commit, data.path, data.setup], [started, target, "true"]);
  assert.equal(readFileSync(join(target, "work.txt"), "utf8"), "base\n");
  assert.ok(statSync(join(target, "run me.sh")).mode & 0o100);
  assert.ok(!existsSync(join(target, ".git")));
  assert.equal(repo.git("-C", worktree, "status", "--porcelain"), before);
  assert.deepEqual(JSON.parse(ok(repo, ["coordinator-status", "--json"])).data.activeOperation, null);

  for (const [args, status, message] of [
    [["HEAD", target], 2, /does not exist yet/],
    [["HEAD", join(repo.root, "inside")], 2, /outside every checkout/],
    [["HEAD", join(scratch, "no/parent")], 2, /existing parent/],
    [["nope", join(scratch, "other")], 1, /unknown revision/],
  ] as const) {
    const result = repo.cli(["baseline", ...args], executable, { cwd: worktree });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, message);
  }
  assert.ok(!existsSync(join(scratch, "other")));
});
