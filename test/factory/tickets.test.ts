import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FactoryRepo } from "./harness.ts";

const originalTickets = new URL("../../factory/tickets/", import.meta.url);
const ticketPath = (id: string) => `factory/tickets/${id}.md`;

function readTicket(repo: FactoryRepo, id: string): string {
  return readFileSync(join(repo.root, ticketPath(id)), "utf8");
}

function replaceField(raw: string, key: string, value: string): string {
  return raw.replace(new RegExp(`^${key}: [^\\r\\n]*`, "m"), `${key}: ${value}`);
}

function reconcileFixture(repo: FactoryRepo, paths: string[]): void {
  repo.git("add", "--", ...paths);
  // Restoring the committed bytes leaves nothing staged, and git refuses an empty commit.
  if (repo.git("status", "--porcelain", "--", ...paths) !== "") repo.git("commit", "-qm", "install projection fixture");
  const result = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD")]);
  assert.equal(result.status, 0, result.stderr);
}

test("all twelve existing tickets round trip through a status edit without other changes", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const ids = Array.from({ length: 12 }, (_, index) => `T-${String(index + 1).padStart(3, "0")}`);
  for (const id of ids) repo.write(ticketPath(id), readFileSync(new URL(`${id}.md`, originalTickets), "utf8"));
  reconcileFixture(repo, ["factory/tickets"]);
  for (const id of ids) {
    const raw = readTicket(repo, id);
    const changed = repo.cli(["set", id, "specced"]);
    assert.equal(changed.status, 0, changed.stderr);
    assert.deepEqual(readFileSync(join(repo.root, ticketPath(id))), Buffer.from(replaceField(raw, "status", "specced")));
    // Restore the original bytes directly: "set" cannot move a ticket to merged.
    repo.write(ticketPath(id), raw);
    reconcileFixture(repo, ["factory/tickets"]);
    assert.deepEqual(readFileSync(join(repo.root, ticketPath(id))), Buffer.from(raw));
  }
});

test("P3 keeps reordered and unknown front matter, whitespace and original line endings", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const raw = "---\r\nowner: alice\r\npriority: 3\n# keep this\r\nstatus:\tready \t\r\ntype: feature\r\n" +
    "id: T-002\r\ntitle: Café: a title\r\nextra-key:   leave it  \r\n---\r\n\r\nBody text  \n---\r\nNo final newline";
  repo.write(ticketPath("T-002"), raw);
  reconcileFixture(repo, [ticketPath("T-002")]);
  const result = repo.cli(["set", "T-002", "specced"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(repo.root, ticketPath("T-002"))), Buffer.from(raw.replace("\tready", "\tspecced")));
});

test("a product candidate cannot merge edits to coordinator ticket bytes", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  repo.git("checkout", "-qb", "candidate");
  const candidate = readTicket(repo, "T-002").replace("source: manual", "owner: alice\nsource: manual");
  repo.write(ticketPath("T-002"), candidate);
  repo.git("commit", "-qam", "candidate updates ticket metadata");
  repo.git("checkout", "-q", "main");
  const approval = repo.cli(["set", "T-002", "approved", "fixture approval"]);
  assert.equal(approval.status, 0, approval.stderr);
  const revision = repo.git("rev-parse", "HEAD");
  const checkpoint = repo.git("rev-parse", "HEAD:factory");
  const result = repo.cli(["merge", "T-002", "candidate"]);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /candidate changes coordinator-owned factory\//);
  assert.equal(repo.git("rev-parse", "HEAD"), revision);
  assert.equal(repo.git("rev-parse", "HEAD:factory"), checkpoint);
  assert.doesNotMatch(readTicket(repo, "T-002"), /owner: alice/);
});

test("next and board explain blocked tickets without changing the next JSON contract", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const next = repo.cli(["next", "8"]);
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stderr, /T-003 blocked by T-002 \(ready\)/);
  assert.deepEqual(JSON.parse(next.stdout).map(({ id }: { id: string }) => id), ["T-002"]);
  const board = repo.cli(["board"]);
  assert.equal(board.status, 0, board.stderr);
  assert.match(board.stdout, /T-003  Blocked work \[blocked by T-002 \(ready\)\]/);
});

