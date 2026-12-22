import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { authorityProviderPaths } from "../../plugins/factory/scripts/authority-provider.ts";
import { FactoryRepo, plugin } from "./harness.ts";

const fakeGh = resolve(fileURLToPath(import.meta.url), "../../fixtures/fake-gh/gh.mjs");

// Shorten the selected deadline in the sync process only, leaving the real CLI
// and fake gh children untouched. A command with no deadline remains unbounded.
function syncWithShortDeadline(world: PrWorld, target: "auth" | "api" | "merge", ...args: string[]) {
  const preload = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const target = ${JSON.stringify(target)};
    for (const method of ["execFileSync", "spawnSync"]) {
      const original = childProcess[method];
      childProcess[method] = (file, args, options) => {
        const matches = target === "merge"
          ? file === process.execPath && args[2] === "merge"
          : file === "gh" && args[0] === target;
        return original(file, args, matches && options.timeout ? { ...options, timeout: 1 } : options);
      };
    }
    syncBuiltinESMExports();
  `;
  return world.repo.cli(["--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    join(plugin, "scripts/pr-sync.ts"), ...args], process.execPath, { env: world.env });
}

interface FakePr {
  number: number; state: string; headRefName: string; headRefOid: string; body: string; createdAt: string;
  mergedAt: string | null; closedAt: string | null; mergeCommit: { oid: string } | null; mergedBy: { login: string } | null;
  closedBy: string | null; comments: Array<{ body: string; createdAt: string; author: { login: string } }>;
}

class PrWorld {
  readonly repo: FactoryRepo;
  readonly remote: string;
  readonly reviewer: string;
  readonly statePath: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(t: TestContext) {
    let remote = "";
    let origin = "";
    this.repo = new FactoryRepo("true", undefined, (repo) => {
      remote = join(repo.root, "home/remote.git");
      repo.git("init", "-q", "--bare", "-b", "main", remote);
      // The coordinator requires an HTTPS/SSH origin and keys host-wide authority state by it,
      // so each run gets its own origin; insteadOf routes it to the local bare repo.
      origin = `https://example.invalid/acme/factory-pr-${randomUUID()}.git`;
      repo.git("remote", "add", "origin", origin);
      repo.git("config", `url.${remote}.insteadOf`, origin);
      const config = JSON.parse(readFileSync(join(repo.root, "factory/config.json"), "utf8"));
      config.pullRequests = { remote: "origin", branchPrefix: "factory/" };
      repo.write("factory/config.json", `${JSON.stringify(config, null, 2)}\n`);
      repo.write("factory/kaizen.md", readFileSync(join(plugin, "templates/kaizen.md"), "utf8"));
    });
    t.after(() => this.repo.dispose());
    // coordinator-register writes the authority record under the host state root, outside the temp repo.
    t.after(() => rmSync(authorityProviderPaths(origin).record, { force: true }));
    this.remote = remote;
    this.repo.git("push", "-q", "origin", "main");
    this.reviewer = join(this.repo.root, "home/reviewer");
    this.repo.git("clone", "-q", this.remote, this.reviewer);
    const bin = join(this.repo.root, "home/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\nexec node ${JSON.stringify(fakeGh)} "$@"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    this.statePath = join(this.repo.root, "home/gh-state.json");
    this.env = { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: this.statePath, FAKE_GH_REMOTE: this.remote };
  }

  factory(...args: string[]): string {
    const result = this.repo.cli(args, undefined, { env: this.env });
    assert.equal(result.status, 0, `factory ${args.join(" ")}: ${result.stderr}\n${result.stdout}`);
    return result.stdout;
  }

  sync(...args: string[]) {
    return this.repo.cli(["pr-sync", ...args], undefined, { env: this.env });
  }

  /** A builder's worktree branch with one commit, then the evaluator and approver events. */
  build(id: string, file: string, contents: string, decision: "MERGE" | "ESCALATE"): string {
    const branch = `build-${id}`;
    const worktree = join(this.repo.root, `.claude/worktrees/${id}`);
    // As in a real run, the builder branches after ledger commits the remote has not seen.
    this.factory("set", id, "building");
    this.repo.git("worktree", "add", "-q", "-b", branch, worktree, "main");
    writeFileSync(join(worktree, file), contents);
    this.repo.git("-C", worktree, "add", file);
    this.repo.git("-C", worktree, "commit", "-qm", `build ${id}`);
    this.factory("log", id, "build", JSON.stringify({ round: 1, branch, worktree }));
    this.factory("log", id, "evaluate", JSON.stringify({ round: 1, verdict: "PASS", feedback: "all criteria met" }));
    this.factory("log", id, "approve", JSON.stringify({ decision, reason: `approver says ${decision}`, mustEscalate: decision === "ESCALATE" }));
    if (decision === "MERGE") this.factory("set", id, "approved");
    else this.factory("set", id, "needs-human", "approver escalated");
    return this.repo.git("rev-parse", branch);
  }

  state(): { prs: FakePr[]; calls: string[] } {
    return JSON.parse(readFileSync(this.statePath, "utf8"));
  }

  update(number: number, change: Partial<FakePr>): void {
    const state = this.state();
    Object.assign(state.prs.find((pr) => pr.number === number)!, change);
    writeFileSync(this.statePath, JSON.stringify(state));
  }

  /** What GitHub's Merge button does: a --no-ff merge of the PR head into the remote default branch. */
  mergeOnGitHub(number: number, login: string, comment?: string): string {
    const pr = this.state().prs.find((item) => item.number === number)!;
    const git = (...args: string[]) => this.repo.git("-C", this.reviewer, ...args);
    git("fetch", "-q", "origin");
    git("checkout", "-q", "-B", "main", "origin/main");
    git("merge", "-q", "--no-ff", "-m", `Merge pull request #${number}`, `origin/${pr.headRefName}`);
    git("push", "-q", "origin", "main");
    const oid = git("rev-parse", "HEAD");
    this.update(number, { state: "MERGED", mergedAt: "2020-01-01T00:14:00Z", mergeCommit: { oid }, mergedBy: { login },
      comments: comment ? [{ body: comment, createdAt: "2020-01-01T00:13:00Z", author: { login } }] : [] });
    return oid;
  }

  events(id: string): Array<Record<string, unknown>> {
    return JSON.parse(readFileSync(join(this.repo.root, `factory/runs/${id}.json`), "utf8")).events;
  }

  status(id: string): string {
    return readFileSync(join(this.repo.root, `factory/tickets/${id}.md`), "utf8").match(/^status: (\S+)$/m)![1]!;
  }
}

