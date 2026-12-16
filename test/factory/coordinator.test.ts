import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { coordinatorPaths, handoffOperation, readActiveOperation, registerCoordinator, registerOperationChild,
  requestCancellation, reserveOperation, unregisterOperationChild, updateOperation,
  validateCoordinator, withWriterLock } from "../../plugins/factory/scripts/coordinator.ts";
import { FactoryError } from "../../plugins/factory/scripts/policy.ts";
import { FactoryRepo, plugin } from "./harness.ts";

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
  registerCoordinator(common, repo.root, "main", { reRegister: true });
  assert.throws(() => registerCoordinator(common, worker, "worker"), /pass its reconciled HEAD/);
  const head = repo.git("rev-parse", "HEAD");
  assert.throws(() => registerCoordinator(common, worker, "worker"), /pass its reconciled HEAD/);
  assert.equal(registerCoordinator(common, worker, "worker", { reconciledHead: head }).checkout, worker);
  assert.equal(registerCoordinator(common, worker, "worker", { reRegister: true }).generation, 4);
  renameSync(repo.root, `${repo.root}-moved`);
  assert.throws(() => validateCoordinator(common, `${repo.root}-moved`, "main"));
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
  assert.throws(() => updateOperation(common, operation.operationId, operation.generation - 1, operation.expectedRevision,
    () => undefined), /stale operation completion/);
  updateOperation(common, operation.operationId, operation.generation, operation.expectedRevision, () => undefined);
  assert.equal(readActiveOperation(common), undefined);
  assert.equal(existsSync(coordinatorPaths(common).activeOperation), false);
});

test("CLI exposes coordinator revision and legacy parallel limit while operation capacity stays one", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const result = repo.cli(["coordinator-register", "--re-register", "--json"], join(plugin, "bin/factory"));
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
  const register = repo.cli(["coordinator-register", "--re-register", "--json"]);
  assert.equal(register.status, 0, register.stderr);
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
    const child = spawn(executable, ["operation-begin", "--json"], { cwd: repo.root, env: repo.env });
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

test("recovery blocks live owners and children, then clears a verified dead owner explicitly", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  const operation = reserveOperation(common, repo.git("rev-parse", "HEAD"));
  const activePath = coordinatorPaths(common).activeOperation;
  const active = JSON.parse(readFileSync(activePath, "utf8"));
  active.ownerPid = 999999999;
  active.ownerStart = "1";
  active.childProcesses = [{ pid: process.pid, start: readFileSync(`/proc/${process.pid}/stat`, "utf8")
    .slice(readFileSync(`/proc/${process.pid}/stat`, "utf8").lastIndexOf(")") + 2).split(" ")[19] }];
  writeFileSync(activePath, JSON.stringify(active));
  assert.throws(() => {
    const recoverer = repo.cli(["operation-recover"]);
    if (recoverer.status !== 0) throw new FactoryError(recoverer.stderr.trim(), recoverer.status ?? 1);
  }, /child cannot be proven quiescent.*alive/);
  active.childProcesses = [];
  writeFileSync(activePath, JSON.stringify(active));
  const recoverer = repo.cli(["operation-recover", "--json"]);
  assert.equal(recoverer.status, 0, recoverer.stderr);
  assert.equal(readActiveOperation(common), undefined);
  assert.equal(operation.operationId, active.operationId);
});

test("recovery refuses an active writer and treats a reused child pid as dead", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const common = commonDir(repo);
  const paths = coordinatorPaths(common);
  const liveStart = readFileSync(`/proc/${process.pid}/stat`, "utf8")
    .slice(readFileSync(`/proc/${process.pid}/stat`, "utf8").lastIndexOf(")") + 2).split(" ")[19];
  writeFileSync(paths.writerLock, JSON.stringify({ pid: process.pid, start: liveStart, nonce: "live-writer" }));
  const liveWriter = repo.cli(["operation-recover"]);
  assert.equal(liveWriter.status, 3);
  assert.match(liveWriter.stderr, /writer lock owner is alive/);
  rmSync(paths.writerLock);
  const operation = reserveOperation(common, repo.git("rev-parse", "HEAD"));
  const active = JSON.parse(readFileSync(paths.activeOperation, "utf8"));
  active.ownerPid = 999999999;
  active.ownerStart = "1";
  active.childProcesses = [{ pid: process.pid, start: "1" }];
  writeFileSync(paths.activeOperation, JSON.stringify(active));
  const uncertain = repo.cli(["operation-recover"]);
  assert.equal(uncertain.status, 0, uncertain.stderr);
  assert.equal(readActiveOperation(common), undefined);
  assert.equal(operation.operationId, active.operationId);
});
