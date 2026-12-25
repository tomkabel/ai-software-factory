import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FactoryRepo, plugin } from "./harness.ts";

function config(repo: FactoryRepo, args: string[] = [], cwd = repo.root) {
  const result = repo.cli(["config", "--json", ...args], undefined, { cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).contractVersion, 1);
  return JSON.parse(result.stdout).data;
}

function editPolicy(repo: FactoryRepo, patch: Record<string, unknown>) {
  const value = JSON.parse(readFileSync(join(repo.root, "factory/config.json"), "utf8"));
  repo.write("factory/config.json", JSON.stringify({ ...value, ...patch }));
}

function worktree(repo: FactoryRepo): string {
  const worker = join(repo.root, ".claude/worktrees/worker with spaces");
  repo.git("worktree", "add", "-qb", "worker", worker);
  return worker;
}

test("a linked worktree checks its own files with coordinator policy and reads only coordinator records", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const worker = worktree(repo);
  const workerConfig = join(worker, "factory/config.json");
  rmSync(workerConfig);
  const pinned = config(repo);
  const linked = config(repo, ["--policy-digest", pinned.policyDigest], worker);
  assert.equal(linked.checkoutRoot, worker);
  assert.equal(linked.coordinatorRoot, repo.root);
  assert.deepEqual(linked.policy, pinned.policy);
  repo.write(".claude/worktrees/worker with spaces/factory/config.json", '{"commands":{"check":"false"}}');
  repo.write(".claude/worktrees/worker with spaces/factory/tickets/T-002.md", "invalid worker record");
  repo.write(".claude/worktrees/worker with spaces/plugins/factory/agents/builder.md", "---\nmodel: opus\n---\n");
  assert.equal(config(repo, [], worker).policyDigest, pinned.policyDigest);
  assert.equal(config(repo, ["--root", worker]).checkoutRoot, worker);
  const read = repo.cli(["show", "T-002", "--json"], undefined, { cwd: worker });
  assert.equal(JSON.parse(read.stdout).data.ticket.status, "ready");
  const write = repo.cli(["set", "T-002", "building"], undefined, { cwd: worker, env: { FACTORY_ROOT: repo.root } });
  assert.equal(write.status, 3);
  assert.match(write.stderr, /writes must run from the coordinator/);
  assert.ok(!existsSync(join(repo.root, "factory/runs/T-002.json")));

  rmSync(join(repo.root, "factory/config.json"));
  const missing = repo.cli(["config", "--json"], undefined, { cwd: worker });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.ok(missing.stderr.includes(join(repo.root, "factory/config.json")));
});

test("root hints resolve aliases, but reject conflicting checkouts or repositories", (context) => {
  const repo = new FactoryRepo();
  const other = new FactoryRepo();
  context.after(() => { repo.dispose(); other.dispose(); });
  const worker = worktree(repo);
  const alias = join(repo.root, "home/alias");
  symlinkSync(worker, alias);
  const fromFile = config(repo, ["--file", join(alias, "work.txt"), "--root", worker]);
  assert.equal(fromFile.checkoutRoot, worker);
  assert.equal(fromFile.editedPath, "work.txt");

  const envRoot = repo.cli(["config", "--json"], undefined, { env: { FACTORY_ROOT: worker } });
  assert.equal(JSON.parse(envRoot.stdout).data.checkoutRoot, worker);
  for (const [args, env] of [
    [["--root", worker], { FACTORY_ROOT: repo.root }],
    [["--root", other.root], {}],
    [["--root", worker, "--file", "work.txt"], {}],
    [["--file", join(other.root, "work.txt")], {}],
  ] as const) {
    const result = repo.cli(["config", "--json", ...args], undefined, { env });
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /conflicting checkout roots|conflicting repositories/);
    assert.equal(result.stdout, "");
  }
});

