import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PrWorld } from "./pr-world.ts";

const remoteRef = (world: PrWorld, ref: string) => world.repo.git("--git-dir", world.remote, "rev-parse", ref);
const pull = (world: PrWorld) => {
  world.repo.git("fetch", "-q", "origin");
  world.repo.git("merge", "-q", "--ff-only", "origin/main");
};

test("ledger-init keeps the records' history, drops the code and moves the coordinator", (t) => {
  const world = new PrWorld(t);
  world.factory("log", "T-002", "build", JSON.stringify({ round: 1, branch: "x", worktree: "y" }));
  const before = world.factory("board", "--json");
  const ledger = world.moveLedger();

  assert.deepEqual(world.repo.git("-C", ledger, "ls-files").split("\n").map((path) => path.split("/").slice(0, 2).join("/"))
    .filter((path, index, all) => all.indexOf(path) === index), ["factory/README.md", "factory/kaizen.md", "factory/runs", "factory/specs", "factory/tickets"]);
  assert.throws(() => world.repo.git("merge-base", "main", "factory-ledger"), "the ledger must share no history with main");
  assert.equal(world.repo.git("log", "--format=%s", "factory-ledger").split("\n").at(-1), "factory: start the ledger branch");
  assert.match(world.repo.git("log", "--format=%s", "factory-ledger"), /fixture baseline/);
  assert.equal(world.repo.git("log", "--format=%cI", "--diff-filter=A", "factory-ledger", "--", "factory/tickets/T-002.md"),
    world.repo.git("log", "--format=%cI", "--diff-filter=A", "main", "--", "factory/tickets/T-002.md"), "intake dates feed the census");
  // Same tickets, read from the main checkout.
  assert.deepEqual(JSON.parse(world.factory("board", "--json")).data, JSON.parse(before).data);
  // Running it again changes nothing.
  const tip = world.repo.git("rev-parse", "factory-ledger");
  world.factory("ledger-init", "--path", ledger, "--json");
  assert.equal(world.repo.git("rev-parse", "factory-ledger"), tip);
});