test("pr-sync: approved work becomes a PR, the GitHub merge is integrated through the factory merge", (t) => {
  const world = new PrWorld(t);
  const candidate = world.build("T-002", "work.txt", "changed by T-002\n", "MERGE");

  const preview = world.sync("--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /T-002 {2}would open a PR from factory\/T-002/);
  assert.ok(!existsSync(world.statePath) || world.state().prs.length === 0, "dry run must not create a PR");

  const opened = world.sync();
  assert.equal(opened.status, 0, opened.stderr + opened.stdout);
  assert.match(opened.stdout, /T-002 {2}PR #1 opened https:\/\/github.test\/owner\/repo\/pull\/1/);
  const pr = world.state().prs[0]!;
  assert.equal(pr.headRefOid, candidate);
  assert.equal(pr.headRefName, "factory/T-002");
  assert.match(pr.body, /Approved by the factory/);
  assert.match(pr.body, /Evaluator: PASS, all criteria met/);
  // The remote default branch already carried the coordinator's ledger when the PR opened,
  // so the PR diff is only the build.
  const remoteMain = world.repo.git("--git-dir", world.remote, "rev-parse", "refs/heads/main");
  assert.equal(world.repo.git("merge-base", remoteMain, candidate), world.repo.git("merge-base", "main", candidate));
  assert.deepEqual(world.repo.git("diff", "--name-only", `${remoteMain}...${candidate}`).split("\n"), ["work.txt"]);
  const prEvent = world.events("T-002").at(-1)!;
  assert.deepEqual([prEvent.stage, prEvent.number, prEvent.head, prEvent.branch], ["pr", 1, candidate, "factory/T-002"]);

  const waiting = world.sync();
  assert.equal(waiting.status, 0, waiting.stderr);
  assert.match(waiting.stdout, /T-002 {2}awaiting review in PR #1/);
  assert.equal(world.state().prs.length, 1, "an open PR is not opened twice");

  const mergeCommit = world.mergeOnGitHub(1, "reviewer", "Looks right.\nreview: 9m");
  const merged = world.sync();
  assert.equal(merged.status, 0, merged.stderr + merged.stdout);
  assert.match(merged.stdout, /T-002 {2}merged: PR #1 by reviewer, 14 min/);
  assert.equal(world.status("T-002"), "merged");
  world.repo.git("merge-base", "--is-ancestor", mergeCommit, "main");
  assert.equal(readFileSync(join(world.repo.root, "work.txt"), "utf8"), "changed by T-002\n");
  const events = world.events("T-002");
  const decision = events.find((event) => event.stage === "pr-decision")!;
  assert.deepEqual([decision.decision, decision.by, decision.latencyMinutes, decision.reviewMinutes, decision.head],
    ["MERGED", "reviewer", 14, 9, candidate]);
  assert.equal(events.find((event) => event.stage === "human-approval")!.candidate, mergeCommit);
  const mergeEvent = events.findLast((event) => event.stage === "merge")!;
  assert.equal(mergeEvent.result, "merged");
  assert.ok(events.indexOf(mergeEvent) < events.indexOf(decision), "pr-decision is logged after the merge succeeds");

  const idle = world.sync();
  assert.equal(idle.status, 0, idle.stderr);
  assert.match(idle.stdout, /nothing waiting on a person/);
});

test("pr-sync: an escalation becomes a PR; closing it rejects the ticket and files the kaizen item", (t) => {
  const world = new PrWorld(t);
  // T-002 is a finished prerequisite: it reaches merged through its own PR and the GitHub merge.
  world.build("T-002", "work.txt", "changed by T-002\n", "MERGE");
  assert.equal(world.sync().status, 0);
  world.mergeOnGitHub(1, "reviewer");
  assert.equal(world.sync().status, 0);
  assert.equal(world.status("T-002"), "merged");

  const candidate = world.build("T-003", "other.txt", "risky\n", "ESCALATE");
  const opened = world.sync();
  assert.equal(opened.status, 0, opened.stderr + opened.stdout);
  assert.match(world.state().prs[1]!.body, /Escalated to a person/);

  world.update(2, { state: "CLOSED", closedAt: "2020-01-01T02:00:00Z", closedBy: "closer", comments: [
    { body: "Wrong approach, the file belongs elsewhere.\nkaizen: spec writer names the target file\nreview: 1h", createdAt: "2020-01-01T01:59:00Z",
      author: { login: "closer" } }] });
  const timedOut = syncWithShortDeadline(world, "api", "--json");
  assert.equal(timedOut.status, 1, timedOut.stderr);
  const outcomes = JSON.parse(timedOut.stdout).data.outcomes;
  const failure = outcomes.find((outcome: { id: string }) => outcome.id === "T-003");
  assert.equal(failure.error, true);
  assert.match(failure.detail, /ETIMEDOUT/);
  assert.equal(world.status("T-003"), "needs-human");
  assert.ok(!world.events("T-003").some((event) => event.stage === "pr-decision"));

  const closed = world.sync();
  assert.equal(closed.status, 0, closed.stderr + closed.stdout);
  assert.match(closed.stdout, /T-003 {2}rejected: PR #2 closed by closer: Wrong approach, the file belongs elsewhere\./);
  assert.equal(world.status("T-003"), "rejected");
  const decision = world.events("T-003").find((event) => event.stage === "pr-decision")!;
  assert.deepEqual([decision.decision, decision.by, decision.latencyMinutes, decision.reviewMinutes, decision.head],
    ["CLOSED", "closer", 120, 60, candidate]);
  assert.match(readFileSync(join(world.repo.root, "factory/kaizen.md"), "utf8"), /spec writer names the target file/);
  const status = JSON.parse(world.factory("coordinator-status", "--json")).data;
  assert.equal(status.activeOperation, null, "the kaizen operation is finished");
  assert.equal(world.repo.git("status", "--porcelain"), "");
});

test("pr-sync adopts a PR that exists on GitHub but was never logged", (t) => {
  const world = new PrWorld(t);
  const candidate = world.build("T-002", "work.txt", "changed\n", "MERGE");
  // A previous run pushed the branch and created the PR, then failed before logging it.
  world.repo.git("push", "-q", "origin", `${candidate}:refs/heads/factory/T-002`);
  const body = join(world.repo.root, "home/body.md");
  writeFileSync(body, "earlier run\n");
  execFileSync(process.execPath, [fakeGh, "pr", "create", "--base", "main", "--head", "factory/T-002", "--title", "t", "--body-file", body],
    { env: { ...process.env, ...world.env } });
  const synced = world.sync();
  assert.equal(synced.status, 0, synced.stderr + synced.stdout);
  assert.match(synced.stdout, /T-002 {2}PR #1 adopted/);
  assert.equal(world.state().prs.length, 1, "no second PR is created for the same head");
  assert.equal(world.events("T-002").filter((event) => event.stage === "pr").length, 1);
});

test("pr-sync retries a merge decision after human-approve already succeeded", (t) => {
  const world = new PrWorld(t);
  world.build("T-002", "work.txt", "changed\n", "MERGE");
  assert.equal(world.sync().status, 0);
  const mergeCommit = world.mergeOnGitHub(1, "reviewer");
  world.repo.git("fetch", "-q", "origin");
  world.factory("human-approve", "T-002", mergeCommit, "approved before the failure");
  const retried = syncWithShortDeadline(world, "merge");
  assert.equal(retried.status, 0, retried.stderr + retried.stdout);
  assert.match(retried.stdout, /T-002 {2}merged/);
  assert.equal(world.status("T-002"), "merged");
  assert.equal(world.events("T-002").filter((event) => event.stage === "pr-decision").length, 1);
});

test("pr-sync fails closed when the remote default branch has work the coordinator lacks", (t) => {
  const world = new PrWorld(t);
  world.build("T-002", "work.txt", "changed\n", "MERGE");
  const git = (...args: string[]) => world.repo.git("-C", world.reviewer, ...args);
  writeFileSync(join(world.reviewer, "outside.txt"), "pushed outside the factory\n");
  git("add", "outside.txt");
  git("commit", "-qm", "outside");
  git("push", "-q", "origin", "HEAD:main");
  const result = world.sync();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /T-002 {2}error: origin\/main has commits the coordinator's main lacks/);
  assert.equal(world.state().prs.length, 0);
  assert.equal(world.status("T-002"), "approved");
});

test("pr-sync is a no-op without the pullRequests policy and refuses an unauthenticated gh", (t) => {
  const plain = new FactoryRepo();
  t.after(() => plain.dispose());
  const disabled = plain.cli(["pr-sync"]);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stdout, /pull requests are disabled/);

  const world = new PrWorld(t);
  const refused = world.repo.cli(["pr-sync"], undefined, { env: { ...world.env, FAKE_GH_UNAUTHENTICATED: "1" } });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /gh is not authenticated/);
});

test("pr-sync reports a timed-out gh authentication probe in JSON", (t) => {
  const world = new PrWorld(t);
  const result = syncWithShortDeadline(world, "auth", "--json");
  assert.equal(result.status, 1, result.stderr);
  const envelope = JSON.parse(result.stdout);
  assert.equal(envelope.contractVersion, 1);
  const [outcome] = envelope.data.outcomes;
  assert.equal(outcome.error, true);
  assert.equal(outcome.result, "error checking gh authentication");
  assert.match(outcome.detail, /ETIMEDOUT/);
  assert.ok(!existsSync(world.statePath));
});

interface FakeIssue { number: number; state: string; title: string; body: string; labels: string[]; assignee: string;
  comments: Array<{ body: string; createdAt: string }> }

function issues(world: PrWorld): FakeIssue[] {
  return (JSON.parse(readFileSync(world.statePath, "utf8")) as { issues?: FakeIssue[] }).issues ?? [];
}

function closeIssueAsPerson(world: PrWorld, number: number, comment?: string): void {
  const state = JSON.parse(readFileSync(world.statePath, "utf8"));
  const issue = state.issues.find((item: FakeIssue) => item.number === number);
  issue.state = "CLOSED";
  if (comment) issue.comments.push({ body: comment, createdAt: "2030-01-01T00:00:00Z", author: { login: "reviewer" } });
  writeFileSync(world.statePath, JSON.stringify(state));
}

test("pr-sync: a needs-human ticket without a PR gets one assigned issue that resolves and rejects", (t) => {
  const world = new PrWorld(t);
  world.factory("set", "T-002", "building");
  world.factory("log", "T-002", "build", JSON.stringify({ round: 1, branch: "build-T-002", worktree: "/tmp/w" }));
  world.factory("log", "T-002", "evaluate", JSON.stringify({ round: 1, verdict: "FAIL", feedback: "e2e not run: lock held" }));
  world.factory("set", "T-002", "needs-human", "e2e lock stuck");

  const preview = world.sync("--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /T-002 {2}would open a stuck issue: e2e lock stuck/);
  assert.equal(issues(world).length, 0);

  const opened = world.sync();
  assert.equal(opened.status, 0, opened.stderr + opened.stdout);
  assert.match(opened.stdout, /T-002 {2}stuck, issue opened: e2e lock stuck \(no pull request: latest build has no approval decision\)/);
  let [issue] = issues(world);
  assert.equal(issue!.number, 1001);
  assert.deepEqual([issue!.labels, issue!.assignee], [["factory:stuck"], "@me"]);
  assert.match(issue!.title, /^T-002 needs a person: Ready work$/);
  for (const text of ["e2e lock stuck", "`build-T-002`", "FAIL: e2e not run: lock held", "/factory:approve T-002", "`reject: <reason>`",
    "<!-- factory-stuck: T-002 sig:"]) assert.ok(issue!.body.includes(text), `issue body lacks ${text}`);

  const again = world.sync();
  assert.match(again.stdout, /T-002 {2}still stuck, issue #1001 open/);
  assert.equal(issues(world).length, 1, "an open issue is not duplicated");

  world.factory("set", "T-002", "ready", "retry");
  const resolved = world.sync();
  assert.match(resolved.stdout, /T-002 {2}issue #1001 resolved \(ready\)/);
  [issue] = issues(world);
  assert.equal(issue!.state, "CLOSED");
  assert.match(issue!.comments.at(-1)!.body, /Resolved: T-002 is now `ready`/);

  world.factory("set", "T-002", "needs-human", "still wrong after retry");
  assert.match(world.sync().stdout, /T-002 {2}stuck, issue opened: still wrong after retry/);
  assert.equal(issues(world).length, 2);
  closeIssueAsPerson(world, 1002, "Not worth it.\nreject: wrong approach\nkaizen: spec writer checks the e2e lock first");
  const rejected = world.sync();
  assert.equal(rejected.status, 0, rejected.stderr + rejected.stdout);
  assert.match(rejected.stdout, /T-002 {2}rejected: issue #1002: wrong approach/);
  assert.equal(world.status("T-002"), "rejected");
  assert.match(readFileSync(join(world.repo.root, "factory/kaizen.md"), "utf8"), /spec writer checks the e2e lock first/);
  assert.match(world.sync().stdout, /nothing waiting on a person/);
});

test("pr-sync: a stalled run gets an issue; closing it without reject snoozes it", (t) => {
  const world = new PrWorld(t);
  world.factory("set", "T-002", "building");
  const fresh = world.sync();
  assert.match(fresh.stdout, /nothing waiting on a person/, "a recent building ticket is not stale");

  const stale = world.repo.cli(["pr-sync"], undefined, { env: { ...world.env, FACTORY_STUCK_AFTER_MINUTES: "0" } });
  assert.equal(stale.status, 0, stale.stderr + stale.stdout);
  assert.match(stale.stdout, /T-002 {2}stuck, issue opened: no progress in building for \d+ min/);
  const [issue] = issues(world);
  assert.match(issue!.title, /^T-002 stalled in building: Ready work$/);
  assert.match(issue!.body, /The run died\?/);

  closeIssueAsPerson(world, issue!.number, "known, leave it");
  const snoozed = world.repo.cli(["pr-sync"], undefined, { env: { ...world.env, FACTORY_STUCK_AFTER_MINUTES: "0" } });
  assert.equal(snoozed.status, 0, snoozed.stderr);
  assert.match(snoozed.stdout, /nothing waiting on a person/);
  assert.equal(issues(world).length, 1, "a snoozed issue is not reopened for the same stall");
  assert.equal(world.status("T-002"), "building");
});

test("pr-sync: tickets with an open PR get no stuck issue", (t) => {
  const world = new PrWorld(t);
  world.build("T-002", "work.txt", "x\n", "ESCALATE");
  const result = world.sync();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PR #1 opened/);
  assert.equal(issues(world).length, 0);
});
