import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { FactoryRepo, plugin } from "./harness.ts";

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function invoke(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function gitAt(repo: FactoryRepo, cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { env: repo.env, encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(`git -C ${cwd} ${args.join(" ")} failed: ${result.error ?? result.stderr}`);
  }
  return result.stdout.trimEnd();
}

test("coordinator and linked worker race to reserve one shared operation", async (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const worker = join(repo.root, "worker");
  repo.git("worktree", "add", "-qb", "worker", worker);
  const executable = join(plugin, "bin/factory");
  const revision = repo.git("rev-parse", "HEAD");

  const [coordinatorAttempt, workerAttempt] = await Promise.all([
    invoke(executable, ["operation-begin", "--json"], repo.root, repo.env),
    invoke(executable, ["operation-begin", "--json"], worker, repo.env),
  ]);

  assert.equal(coordinatorAttempt.status, 0, coordinatorAttempt.stderr);
  assert.equal(workerAttempt.status, 3, workerAttempt.stderr);
  assert.match(workerAttempt.stderr, /writes must run from the coordinator checkout/);
  const operation = JSON.parse(coordinatorAttempt.stdout).data.operation;
  assert.ok(operation.operationId);
  assert.equal(operation.expectedRevision, revision);
  assert.equal(operation.generation, 1);

  const coordinatorStatus = repo.cli(["coordinator-status", "--json"]);
  const workerStatus = repo.cli(["coordinator-status", "--json"], undefined, { cwd: worker });
  assert.equal(coordinatorStatus.status, 0, coordinatorStatus.stderr);
  assert.equal(workerStatus.status, 0, workerStatus.stderr);
  for (const result of [coordinatorStatus, workerStatus]) {
    const data = JSON.parse(result.stdout).data;
    assert.equal(data.activeOperation.operationId, operation.operationId);
    assert.equal(data.activeOperation.expectedRevision, revision);
    assert.equal(data.sourceRevision, revision);
  }

  const workerTicket = join(worker, "factory/tickets/T-002.md");
  const coordinatorTicket = join(repo.root, "factory/tickets/T-002.md");
  const beforeWorkerTicket = readFileSync(workerTicket, "utf8");
  const beforeCoordinatorTicket = readFileSync(coordinatorTicket, "utf8");
  const explicitRootWrite = repo.cli(["set", "T-002", "building", "--root", repo.root], undefined, { cwd: worker });
  assert.equal(explicitRootWrite.status, 3);
  assert.match(explicitRootWrite.stderr, /writes must run from the coordinator checkout/);
  const environmentRootWrite = repo.cli(["set", "T-002", "building"], undefined,
    { cwd: worker, env: { FACTORY_ROOT: repo.root } });
  assert.equal(environmentRootWrite.status, 3);
  assert.match(environmentRootWrite.stderr, /writes must run from the coordinator checkout/);
  assert.equal(readFileSync(workerTicket, "utf8"), beforeWorkerTicket);
  assert.equal(readFileSync(coordinatorTicket, "utf8"), beforeCoordinatorTicket);
  assert.equal(gitAt(repo, worker, "status", "--porcelain", "--", "factory/"), "");
  assert.equal(gitAt(repo, repo.root, "status", "--porcelain", "--", "factory/"), "");

  const stillActive = JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation;
  assert.equal(stillActive.operationId, operation.operationId);
  assert.equal(stillActive.expectedRevision, revision);
});

test("worker-only config and ticket inputs do not replace coordinator projections", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const worker = join(repo.root, "worker");
  repo.git("worktree", "add", "-qb", "worker", worker);

  const workerConfigPath = join(worker, "factory/config.json");
  const workerConfig = JSON.parse(readFileSync(workerConfigPath, "utf8"));
  workerConfig.maxParallel = 99;
  writeFileSync(workerConfigPath, `${JSON.stringify(workerConfig, null, 2)}\n`);
  assert.equal(JSON.parse(readFileSync(workerConfigPath, "utf8")).maxParallel, 99);
  const workerTicketPath = join(worker, "factory/tickets/T-002.md");
  const workerTicket = readFileSync(workerTicketPath, "utf8").replace("Ready work", "Worker-only projection");
  writeFileSync(workerTicketPath, workerTicket);
  assert.match(readFileSync(workerTicketPath, "utf8"), /Worker-only projection/);

  const config = repo.cli(["config", "--json"], undefined, { cwd: worker });
  assert.equal(config.status, 0, config.stderr);
  const configData = JSON.parse(config.stdout).data;
  assert.equal(configData.checkoutRoot, worker);
  assert.equal(configData.coordinatorRoot, repo.root);
  assert.equal(configData.policy.maxParallel, 3);
  assert.equal(configData.sourceRevision, repo.git("rev-parse", "HEAD"));

  const show = repo.cli(["show", "T-002", "--json"], undefined, { cwd: worker });
  assert.equal(show.status, 0, show.stderr);
  const shownTicket = JSON.parse(show.stdout).data.ticket;
  assert.equal(shownTicket.title, "Ready work");
  assert.equal(shownTicket.status, "ready");
});

test("an independent unregistered clone supports snapshot reads without local changes or listener dispatch", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const sandbox = mkdtempSync(join(tmpdir(), "factory-independent-clone-"));
  context.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const clone = join(sandbox, "clone");
  repo.git("clone", "--quiet", "--no-hardlinks", repo.root, clone);
  const baseline = gitAt(repo, clone, "status", "--porcelain");
  assert.equal(baseline, "");

  const config = repo.cli(["config", "--json"], undefined, { cwd: clone });
  assert.equal(config.status, 0, config.stderr);
  const configData = JSON.parse(config.stdout).data;
  assert.equal(configData.checkoutRoot, clone);
  assert.equal(configData.coordinatorRoot, clone);
  assert.equal(configData.snapshot, true);
  assert.equal(configData.sourceRevision, gitAt(repo, clone, "rev-parse", "HEAD"));

  const status = repo.cli(["coordinator-status", "--json"], undefined, { cwd: clone });
  assert.equal(status.status, 0, status.stderr);
  const statusData = JSON.parse(status.stdout).data;
  assert.equal(statusData.registration, null);
  assert.equal(statusData.activeOperation, null);
  assert.equal(statusData.snapshot, true);
  assert.equal(existsSync(statusData.statePath), false);
  assert.equal(gitAt(repo, clone, "status", "--porcelain"), baseline);
  assert.equal(existsSync(join(clone, ".git/factory-coordinator/registration.json")), false);

  const toolStubs = join(sandbox, "tool-stubs");
  mkdirSync(toolStubs);
  const marker = join(sandbox, "external-tool-called");
  const blockedTool = '#!/bin/sh\nprintf called >> "$FACTORY_TEST_EXTERNAL_MARKER"\nexit 91\n';
  for (const name of ["gh", "jq", "claude"]) {
    const stub = join(toolStubs, name);
    writeFileSync(stub, blockedTool);
    chmodSync(stub, 0o755);
  }

  const listener = spawnSync("bash", [join(plugin, "scripts/listen-issues.sh"), "--once"], {
    cwd: clone,
    env: { ...repo.env, FACTORY_TEST_EXTERNAL_MARKER: marker,
      PATH: `${toolStubs}:${repo.env.PATH ?? process.env.PATH ?? ""}` },
    encoding: "utf8",
  });
  assert.equal(listener.status, 3, listener.stderr);
  assert.match(listener.stderr, /live dispatch is disabled/);
  assert.equal(existsSync(marker), false);
  assert.equal(gitAt(repo, clone, "status", "--porcelain"), baseline);
});