test("with a ledger branch a ticket goes from build to merged and the factory never touches main", (t) => {
  const world = new PrWorld(t);
  world.moveLedger();
  const main = world.repo.git("rev-parse", "main");
  assert.equal(world.repo.cli(["preflight"], undefined, { env: world.env }).status, 0);

  assert.throws(() => world.repo.git("push", "-q", "origin", "main~1:refs/heads/main", "--force"), /main is protected/, "the remote must refuse direct pushes");

  const candidate = world.build("T-002", "work.txt", "changed by T-002\n", "MERGE");
  const opened = world.sync();
  assert.equal(opened.status, 0, opened.stderr + opened.stdout);
  assert.match(opened.stdout, /T-002 {2}PR #1 opened/);
  assert.equal(world.repo.git("rev-parse", "main"), main, "local main must not move");
  assert.equal(remoteRef(world, "refs/heads/main"), main, "remote main must not move");
  assert.deepEqual(world.repo.git("log", "--format=%s", `origin/main..${candidate}`).split("\n"), ["build T-002"]);
  assert.equal(remoteRef(world, "refs/heads/factory-ledger"), world.repo.git("rev-parse", "factory-ledger"), "the ledger is backed up");

  const mergeCommit = world.mergeOnGitHub(1, "reviewer", "Looks right.\nreview: 9m");
  const merged = world.sync();
  assert.equal(merged.status, 0, merged.stderr + merged.stdout);
  assert.match(merged.stdout, /T-002 {2}merged: PR #1 by reviewer/);
  assert.equal(world.status("T-002"), "merged");
  assert.equal(world.repo.git("rev-parse", "main"), main, "pr-sync must not move the person's checkout");
  const events = world.events("T-002");
  assert.equal(events.find((event) => event.stage === "human-approval")!.candidate, mergeCommit);
  assert.equal(events.find((event) => event.stage === "merge")!.result, "merged");
  assert.equal(events.at(-1)!.stage, "pr-decision");

  // The next build needs the merged code: preflight says so until main is pulled, with no re-registration.
  const stale = world.repo.cli(["preflight"], undefined, { env: world.env });
  assert.equal(stale.status, 4);
  assert.match(stale.stderr, /behind origin\/main; run git pull --ff-only/);
  pull(world);
  assert.equal(world.repo.cli(["preflight"], undefined, { env: world.env }).status, 0);
  world.build("T-003", "other.txt", "more\n", "ESCALATE");
  assert.match(world.sync().stdout, /T-003 {2}PR #2 opened/);
  world.update(2, { state: "CLOSED", closedAt: "2020-01-01T00:20:00Z", closedBy: "reviewer",
    comments: [{ body: "Wrong idea.\nkaizen: ask first", createdAt: "2020-01-01T00:19:00Z", author: { login: "reviewer" } }] });
  assert.equal(world.sync().status, 0);
  assert.equal(world.status("T-003"), "rejected");
  assert.match(readFileSync(join(world.records, "factory/kaizen.md"), "utf8"), /\[T-003\] ask first/);
  assert.equal(world.repo.git("status", "--porcelain"), "", "nothing is written in the main checkout");
});

test("a build on commits that never went through review does not become a pull request", (t) => {
  const world = new PrWorld(t);
  world.moveLedger();
  world.repo.write("local.txt", "unreviewed\n");
  world.repo.git("add", "local.txt");
  world.repo.git("commit", "-qm", "local only");
  const preflight = world.repo.cli(["preflight"], undefined, { env: world.env });
  assert.equal(preflight.status, 4);
  assert.match(preflight.stderr, /main has 1 commit\(s\) that are not on origin\/main/);
  world.build("T-002", "work.txt", "changed\n", "MERGE");
  const result = world.sync();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /T-002 {2}error: the build starts from main commits that are not on origin\/main/);
  assert.ok(!existsSync(world.statePath) || world.state().prs.length === 0);
});

test("a person's human-approve leads to a pull request, never to a local merge", (t) => {
  const world = new PrWorld(t);
  world.moveLedger();
  world.build("T-002", "work.txt", "changed\n", "MERGE");
  world.factory("set", "T-002", "needs-human", "stopped by a person");
  const refused = world.repo.cli(["merge", "T-002", "build-T-002"], undefined, { env: world.env });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /never merges into main/);
  world.factory("log", "T-002", "approve", JSON.stringify({ decision: "ESCALATE", reason: "unsure", mustEscalate: false }));
  world.factory("human-approve", "T-002", "build-T-002", "fine as is");
  assert.match(world.sync().stdout, /T-002 {2}PR #1 opened/);
  assert.match(world.state().prs[0]!.body, /Accepted by a person/);
});

test("ledger writes fail closed: a builder worktree, an edited policy, an unmerged commit, a missing init", (t) => {
  const world = new PrWorld(t);
  const run = (args: string[], cwd?: string) => world.repo.cli(args, undefined, { env: world.env, ...(cwd ? { cwd } : {}) });
  const config = join(world.repo.root, "factory/config.json");
  const legacy = readFileSync(config, "utf8");
  writeFileSync(config, legacy.replace('"pullRequests"', '"ledger": {"branch": "factory-ledger"},\n  "pullRequests"'));
  world.repo.git("commit", "-qam", "policy only");
  const early = run(["set", "T-002", "specced"]);
  assert.equal(early.status, 3);
  assert.match(early.stderr, /run factory ledger-init/);
  assert.equal(run(["config", "--json"]).status, 0, "the hooks still need the policy");
  world.repo.git("reset", "-q", "--hard", "HEAD^");

  world.moveLedger();
  const candidate = world.build("T-002", "work.txt", "changed\n", "MERGE");
  const worker = run(["set", "T-002", "rejected", "x"], join(world.repo.root, ".claude/worktrees/T-002"));
  assert.equal(worker.status, 3);
  assert.match(worker.stderr, /writes must run from the coordinator checkout/);
  assert.equal(world.sync().status, 0);
  const unmerged = run(["record-merge", "T-002", candidate, "claimed"]);
  assert.equal(unmerged.status, 1);
  assert.match(unmerged.stderr, /nothing was merged/);
  // An older commit is on main too, but the pull request is still open.
  const claimed = run(["record-merge", "T-002", "origin/main", "claimed"]);
  assert.equal(claimed.status, 1);
  assert.match(claimed.stderr, /pull request #1 of T-002 is OPEN, not merged/);
  assert.equal(world.status("T-002"), "approved");
  // Another branch may be checked out, as long as the policy is main's.
  world.repo.git("switch", "-qc", "feature");
  assert.equal(run(["log", "T-002", "approve", JSON.stringify({ decision: "MERGE", reason: "again", mustEscalate: false })]).status, 0);
  const reviewed = readFileSync(config, "utf8");
  writeFileSync(config, reviewed.replace('"maxRounds": 2', '"maxRounds": 9'));
  world.repo.git("commit", "-qam", "loosen the policy off main");
  assert.match(run(["set", "T-002", "needs-human", "x"]).stderr, /differs from the one on main/);
  world.repo.git("switch", "-q", "main");
  writeFileSync(config, readFileSync(config, "utf8").replace('"maxRounds": 2', '"maxRounds": 9'));
  const edited = run(["set", "T-002", "needs-human", "x"]);
  assert.equal(edited.status, 3);
  assert.match(edited.stderr, /differs from the one on main/);
  assert.equal(world.status("T-002"), "approved");
});

test("ledger-init keeps every record when main was cleaned up in parts, and rebuilds a lost worktree", (t) => {
  const world = new PrWorld(t);
  world.repo.write("factory/tickets/.gitkeep", "");
  world.repo.git("add", "factory/tickets/.gitkeep");
  world.repo.git("commit", "-qm", "keep the directory");
  world.factory("coordinator-register", "--re-register", "--reconciled-head", world.repo.git("rev-parse", "HEAD"));
  const board = JSON.parse(world.factory("board", "--json")).data;
  world.repo.git("rm", "-rq", "factory/specs", "factory/tickets/T-001.md");
  world.repo.git("commit", "-qm", "first half of the cleanup");
  world.repo.git("rm", "-q", "factory/tickets/T-002.md", "factory/tickets/T-003.md");
  world.repo.git("commit", "-qm", "second half, .gitkeep left behind");
  const ledger = world.moveLedger();
  assert.deepEqual(JSON.parse(world.factory("board", "--json")).data, board);
  assert.ok(existsSync(join(ledger, "factory/specs/T-002.md")));

  // The worktree folder is gone; the branch has everything.
  world.repo.git("worktree", "remove", "--force", ledger);
  world.factory("ledger-init", "--path", ledger, "--json");
  assert.deepEqual(JSON.parse(world.factory("board", "--json")).data, board);
});

test("ledger-init --dry-run previews without asking the remote about the ledger", (t) => {
  const world = new PrWorld(t);
  const file = join(world.repo.root, "factory/config.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.ledger = { branch: "factory-ledger" };
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  world.repo.git("commit", "-qam", "name the ledger");
  world.repo.git("push", "-q", "origin", "main");
  const preview = world.repo.cli(["ledger-init", "--dry-run"], undefined, { env: world.env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /remote not checked \(dry run\)/);
  assert.throws(() => remoteRef(world, "refs/heads/factory-ledger"), "a preview must not create the ledger on the remote");
});

test("pr-sync pushes the ledger again when the remote lost it, even though this checkout's tracking ref still names it", (t) => {
  const world = new PrWorld(t);
  world.moveLedger();
  assert.equal(world.sync().status, 0);
  world.repo.git("fetch", "-q", "origin");
  const tip = world.repo.git("rev-parse", "factory-ledger");
  assert.equal(world.repo.git("rev-parse", "refs/remotes/origin/factory-ledger"), tip);
  world.repo.git("--git-dir", world.remote, "update-ref", "-d", "refs/heads/factory-ledger");
  const synced = world.sync();
  assert.equal(synced.status, 0, synced.stderr + synced.stdout);
  assert.equal(remoteRef(world, "refs/heads/factory-ledger"), tip, "the records' only off-machine copy must come back");
});
