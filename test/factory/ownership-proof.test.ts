import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { readRegistration } from "../../plugins/factory/scripts/coordinator.ts";
import { authorityProviderPaths } from "../../plugins/factory/scripts/authority-provider.ts";
import { FactoryRepo, plugin } from "./harness.ts";

const begin = ["operation-begin", "--supervisor-pid", String(process.pid), "--json"];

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
    invoke(executable, begin, repo.root, repo.env),
    invoke(executable, begin, worker, repo.env),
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

test("direct and scripted factory edits stop authority-side writes without publishing", (context) => {
  for (const write of ["shell", "script"] as const) {
    const repo = new FactoryRepo();
    context.after(() => repo.dispose());
    const revision = repo.git("rev-parse", "HEAD");
    const tree = repo.git("rev-parse", "HEAD:factory");
    const path = join(repo.root, "factory/kaizen.md");
    const fileBefore = readFileSync(join(repo.root, "factory/tickets/T-002.md"), "utf8");
    const args = write === "shell"
      ? ["-c", 'printf "%s\\n" "unreviewed shell edit" > "$1"', "fixture", path]
      : ["--input-type=module", "-e", "import {writeFileSync} from 'node:fs'; writeFileSync(process.argv[1], 'unreviewed scripted edit\\n');", path];
    const result = spawnSync(write === "shell" ? "sh" : process.execPath, args, { cwd: repo.root, env: repo.env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const attempted = repo.cli(["set", "T-002", "building"]);
    assert.equal(attempted.status, 3, attempted.stderr);
    assert.match(attempted.stderr, /factory\/.*(?:dirty|changes|reconcil)|(?:dirty|changes|reconcil).*factory\//i);
    assert.equal(repo.git("rev-parse", "HEAD"), revision);
    assert.equal(repo.git("rev-parse", "HEAD:factory"), tree);
    assert.equal(readFileSync(join(repo.root, "factory/tickets/T-002.md"), "utf8"), fileBefore);
    assert.match(readFileSync(path, "utf8"), /unreviewed/);
  }
});

test("history imported from an independent clone cannot advance the authority's recorded tree", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const sandbox = mkdtempSync(join(tmpdir(), "factory-foreign-checkpoint-"));
  context.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const clone = join(sandbox, "clone");
  repo.git("clone", "--quiet", "--no-hardlinks", repo.root, clone);
  const tree = repo.git("rev-parse", "HEAD:factory");
  const path = "factory/tickets/T-002.md";
  const foreign = readFileSync(join(clone, path), "utf8").replace("Ready work", "Foreign projection");
  writeFileSync(join(clone, path), foreign);
  gitAt(repo, clone, "commit", "-qam", "modify factory outside authority");
  repo.git("fetch", clone, "main");
  repo.git("merge", "--ff-only", "FETCH_HEAD");
  const importedRevision = repo.git("rev-parse", "HEAD");
  assert.notEqual(repo.git("rev-parse", "HEAD:factory"), tree);

  const rejected = repo.cli(begin);
  assert.equal(rejected.status, 3, rejected.stderr);
  assert.match(rejected.stderr, /factory.*(?:tree|checkpoint)|(?:tree|checkpoint).*factory/i);
  assert.equal(repo.git("rev-parse", "HEAD"), importedRevision);
  assert.equal(readFileSync(join(repo.root, path), "utf8"), foreign);
  assert.equal(JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation, null);
});

test("foreign history blocks writes even when the committed factory tree is unchanged", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const sandbox = mkdtempSync(join(tmpdir(), "factory-foreign-history-"));
  context.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const clone = join(sandbox, "clone");
  repo.git("clone", "--quiet", "--no-hardlinks", repo.root, clone);
  const tree = repo.git("rev-parse", "HEAD:factory");
  writeFileSync(join(clone, "work.txt"), `${readFileSync(join(clone, "work.txt"), "utf8")}independent history\n`);
  gitAt(repo, clone, "commit", "-qam", "independent non-factory history");
  repo.git("fetch", clone, "main");
  repo.git("merge", "--ff-only", "FETCH_HEAD");
  assert.equal(repo.git("rev-parse", "HEAD:factory"), tree);
  const mutation = repo.cli(["set", "T-002", "building"]);
  assert.equal(mutation.status, 3, mutation.stderr);
  assert.match(mutation.stderr, /history differs from the published checkpoint/);
  assert.equal(repo.git("rev-parse", "HEAD:factory"), tree);
});

test("a failed projection commit restores its worktree and index changes", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const head = repo.git("rev-parse", "HEAD");
  const ticketPath = join(repo.root, "factory/tickets/T-002.md");
  const runPath = join(repo.root, "factory/runs/T-002.json");
  const ticket = readFileSync(ticketPath, "utf8");
  const run = existsSync(runPath) ? readFileSync(runPath, "utf8") : undefined;
  const stubDirectory = join(repo.root, "home/git-stub");
  mkdirSync(stubDirectory, { recursive: true });
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  assert.ok(realGit);
  const gitStub = join(stubDirectory, "git");
  writeFileSync(gitStub, `#!/bin/sh
case " $* " in
  *" commit --only "*) exit 74 ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`);
  chmodSync(gitStub, 0o755);

  const result = repo.cli(["set", "T-002", "building"], undefined,
    { env: { PATH: `${stubDirectory}:${repo.env.PATH}` } });
  assert.notEqual(result.status, 0);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(readFileSync(ticketPath, "utf8"), ticket);
  if (run === undefined) assert.equal(existsSync(runPath), false);
  else assert.equal(readFileSync(runPath, "utf8"), run);
  assert.equal(repo.git("status", "--porcelain=v1", "--", "factory/"), "");
  assert.equal(JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation, null);
});