test("policy validation rejects malformed fields and accepts only ignored coordinator command overrides", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const path = "factory/config.json";
  const baseline = readFileSync(join(repo.root, path), "utf8");
  const pinned = config(repo);
  assert.equal(pinned.policy.models.builder, "sonnet");
  for (const [patch, diagnostic] of [
    [{ defaultBranch: "bad name" }, /defaultBranch/],
    [{ commands: { check: "true" } }, /commands.setup/],
    [{ commands: { setup: "true", check: "true", e2e: "true", screenshot: "false" } }, /contain \{out\}/],
    [{ editChecks: { "*.ts": 7 } }, /editChecks/],
    [{ editChecks: null }, /editChecks/],
    [{ maxParallel: 0 }, /maxParallel/], [{ maxRounds: 1.5 }, /maxRounds/], [{ maxDiffLines: "400" }, /maxDiffLines/],
    [{ maxTestDiffLines: 0 }, /maxTestDiffLines/], [{ maxTestDiffLines: null }, /maxTestDiffLines/],
    [{ alwaysEscalate: ["../elsewhere"] }, /alwaysEscalate/],
    [{ migrations: { path: "migrations/", destructive: "[" } }, /regular expression/],
    [{ models: { builder: "opus" } }, /must match the installed agent/],
    [{ supervisedCanary: { enabled: false, maxBudgetUsd: 5, stopAt: "approved" } }, /supervisedCanary.enabled must be true/],
    [{ supervisedCanary: { maxBudgetUsd: 5, stopAt: "approved" } }, /supervisedCanary.enabled must be true/],
    [{ supervisedCanary: { enabled: true, maxBudgetUsd: 0, stopAt: "approved" } }, /supervisedCanary.maxBudgetUsd/],
    [{ supervisedCanary: { enabled: true, maxBudgetUsd: -1, stopAt: "approved" } }, /supervisedCanary.maxBudgetUsd/],
    [{ supervisedCanary: { enabled: true, maxBudgetUsd: "5", stopAt: "approved" } }, /supervisedCanary.maxBudgetUsd/],
    [{ supervisedCanary: { enabled: true, stopAt: "approved" } }, /supervisedCanary.maxBudgetUsd/],
    [{ supervisedCanary: { enabled: true, maxBudgetUsd: 5, stopAt: "merged" } }, /supervisedCanary.stopAt/],
    [{ supervisedCanary: { enabled: true, maxBudgetUsd: 5 } }, /supervisedCanary.stopAt/],
    [{ supervisedCanary: { enabled: true, maxBudgetUsd: 5, stopAt: "approved", autoMerge: true } }, /supervisedCanary.autoMerge is not supported/],
    [{ supervisedCanary: true }, /supervisedCanary must be an object/],
    [{ pullRequests: true }, /pullRequests must be an object/],
    [{ pullRequests: { branchPrefix: "factory/" } }, /pullRequests.remote/],
    [{ pullRequests: { remote: "bad remote", branchPrefix: "factory/" } }, /pullRequests.remote must be a Git remote name/],
    [{ pullRequests: { remote: "origin" } }, /pullRequests.branchPrefix/],
    [{ pullRequests: { remote: "origin", branchPrefix: "bad..prefix/" } }, /pullRequests.branchPrefix must form valid Git branch names/],
    [{ ledger: { branch: "factory-ledger" } }, /ledger needs pullRequests/],
    [{ pullRequests: { remote: "origin", branchPrefix: "factory/" }, ledger: { branch: "main" } }, /ledger.branch must differ from defaultBranch/],
    [{ pullRequests: { remote: "origin", branchPrefix: "factory/", autoMerge: true } }, /pullRequests.autoMerge is not supported/],
    [{ pullRequests: { remote: "origin", branchPrefix: "factory/" }, ledger: { branch: "factory" } }, /collides with the pull request branches/],
    [{ pullRequests: { remote: "origin", branchPrefix: "factory/" }, ledger: { branch: "factory/T-002" } }, /collides with the pull request branches/],
  ] as const) {
    repo.write(path, baseline);
    editPolicy(repo, patch);
    const result = repo.cli(["config", "--json"]);
    assert.equal(result.status, 1, JSON.stringify(patch));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
  }
  repo.write(path, JSON.stringify(JSON.parse(baseline)));
  assert.equal(config(repo).policyDigest, pinned.policyDigest);
  assert.ok(!Object.hasOwn(pinned.policy, "maxTestDiffLines"));
  editPolicy(repo, { maxTestDiffLines: 900 });
  assert.equal(config(repo).policy.maxTestDiffLines, 900);
  assert.notEqual(config(repo).policyDigest, pinned.policyDigest);
  repo.write(path, baseline);

  const local = "factory/config.local.json";
  repo.write(local, '{"commands":{"check":"false"}}');
  assert.match(repo.cli(["config"]).stderr, /must be untracked and Git-ignored/);
  repo.write(".git/info/exclude", `/${local}\n`);
  const overridden = config(repo);
  assert.equal(overridden.policy.commands.check, "false");
  assert.notEqual(overridden.policyDigest, pinned.policyDigest);
  const stale = repo.cli(["config", "--json", "--policy-digest", pinned.policyDigest]);
  assert.equal(stale.status, 3);
  assert.match(stale.stderr, /policy drift/);
  repo.write(local, '{"commands":{"check":""}}');
  assert.match(repo.cli(["config"]).stderr, /local config.commands.check/);
  repo.write(local, '{"commands":{},"maxRounds":99}');
  assert.match(repo.cli(["config"]).stderr, /local config.maxRounds is not supported/);
});

