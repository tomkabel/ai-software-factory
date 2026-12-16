import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { authorityProviderPaths } from "../../plugins/factory/scripts/authority-provider.ts";
import { coordinatorPaths, handoffOperation, readActiveOperation, registerCoordinator, registerOperationChild,
  requestCancellation, reserveOperation, resumeOperation, unregisterOperationChild, updateOperation,
  validateCoordinator, withWriterLock } from "../../plugins/factory/scripts/coordinator.ts";
import { FactoryError } from "../../plugins/factory/scripts/policy.ts";
import { FactoryRepo, plugin } from "./harness.ts";

const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

function commonDir(repo: FactoryRepo): string {
  return repo.git("rev-parse", "--path-format=absolute", "--git-common-dir");
}

test("registration is explicit, canonical, and shared by linked worktrees", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  rmSync(coordinatorPaths(common).registration);
  const worker = join(repo.root, "worker");
  repo.git("worktree", "add", "-qb", "worker", worker);
  const missing = repo.cli(["config", "--json"], undefined, { cwd: worker });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).data.snapshot, true);
  assert.equal(JSON.parse(missing.stdout).data.coordinatorRoot, worker);
  const registration = registerCoordinator(common, repo.root, "main");
  assert.equal(registration.checkout, repo.root);
  assert.equal(registration.commonDir, common);
  assert.equal(validateCoordinator(common, repo.root, "main").checkout, repo.root);
  assert.throws(() => validateCoordinator(common, worker, "worker"), /writes must run there/);
  const status = repo.cli(["coordinator-status", "--json"], undefined, { cwd: worker });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).data.sourceRevision, repo.git("rev-parse", "HEAD"));
});

test("explicit registration rejects conflicting checkouts, wrong branches, and moved coordinators", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  const worker = join(repo.root, "worker");
  repo.git("worktree", "add", "-qb", "worker", worker);
  assert.throws(() => registerCoordinator(common, worker, "main"), /expected branch main, found worker/);
  const head = repo.git("rev-parse", "HEAD");
  const conflictingCheckout = (error: unknown) => error instanceof FactoryError
    && error.message === `coordinator already registered at ${repo.root}; use explicit idle handover`;
  assert.throws(() => registerCoordinator(common, worker, "worker"), conflictingCheckout);
  assert.throws(() => registerCoordinator(common, worker, "worker", { reRegister: true, reconciledHead: head }),
    conflictingCheckout);
  const registration = registerCoordinator(common, repo.root, "main", { reRegister: true, reconciledHead: head });
  assert.equal(registration.checkout, repo.root);
  assert.equal(registration.generation, 2);
  assert.equal(validateCoordinator(common, repo.root, "main").generation, registration.generation);
  const moved = `${repo.root}-moved`;
  renameSync(repo.root, moved);
  try {
    const movedCommon = repo.cli(["rev-parse", "--path-format=absolute", "--git-common-dir"], "git", { cwd: moved });
    assert.equal(movedCommon.status, 0, movedCommon.stderr);
    assert.throws(() => validateCoordinator(movedCommon.stdout.trim(), moved, "main"),
      (error: unknown) => error instanceof FactoryError
        && error.message === `registered coordinator is ${repo.root} on main; writes must run there`);
  } finally {
    renameSync(moved, repo.root);
  }
});

test("writer lock serializes writes and active operation fences stale completions", async (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  const operation = reserveOperation(common, repo.git("rev-parse", "HEAD"));
  assert.equal(operation.state, "active");
  assert.throws(() => reserveOperation(common, operation.expectedRevision), /writer lock is busy|coordinator busy/);
  const writerLock = coordinatorPaths(common).writerLock;
  writeFileSync(writerLock, JSON.stringify({ pid: process.pid, start: "other", nonce: "held" }));
  assert.throws(() => withWriterLock(common, () => undefined), /writer lock is busy/);
  rmSync(writerLock);
  const child = spawn("sh", ["-c", "sleep 10"]);
  assert.ok(child.pid);
  registerOperationChild(common, operation.operationId, operation.generation, operation.expectedRevision, child.pid);
  assert.throws(() => handoffOperation(common, operation.operationId, operation.generation, operation.expectedRevision),
    /workers are alive/);
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  unregisterOperationChild(common, operation.operationId, operation.generation, operation.expectedRevision, child.pid);
  const cancellation = requestCancellation(common, operation.operationId, operation.generation, operation.expectedRevision);
  assert.equal(cancellation?.cancelRequested, true);
  const handoff = handoffOperation(common, operation.operationId, operation.generation, operation.expectedRevision);
  assert.equal(handoff?.state, "handoff");
  assert.throws(() => reserveOperation(common, operation.expectedRevision), /awaiting continuation/);
  const resumed = resumeOperation(common, operation.operationId, operation.generation, operation.expectedRevision,
    repo.root, "main", process.pid);
  assert.equal(resumed.generation, operation.generation + 1);
  assert.throws(() => updateOperation(common, operation.operationId, operation.generation, operation.expectedRevision,
    () => undefined), /stale operation completion/);
  updateOperation(common, resumed.operationId, resumed.generation, resumed.expectedRevision, () => undefined);
  assert.equal(readActiveOperation(common), undefined);
  assert.equal(existsSync(coordinatorPaths(common).activeOperation), false);
});