test("a suspended supervisor retains ownership and a tagged orphan blocks competing recovery", async (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const executable = join(plugin, "bin/factory");
  const ready = join(repo.root, "home/child.json");
  const approval = repo.cli(["set", "T-002", "approved"]);
  assert.equal(approval.status, 0, approval.stderr);
  repo.git("branch", "candidate");
  const unsupported = repo.cli(["operation-begin", "--json"]);
  assert.equal(unsupported.status, 2, unsupported.stderr);
  assert.match(unsupported.stderr, /requires --supervisor-pid/);
  const launched = spawn(executable, ["operation-exec", "--", process.execPath, "--input-type=module", "-e",
    "import {writeFileSync} from 'node:fs'; writeFileSync(process.argv[1], JSON.stringify({pid:process.pid,id:process.env.FACTORY_OPERATION_ID})); setInterval(() => {}, 1000);", ready],
  { cwd: repo.root, env: repo.env, stdio: "ignore" });
  const exited = new Promise<void>((resolve) => launched.once("close", () => resolve()));
  let child: { pid: number; id: string } | undefined;
  try {
    for (let attempt = 0; attempt < 200 && !existsSync(ready) && launched.exitCode === null; attempt++) await wait(25);
    child = JSON.parse(readFileSync(ready, "utf8"));
    assert.ok(child);
    const status = JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data;
    const operation = status.activeOperation;
    assert.equal(operation.ownerPid, launched.pid);
    assert.equal(operation.operationId, child.id);
    assert.equal(existsSync(join(status.statePath, "writer.lock")), false);
    assert.equal(launched.kill("SIGSTOP"), true);
    await wait(150);
    for (const args of [begin, ["merge", "T-002", "candidate"]]) {
      const busy = repo.cli(args);
      assert.equal(busy.status, 3, busy.stderr);
      assert.match(busy.stderr, /coordinator busy/);
    }
    const live = repo.cli(["operation-recover"]);
    assert.equal(live.status, 3, live.stderr);
    assert.match(live.stderr, /owner is alive/);
    const cancellation = repo.cli(["operation-cancel", "--operation-id", operation.operationId,
      "--generation", String(operation.generation), "--revision", operation.expectedRevision, "--json"]);
    assert.equal(cancellation.status, 0, cancellation.stderr);
    assert.equal(JSON.parse(cancellation.stdout).data.operation.cancelRequested, true);
    assert.equal(launched.kill("SIGKILL"), true);
    await exited;
    const aliveChild = repo.cli(["operation-recover"]);
    assert.equal(aliveChild.status, 3, aliveChild.stderr);
    assert.match(aliveChild.stderr, new RegExp(`tagged pid ${child.pid} is alive`));
    process.kill(child.pid, "SIGKILL");
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (fields[0] === "Z" || fields[0] === "X") break;
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) break;
        throw error;
      }
      await wait(25);
    }
    child = undefined;
    const [first, second] = await Promise.all([invoke(executable, ["operation-recover"], repo.root, repo.env),
      invoke(executable, ["operation-recover"], repo.root, repo.env)]);
    assert.deepEqual([first.status, second.status].sort(), [0, 3], `${first.stderr}\n${second.stderr}`);
    assert.equal(JSON.parse(repo.cli(["coordinator-status", "--json"]).stdout).data.activeOperation, null);
    assert.equal(repo.git("rev-parse", "HEAD"), operation.expectedRevision);
    assert.equal(repo.git("status", "--porcelain", "--", "factory/"), "");
  } finally {
    if (launched.exitCode === null && launched.signalCode === null) launched.kill("SIGKILL");
    if (child) {
      try { process.kill(child.pid, "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await exited;
  }
});

test("writer lock publication survives death before link and stale recovery distinguishes live owners and boots", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const state = join(repo.root, ".git/factory-coordinator");
  const injection = join(repo.root, "home/before-link.mjs");
  writeFileSync(injection, `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const link = fs.linkSync;
fs.linkSync = (source, destination) => {
  if (destination.endsWith('/writer.lock')) process.kill(process.pid, 'SIGKILL');
  link(source, destination);
};
syncBuiltinESMExports();\n`);
  const killed = repo.cli(begin, undefined, { env: { NODE_OPTIONS: `--import=${injection}` } });
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.equal(existsSync(join(state, "writer.lock")), false);
  assert.equal(existsSync(join(state, "active-operation.json")), false);

  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const lock = join(state, "recovery.lock");
  const owner = { pid: process.pid, start, bootId, nonce: randomUUID() };
  writeFileSync(lock, JSON.stringify(owner));
  const live = repo.cli(["operation-recover"]);
  assert.equal(live.status, 3, live.stderr);
  assert.match(live.stderr, /recovery lock owner is alive/);
  assert.deepEqual(JSON.parse(readFileSync(lock, "utf8")), owner);
  writeFileSync(lock, JSON.stringify({ ...owner, bootId: randomUUID() }));
  const oldBoot = repo.cli(["operation-recover"]);
  assert.equal(oldBoot.status, 0, oldBoot.stderr);
  assert.equal(existsSync(lock), false);
});