test("pullRequests is absent by default, joins the digest only when set, and null equals absent", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const path = "factory/config.json";
  const baseline = readFileSync(join(repo.root, path), "utf8");
  const absent = config(repo);
  assert.equal(Object.hasOwn(absent.policy, "pullRequests"), false, "an unset key must not change existing digests");
  editPolicy(repo, { pullRequests: null });
  assert.equal(config(repo).policyDigest, absent.policyDigest);
  repo.write(path, baseline);
  editPolicy(repo, { pullRequests: { remote: "origin", branchPrefix: "factory/" } });
  const enabled = config(repo);
  assert.deepEqual(enabled.policy.pullRequests, { remote: "origin", branchPrefix: "factory/" });
  assert.notEqual(enabled.policyDigest, absent.policyDigest);
});

test("supervisedCanary defaults to null, joins the policy digest, and null equals absent", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const path = "factory/config.json";
  const baseline = readFileSync(join(repo.root, path), "utf8");
  const absent = config(repo);
  assert.equal(absent.policy.supervisedCanary, null);
  editPolicy(repo, { supervisedCanary: null });
  assert.equal(config(repo).policyDigest, absent.policyDigest);
  repo.write(path, baseline);
  editPolicy(repo, { supervisedCanary: { enabled: true, maxBudgetUsd: 5.5, stopAt: "approved" } });
  const enabled = config(repo);
  assert.deepEqual(enabled.policy.supervisedCanary, { enabled: true, maxBudgetUsd: 5.5, stopAt: "approved" });
  assert.notEqual(enabled.policyDigest, absent.policyDigest);
  repo.write(path, baseline);
  editPolicy(repo, { supervisedCanary: { enabled: true, maxBudgetUsd: 6, stopAt: "approved" } });
  assert.notEqual(config(repo).policyDigest, enabled.policyDigest);
  const stale = repo.cli(["config", "--json", "--policy-digest", absent.policyDigest]);
  assert.equal(stale.status, 3);
  assert.match(stale.stderr, /policy drift/);
});

test("edit and builder hooks run coordinator checks in the worker and reject a stale session pin", (context) => {
  const repo = new FactoryRepo('test -f "worker marker"');
  context.after(() => repo.dispose());
  const worker = worktree(repo);
  const edited = join(worker, "name & spaces.js");
  repo.write(".claude/worktrees/worker with spaces/name & spaces.js", "fixture\n");
  repo.write(".claude/worktrees/worker with spaces/factory/config.json", '{"commands":{"check":"true"},"editChecks":{}}');
  repo.git("-C", worker, "add", ".");
  repo.git("-C", worker, "commit", "-qm", "worker files");
  editPolicy(repo, { editChecks: { "*.js": 'test -f {file} && test "${PWD##*/}" = "worker with spaces" && echo coordinator-edit >&2 && false' } });
  const pin = { FACTORY_POLICY_DIGEST: config(repo).policyDigest, CLAUDE_PROJECT_DIR: worker };
  const edit = () => repo.cli([], join(plugin, "hooks/check-edit.sh"), {
    input: JSON.stringify({ cwd: repo.root, tool_input: { file_path: edited } }), env: pin,
  });
  const gate = () => repo.cli([], join(plugin, "hooks/builder-gate.sh"), {
    input: JSON.stringify({ cwd: repo.root, last_assistant_message: `WORKTREE: ${worker}` }), env: pin,
  });
  const editFailure = edit();
  assert.equal(editFailure.status, 2, editFailure.stderr);
  assert.match(editFailure.stderr, /\ncoordinator-edit\n/);
  const blocked = gate();
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.match(JSON.parse(blocked.stdout).reason, /worker marker.*is failing/);
  repo.write(".claude/worktrees/worker with spaces/worker marker", "fixture\n");
  repo.git("-C", worker, "add", "worker marker");
  repo.git("-C", worker, "commit", "-qm", "worker ready");
  assert.equal(gate().stdout, "");
  editPolicy(repo, { maxRounds: 3 });
  assert.match(edit().stderr, /policy drift/);
  const stale = gate();
  assert.equal(JSON.parse(stale.stdout).decision, "block");
  assert.match(stale.stderr, /policy drift/);
});