test("CLI exposes coordinator revision and legacy parallel limit while operation capacity stays one", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const result = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD"), "--json"], join(plugin, "bin/factory"));
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout).data;
  assert.equal(body.configuredMaxParallel, 3);
  assert.equal(body.effectiveCapacity, 1);
  const config = repo.cli(["config", "--json"]);
  assert.equal(config.status, 0, config.stderr);
  assert.equal(JSON.parse(config.stdout).data.sourceRevision, repo.git("rev-parse", "HEAD"));
  assert.equal(JSON.parse(config.stdout).data.snapshot, false);
});

test("registration lives in Git common dir rather than tracked checkout state", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  const register = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD"), "--json"]);
  assert.equal(register.status, 0, register.stderr + register.stdout);
  const path = coordinatorPaths(common).registration;
  assert.ok(path.startsWith(`${common}/`));
  assert.equal(readFileSync(path, "utf8").includes(repo.root), true);
  assert.equal(repo.git("status", "--porcelain"), "");
});

test("stale completion cannot clear a newer active operation", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  const first = reserveOperation(common, repo.git("rev-parse", "HEAD"));
  assert.throws(() => updateOperation(common, first.operationId, first.generation, "different-revision", () => undefined),
    (error: unknown) => error instanceof FactoryError && /stale operation|coordinator revision changed/.test(error.message));
  assert.equal(readActiveOperation(common)?.operationId, first.operationId);
});

test("racing CLI reservations accept exactly one operation in a shared checkout", async (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const executable = join(plugin, "bin/factory");
  const invoke = () => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(executable, ["operation-begin", "--supervisor-pid", String(process.pid), "--json"], { cwd: repo.root, env: repo.env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const [first, second] = await Promise.all([invoke(), invoke()]);
  assert.deepEqual([first.status, second.status].sort(), [0, 3]);
  const success = first.status === 0 ? first : second;
  const rejection = first.status === 3 ? first : second;
  assert.ok(JSON.parse(success.stdout).data.operation.operationId);
  assert.match(rejection.stderr, /writer lock is busy|coordinator busy/);
});

test("recovery refuses an active writer", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  const paths = coordinatorPaths(common);
  const liveStart = readFileSync(`/proc/${process.pid}/stat`, "utf8")
    .slice(readFileSync(`/proc/${process.pid}/stat`, "utf8").lastIndexOf(")") + 2).split(" ")[19];
  writeFileSync(paths.writerLock, JSON.stringify({ pid: process.pid, start: liveStart, bootId, nonce: "live-writer" }));
  const liveWriter = repo.cli(["operation-recover"]);
  assert.equal(liveWriter.status, 3);
  assert.match(liveWriter.stderr, /writer lock owner is alive/);
});

test("a submodule checkout registers and writes, and its linked worktree stays a worker", (context) => {
  const source = new FactoryRepo();
  const superRoot = mkdtempSync(join(tmpdir(), "factory-superproject-"));
  context.after(() => { source.dispose(); rmSync(superRoot, { recursive: true, force: true }); });
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, env: source.env, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git(superRoot, "init", "-q", "-b", "main");
  git(superRoot, "submodule", "add", "-q", source.root, "sub");
  const sub = join(superRoot, "sub");
  assert.match(readFileSync(join(sub, ".git"), "utf8"), /^gitdir: \.\.\/\.git\/modules\/sub/);
  const origin = `https://example.invalid/acme/factory-${randomUUID()}.git`;
  git(sub, "remote", "set-url", "origin", origin);
  const providerPaths = authorityProviderPaths(origin);
  context.after(() => { rmSync(providerPaths.record, { force: true }); rmSync(providerPaths.lock, { force: true }); });
  assert.match(git(sub, "worktree", "list", "--porcelain").split("\n")[0]!, /\.git\/modules\/sub$/);

  const register = source.cli(["coordinator-register", "--json"], undefined, { cwd: sub });
  assert.equal(register.status, 0, register.stderr + register.stdout);
  assert.ok(register.stdout.includes(realpathSync(sub)), register.stdout);
  const status = source.cli(["coordinator-status", "--json"], undefined, { cwd: sub });
  assert.equal(status.status, 0, status.stderr);
  const write = source.cli(["set", "T-002", "approved", "submodule write"], undefined, { cwd: sub });
  assert.equal(write.status, 0, write.stderr);
  assert.match(readFileSync(join(sub, "factory/tickets/T-002.md"), "utf8"), /status: approved/);

  const worker = join(superRoot, "sub-worker");
  git(sub, "worktree", "add", "-qb", "worker", worker);
  const rejected = source.cli(["set", "T-003", "approved", "worker write"], undefined, { cwd: worker });
  assert.notEqual(rejected.status, 0, "a linked worktree of the submodule must not write");
  assert.match(rejected.stderr, /writes must run there|not the coordinator|coordinator/i);
  assert.match(readFileSync(join(sub, "factory/tickets/T-003.md"), "utf8"), /status: ready/);
});