test("authority lock publication is atomic and verified dead owners are recoverable", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const sandbox = mkdtempSync(join(tmpdir(), "factory-authority-lock-"));
  context.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const state = join(sandbox, "state");
  const origin = `https://example.invalid/acme/factory-${randomUUID()}.git`;
  repo.git("remote", "add", "origin", origin);
  const providerPaths = authorityProviderPaths(origin);
  const lock = providerPaths.lock;
  context.after(() => rmSync(providerPaths.record, { force: true }));
  const injection = join(repo.root, "home/before-authority-link.mjs");
  writeFileSync(injection, `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const link = fs.linkSync;
fs.linkSync = (source, destination) => {
  if (destination === ${JSON.stringify(lock)}) process.kill(process.pid, 'SIGKILL');
  link(source, destination);
};
syncBuiltinESMExports();\n`);
  const interrupted = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD")], undefined,
    { env: { XDG_STATE_HOME: state, NODE_OPTIONS: `--import=${injection}` } });
  assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr);
  assert.equal(existsSync(lock), false);

  writeFileSync(lock, JSON.stringify({ pid: 999999999, processStart: "1", bootId: randomUUID(), nonce: randomUUID() }));
  const recovered = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD")], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(existsSync(lock), false);

  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const processStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const liveOwner = { pid: process.pid, processStart, bootId, nonce: randomUUID() };
  writeFileSync(lock, JSON.stringify(liveOwner));
  const blocked = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD")], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(blocked.status, 3);
  assert.match(blocked.stderr, /authority lock owner is alive/);
  assert.deepEqual(JSON.parse(readFileSync(lock, "utf8")), liveOwner);
});