test("P5 rejects missing, self and cyclic dependencies with their actual chains", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const raw = readTicket(repo, "T-002");
  for (const [dependency, message] of [
    ["T-777", "missing dependency: T-002 -> T-777"],
    ["T-002", "cyclic dependency: T-002 -> T-002"],
    ["T-003", "cyclic dependency: T-002 -> T-003 -> T-002"],
  ]) {
    const invalid = replaceField(raw, "depends_on", `[${dependency}]`);
    repo.write(ticketPath("T-002"), invalid);
    reconcileFixture(repo, [ticketPath("T-002")]);
    for (const args of [["next", "8"], ["board"], ["set", "T-002", "specced"]]) {
      const result = repo.cli(args);
      assert.equal(result.status, 1, `${args.join(" ")}: ${result.stdout}`);
      assert.ok(result.stderr.includes(message), result.stderr);
    }
    const preflight = repo.cli(["preflight"]);
    assert.equal(preflight.status, 4, preflight.stderr);
    assert.ok(JSON.parse(preflight.stdout).problems.includes(message));
    assert.equal(readTicket(repo, "T-002"), invalid);
    assert.ok(!existsSync(join(repo.root, "factory/runs/T-002.json")));
  }
});

test("invalid ticket fields and CLI edits leave ticket and run records untouched", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const raw = readTicket(repo, "T-002");
  for (const [invalid, message] of [
    [replaceField(raw, "id", "T-099"), /id must match/],
    [replaceField(raw, "title", "   "), /title cannot be blank/],
    [replaceField(raw, "type", "invalid"), /type must be one of/],
    [replaceField(raw, "priority", "1.2"), /priority must be an integer/],
    [replaceField(raw, "status", "done"), /invalid status/],
    [replaceField(raw, "status", "ready\nstatus: rejected"), /duplicate status field/],
    [replaceField(raw, "depends_on", "[T-001,, T-003]"), /depends_on must contain ticket IDs/],
  ] as const) {
    repo.write(ticketPath("T-002"), invalid);
    reconcileFixture(repo, [ticketPath("T-002")]);
    const result = repo.cli(["set", "T-002", "specced"]);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
    assert.equal(readTicket(repo, "T-002"), invalid);
  }
  repo.write(ticketPath("T-002"), raw);
  reconcileFixture(repo, [ticketPath("T-002")]);
  const badStatus = repo.cli(["set", "T-002", "done"]);
  assert.equal(badStatus.status, 2, badStatus.stdout);
  assert.equal(readTicket(repo, "T-002"), raw);
  for (const args of [
    ["--priority", "NaN"], ["--type", "invalid"], ["--source", "seed\nstatus: merged"],
    ["--depends-on", "T-777"], ["--depends-on", "T-004"], ["--fixes", "T-wrong"], ["--new-file", "../elsewhere.js"],
  ]) {
    const result = repo.cli(["add", "--title", "Invalid input", ...args]);
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /factory:/);
  }
  assert.deepEqual(readdirSync(join(repo.root, "factory/tickets")).sort(), ["T-001.md", "T-002.md", "T-003.md"]);
  assert.deepEqual(readdirSync(join(repo.root, "factory/runs")), ["T-001.json"]);
});

test("intake supports dependency and fixes links, and lints tracked files with explicit new-file declarations", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  repo.write("public/js/status.js", "export {};\n");
  repo.git("add", "public/js/status.js");
  repo.git("commit", "-qm", "tracked browser code");
  const reconciledHead = repo.git("rev-parse", "HEAD");
  const registration = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", reconciledHead]);
  assert.equal(registration.status, 0, registration.stderr);
  const add = repo.cli(["add", "--title", "Fix labels", "--type", "fix", "--fixes", "T-001",
    "--depends-on", "T-001", "--depends-on", "T-002", "--new-file", "public/js/new.js",
    "--body", "Edit `public/js/status.js` and work.txt, add `public/js/new.js`, and remove public/app.js and missing.txt. `GET /api/statuses`."]);
  assert.equal(add.status, 0, add.stderr);
  assert.equal(add.stdout.trim(), "T-004");
  assert.match(add.stderr, /T-004: public\/app\.js is not tracked/);
  assert.match(add.stderr, /T-004: missing\.txt is not tracked/);
  assert.doesNotMatch(add.stderr, /status\.js|new\.js|work\.txt|\/api\/statuses/);
  const raw = readTicket(repo, "T-004");
  assert.match(raw, /^depends_on: \[T-001, T-002\]$/m);
  assert.match(raw, /^fixes: \[T-001\]$/m);
  assert.match(raw, /^new_files: \["public\/js\/new\.js"\]$/m);
  const result = repo.cli(["preflight"]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stderr, /T-004: public\/app\.js is not tracked/);
  assert.doesNotMatch(result.stderr, /status\.js|new\.js|work\.txt|\/api\/statuses/);
});

test("preflight warns about T-012's stale public/app.js without editing its request", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const raw = readFileSync(new URL("T-012.md", originalTickets), "utf8");
  repo.write(ticketPath("T-012"), raw);
  const result = repo.cli(["preflight"]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stderr, /T-012: public\/app\.js is not tracked/);
  assert.doesNotMatch(result.stderr, /\/api\/statuses/);
  assert.equal(readTicket(repo, "T-012"), raw);
});