test("SessionStart pins the effective coordinator digest without resetting an existing pin", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const envFile = join(repo.root, "home/session-env");
  const start = (extra: NodeJS.ProcessEnv = {}) => repo.cli([], join(plugin, "hooks/pin-policy.sh"), {
    env: { CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: repo.root, CLAUDE_ENV_FILE: envFile, ...extra },
  });
  const initial = start();
  assert.equal(initial.status, 0, initial.stderr);
  const originalDigest = config(repo).policyDigest;
  assert.equal(readFileSync(envFile, "utf8"), `export FACTORY_POLICY_DIGEST=${originalDigest}\n`);
  editPolicy(repo, { maxRounds: 3 });
  const stale = config(repo).policyDigest.replace(/.$/, "0");
  const resumed = start({ FACTORY_POLICY_DIGEST: stale });
  assert.equal(resumed.status, 0);
  assert.match(resumed.stderr, /session policy differs/);
  assert.equal(readFileSync(envFile, "utf8"), `export FACTORY_POLICY_DIGEST=${originalDigest}\n`);
});

test("dry runs leave records, HEAD, index and pending reconciliation markers unchanged and do not call remotes", (context) => {
  const repo = new FactoryRepo("echo check >> home/invocations");
  context.after(() => repo.dispose());
  repo.git("branch", "feature");
  const head = repo.git("rev-parse", "HEAD");
  repo.write(".git/MERGE_HEAD", `${head}\n`);
  repo.write("factory/.lock", "leave me alone\n");
  const ledger = ["factory/tickets/T-002.md", "factory/runs/T-001.json", ".git/index", ".git/HEAD", ".git/MERGE_HEAD", "factory/.lock"];
  const before = ledger.map((file) => readFileSync(join(repo.root, file)));
  const beforeStatus = repo.git("status", "--porcelain");
  for (const args of [["add", "--title", "preview"], ["set", "T-002", "building"], ["commit-ledger"],
    ["merge", "T-002", "feature"], ["log", "T-002", "approve", '{"decision":"MERGE","reason":"preview","mustEscalate":false}']]) {
    const result = repo.cli([...args, "--json", "--dry-run"]);
    assert.equal(result.status, 0, result.stderr);
    const { data, warnings } = JSON.parse(result.stdout);
    assert.equal(data.dryRun, true);
    assert.equal(data.command, args[0]);
    assert.deepEqual(data.pendingReconciliation, ["MERGE_HEAD", "factory/.lock"]);
    assert.match(warnings.join("\n"), /no recovery attempted/);
  }
  for (const name of ["gh", "claude"]) {
    repo.write(`home/bin/${name}`, "#!/bin/sh\necho invoked >> home/invocations\nexit 99\n");
    chmodSync(join(repo.root, `home/bin/${name}`), 0o755);
  }
  const listener = repo.cli(["--dry-run"], join(plugin, "scripts/listen-issues.sh"), {
    env: { PATH: `${join(repo.root, "home/bin")}:${process.env.PATH}` },
  });
  assert.equal(listener.status, 4, listener.stderr);
  assert.deepEqual(JSON.parse(listener.stdout).data.pendingReconciliation, ["MERGE_HEAD", "factory/.lock"]);
  assert.ok(!existsSync(join(repo.root, "home/invocations")));
  assert.deepEqual(ledger.map((file) => readFileSync(join(repo.root, file))), before);
  assert.deepEqual(readdirSync(join(repo.root, "factory/runs")), ["T-001.json"]);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("status", "--porcelain"), beforeStatus);
});

test("alwaysEscalate accepts globs and still rejects paths that leave the repository", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const globs = ["src/lib/x/**/*.server.ts", "docker-compose*.yml", "docs/LISA_3_*", "a?.txt"];
  editPolicy(repo, { alwaysEscalate: [".claude/", "package.json", ...globs] });
  assert.deepEqual(config(repo).policy.alwaysEscalate, [".claude/", "package.json", ...globs]);
  editPolicy(repo, { alwaysEscalate: ["src/**/../x.ts"] });
  const rejected = repo.cli(["config", "--json"]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /alwaysEscalate/);
});