test("host-local authority routes clones and requires an idle, bound, one-use two-party handover", (context) => {
  const repo = new FactoryRepo();
  context.after(() => repo.dispose());
  const sandbox = mkdtempSync(join(tmpdir(), "factory-authority-handover-"));
  context.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const state = join(sandbox, "state");
  const origin = `https://example.invalid/acme/factory-${randomUUID()}.git`;
  const providerPaths = authorityProviderPaths(origin);
  context.after(() => rmSync(providerPaths.record, { force: true }));
  const cloneEnvironment = { HOME: join(sandbox, "other-home"), XDG_STATE_HOME: join(sandbox, "other-state") };
  repo.git("remote", "add", "origin", origin);
  const designated = repo.cli(["coordinator-register", "--re-register", "--reconciled-head", repo.git("rev-parse", "HEAD"), "--json"], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(designated.status, 0, designated.stderr);

  const target = join(sandbox, "target");
  repo.git("clone", "--quiet", "--no-hardlinks", repo.root, target);
  gitAt(repo, target, "remote", "set-url", "origin", origin);
  const rival = join(sandbox, "rival");
  repo.git("clone", "--quiet", "--no-hardlinks", repo.root, rival);
  gitAt(repo, rival, "remote", "set-url", "origin", origin);

  const selfTarget = repo.cli(["coordinator-release", "--target-root", repo.root, "--json"], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(selfTarget.status, 3);
  assert.match(selfTarget.stderr, /different independent checkout/);

  const routedRead = repo.cli(["config", "--json"], undefined,
    { cwd: target, env: cloneEnvironment });
  assert.equal(routedRead.status, 0, routedRead.stderr);
  assert.equal(JSON.parse(routedRead.stdout).data.coordinatorRoot, repo.root);
  assert.equal(JSON.parse(routedRead.stdout).data.snapshot, false);

  const selfElection = repo.cli(["coordinator-register", "--re-register", "--json"], undefined,
    { cwd: target, env: cloneEnvironment });
  assert.equal(selfElection.status, 3);
  assert.match(selfElection.stderr, /writes must run from the coordinator checkout/);

  const started = repo.cli(begin, undefined, { env: { XDG_STATE_HOME: state } });
  assert.equal(started.status, 0, started.stderr);
  const active = JSON.parse(started.stdout).data.operation;
  const busyRelease = repo.cli(["coordinator-release", "--target-root", target, "--json"], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(busyRelease.status, 3);
  assert.match(busyRelease.stderr, /requires an idle coordinator/);
  const finished = repo.cli(["operation-finish", "--operation-id", active.operationId,
    "--generation", String(active.generation), "--revision", active.expectedRevision], undefined,
  { env: { XDG_STATE_HOME: state } });
  assert.equal(finished.status, 0, finished.stderr);

  const release = repo.cli(["coordinator-release", "--target-root", target, "--json"], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(release.status, 0, release.stderr);
  const handover = JSON.parse(release.stdout).data.handover;
  assert.equal(handover.sourceCheckout, repo.root);
  assert.equal(handover.targetCheckout, target);
  assert.equal(handover.sourceGeneration + 1, handover.targetGeneration);
  assert.match(handover.checkpoint, /^sha256:[a-f0-9]{64}$/);
  assert.match(handover.policyDigest, /^sha256:[a-f0-9]{64}$/);
  assert.match(handover.head, /^[a-f0-9]{40,64}$/);
  assert.match(handover.tree, /^[a-f0-9]{40,64}$/);
  assert.match(handover.releaseCommit, /^[a-f0-9]{40,64}$/);
  assert.equal(gitAt(repo, repo.root, "rev-parse", `${handover.releaseCommit}^`), handover.head);
  const committedRecord = JSON.parse(gitAt(repo, repo.root, "show",
    `${handover.releaseCommit}:${handover.releaseRecordPath}`));
  assert.equal(committedRecord.checkpoint, handover.checkpoint);
  assert.equal(committedRecord.head, handover.head);
  assert.equal(committedRecord.tree, handover.tree);
  assert.equal(committedRecord.nonce, handover.nonce);
  assert.ok(handover.nonce);

  const earlyWrite = repo.cli(["set", "T-002", "building"], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(earlyWrite.status, 3);
  assert.match(earlyWrite.stderr, /authority was released/);
  const wrongTarget = repo.cli(["coordinator-accept", "--nonce", handover.nonce,
    "--checkpoint", handover.checkpoint, "--json"], undefined,
  { cwd: rival, env: { XDG_STATE_HOME: state } });
  assert.equal(wrongTarget.status, 3);
  assert.match(wrongTarget.stderr, /different checkout/);

  gitAt(repo, target, "fetch", repo.root, "main");
  const staleTarget = repo.cli(["coordinator-accept", "--nonce", handover.nonce,
    "--checkpoint", handover.checkpoint, "--json"], undefined,
  { cwd: target, env: cloneEnvironment });
  assert.equal(staleTarget.status, 3);
  assert.match(staleTarget.stderr, /does not contain the committed release record as an ancestor/);
  gitAt(repo, target, "merge", "--ff-only", "FETCH_HEAD");

  const accepted = repo.cli(["coordinator-accept", "--nonce", handover.nonce,
    "--checkpoint", handover.checkpoint, "--json"], undefined,
  { cwd: target, env: cloneEnvironment });
  assert.equal(accepted.status, 0, accepted.stderr);
  const newAuthority = repo.cli(["coordinator-status", "--json"], undefined,
    { cwd: target, env: cloneEnvironment });
  assert.equal(newAuthority.status, 0, newAuthority.stderr);
  const statusData = JSON.parse(newAuthority.stdout).data;
  assert.equal(statusData.authority.checkout, target);
  assert.equal(statusData.authority.generation, handover.targetGeneration);
  assert.equal(statusData.authority.pendingHandover, undefined);
  const replay = repo.cli(["coordinator-accept", "--nonce", handover.nonce,
    "--checkpoint", handover.checkpoint, "--json"], undefined,
  { cwd: target, env: cloneEnvironment });
  assert.equal(replay.status, 3);
  assert.match(replay.stderr, /no unused released handover/);

  const targetWrite = repo.cli(["set", "T-002", "building"], undefined,
    { cwd: target, env: cloneEnvironment });
  assert.equal(targetWrite.status, 0, targetWrite.stderr);
  const releaseBack = repo.cli(["coordinator-release", "--target-root", repo.root, "--json"], undefined,
    { cwd: target, env: cloneEnvironment });
  assert.equal(releaseBack.status, 0, releaseBack.stderr);
  const backHandover = JSON.parse(releaseBack.stdout).data.handover;
  const originalRegistration = readRegistration(resolve(repo.root, gitAt(repo, repo.root, "rev-parse", "--git-common-dir")));
  assert.ok(originalRegistration);
  assert.equal(backHandover.targetInstance, originalRegistration.instanceId);
  gitAt(repo, repo.root, "fetch", target, "main");
  gitAt(repo, repo.root, "merge", "--ff-only", "FETCH_HEAD");
  const acceptedBack = repo.cli(["coordinator-accept", "--nonce", backHandover.nonce,
    "--checkpoint", backHandover.checkpoint, "--json"], undefined, { env: { XDG_STATE_HOME: state } });
  assert.equal(acceptedBack.status, 0, acceptedBack.stderr);
  assert.equal(JSON.parse(acceptedBack.stdout).data.registration.generation, backHandover.targetGeneration);

  const originlessRead = repo.cli(["config", "--json"], undefined, { cwd: target, env: cloneEnvironment });
  assert.equal(originlessRead.status, 0, originlessRead.stderr);
  assert.equal(JSON.parse(originlessRead.stdout).data.coordinatorRoot, repo.root);
  const staleTargetWrite = repo.cli(["set", "T-002", "reviewing"], undefined,
    { cwd: target, env: cloneEnvironment });
  assert.equal(staleTargetWrite.status, 3);
  assert.match(staleTargetWrite.stderr, /writes must run from the coordinator checkout/);
  const currentAuthorityWrite = repo.cli(["set", "T-002", "reviewing"], undefined,
    { env: { XDG_STATE_HOME: state } });
  assert.equal(currentAuthorityWrite.status, 0, currentAuthorityWrite.stderr);
  gitAt(repo, target, "remote", "remove", "origin");
  const originlessOldWrite = repo.cli(["set", "T-002", "approved"], undefined,
    { cwd: target, env: cloneEnvironment });
  assert.equal(originlessOldWrite.status, 3);
  assert.match(originlessOldWrite.stderr, /writes must run from the coordinator checkout/);
});
