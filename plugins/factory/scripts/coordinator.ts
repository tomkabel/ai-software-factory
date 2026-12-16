import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { FactoryError, gitEnv } from "./factory-error.ts";

export interface CoordinatorRegistration {
  version: 1;
  commonDir: string;
  checkout: string;
  branch: string;
  registeredAt: string;
  generation: number;
}

export interface ActiveOperation {
  version: 1;
  operationId: string;
  generation: number;
  expectedRevision: string;
  ownerPid: number;
  ownerStart: string;
  childProcesses: ProcessIdentity[];
  state: "active" | "handoff";
  cancelRequested: boolean;
  createdAt: string;
}

export interface ProcessIdentity {
  pid: number;
  start: string;
}

export interface WriterLockOwner {
  pid: number;
  start: string;
  nonce: string;
}

export interface CoordinatorFence {
  checkout?: string;
  expectedBranch?: string;
  headRevision?: string;
}

export interface CoordinatorPaths {
  commonDir: string;
  stateDir: string;
  registration: string;
  writerLock: string;
  recoveryLock: string;
  activeOperation: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...gitEnv, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
  }).trim();
}

export function coordinatorPaths(commonDir: string): CoordinatorPaths {
  const canonical = resolve(commonDir);
  const stateDir = join(canonical, "factory-coordinator");
  return {
    commonDir: canonical,
    stateDir,
    registration: join(stateDir, "registration.json"),
    writerLock: join(stateDir, "writer.lock"),
    recoveryLock: join(stateDir, "recovery.lock"),
    activeOperation: join(stateDir, "active-operation.json"),
  };
}

export function currentBranch(checkout: string): string {
  const branch = git(checkout, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (!branch) throw new FactoryError("coordinator must be on a named branch", 3);
  return branch;
}

function canonicalCheckout(checkout: string): string {
  return realpathSync(git(checkout, "rev-parse", "--show-toplevel"));
}

function assertCheckout(commonDir: string, checkout: string, expectedBranch: string): { checkout: string; head: string } {
  const canonical = canonicalCheckout(checkout);
  const actualCommon = realpathSync(git(canonical, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (actualCommon !== commonDir) throw new FactoryError("checkout does not belong to this Git common directory", 3);
  const branch = currentBranch(canonical);
  if (branch !== expectedBranch) throw new FactoryError(`expected branch ${expectedBranch}, found ${branch}`, 3);
  if (!worktreeRoots(commonDir).has(canonical)) throw new FactoryError("checkout is not registered in Git's worktree list", 3);
  return { checkout: canonical, head: git(canonical, "rev-parse", "HEAD") };
}

function assertRegisteredCoordinator(commonDir: string, expectedRevision?: string,
  expectedCheckout?: string, expectedBranch?: string): CoordinatorRegistration {
  const paths = coordinatorPaths(commonDir);
  const registration = readRegistration(paths.commonDir);
  if (!registration) throw new FactoryError(`coordinator is not registered; register the designated checkout first (${paths.registration})`, 3);
  if (registration.version !== 1 || registration.commonDir !== paths.commonDir || !registration.checkout
    || !registration.branch || !Number.isSafeInteger(registration.generation) || registration.generation < 1) {
    throw new FactoryError("coordinator registration has a conflicting repository identity", 3);
  }
  const live = assertCheckout(paths.commonDir, registration.checkout, registration.branch);
  if (live.checkout !== registration.checkout) throw new FactoryError("registered coordinator checkout is not canonical", 3);
  if (expectedCheckout && live.checkout !== canonicalCheckout(expectedCheckout)) {
    throw new FactoryError(`registered coordinator is ${registration.checkout}; writes must run there`, 3);
  }
  if (expectedBranch && registration.branch !== expectedBranch) {
    throw new FactoryError(`registered coordinator is on ${registration.branch}; expected ${expectedBranch}`, 3);
  }
  if (expectedRevision && live.head !== expectedRevision) {
    throw new FactoryError(`coordinator revision changed: expected ${expectedRevision}, found ${live.head}`, 3);
  }
  return registration;
}

function worktreeRoots(commonDir: string): Set<string> {
  const listing = git(commonDir, "worktree", "list", "--porcelain", "-z");
  return new Set(listing.split("\0").filter((entry) => entry.startsWith("worktree "))
    .map((entry) => resolve(entry.slice("worktree ".length))));
}

function processIdentityState(identity: ProcessIdentity): "alive" | "dead" | "unknown" {
  if (!Number.isSafeInteger(identity?.pid) || identity.pid < 1 || typeof identity.start !== "string"
    || !/^\d+$/.test(identity.start)) return "unknown";
  try {
    const stat = readFileSync(`/proc/${identity.pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!/^\d+$/.test(fields[19] ?? "")) return "unknown";
    return fields[19] === identity.start ? "alive" : "dead";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? "dead" : "unknown";
  }
}

function identity(pid = process.pid): ProcessIdentity {
  let start: string | undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    start = undefined;
  }
  if (!start) throw new FactoryError(`cannot verify process start identity for pid ${pid}`, 3);
  return { pid, start };
}

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    throw new FactoryError(`coordinator state is malformed: ${path}`, 3);
  }
}

function atomicWrite(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

function lockOwner(path: string): { pid: number; start: string; nonce: string } {
  const owner = { ...identity(), nonce: randomUUID() };
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(owner)}\n`);
  } finally {
    closeSync(fd);
  }
  return owner;
}

export function withWriterLock<T>(commonDir: string, action: (owner: WriterLockOwner) => T): T {
  const paths = coordinatorPaths(commonDir);
  if (existsSync(paths.recoveryLock)) throw new FactoryError("coordinator recovery is in progress", 3);
  let owner: ReturnType<typeof lockOwner>;
  try {
    owner = lockOwner(paths.writerLock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FactoryError("coordinator writer lock is busy", 3);
    throw error;
  }
  try {
    return action(owner);
  } finally {
    const current = readJson<typeof owner>(paths.writerLock);
    if (!current || current.nonce !== owner.nonce) {
      throw new FactoryError("writer lock ownership changed while held", 3);
    }
    rmSync(paths.writerLock);
  }
}

export function readRegistration(commonDir: string): CoordinatorRegistration | undefined {
  return readJson<CoordinatorRegistration>(coordinatorPaths(commonDir).registration);
}

export function registerCoordinator(commonDir: string, checkout: string, expectedBranch: string,
  options: { reRegister?: boolean; reconciledHead?: string } = {}): CoordinatorRegistration {
  const paths = coordinatorPaths(commonDir);
  const initial = assertCheckout(paths.commonDir, checkout, expectedBranch);
  const canonicalCheckout = initial.checkout;
  return withWriterLock(paths.commonDir, () => {
    const live = assertCheckout(paths.commonDir, checkout, expectedBranch);
    if (live.checkout !== canonicalCheckout || live.head !== initial.head
      || (options.reconciledHead && live.head !== options.reconciledHead)) {
      throw new FactoryError("coordinator checkout or HEAD changed before registration", 3);
    }
    const existing = readRegistration(paths.commonDir);
    const active = readJson<ActiveOperation>(paths.activeOperation);
    if (active) throw new FactoryError("cannot register while an operation is active or awaiting continuation", 3);
    if (existing && !active) {
      if (existing.checkout !== canonicalCheckout && options.reconciledHead !== git(canonicalCheckout, "rev-parse", "HEAD")) {
        throw new FactoryError(`coordinator already registered at ${existing.checkout}; pass its reconciled HEAD for explicit handover`, 3);
      }
      if (existing.checkout === canonicalCheckout && !options.reRegister) {
        throw new FactoryError("coordinator is already registered; use explicit re-registration only while idle", 3);
      }
    }
    const registration: CoordinatorRegistration = {
      version: 1,
      commonDir: paths.commonDir,
      checkout: canonicalCheckout,
      branch: expectedBranch,
      registeredAt: new Date().toISOString(),
      generation: (existing?.generation ?? 0) + 1,
    };
    atomicWrite(paths.registration, registration);
    return registration;
  });
}

export function validateCoordinator(commonDir: string, checkout: string, expectedBranch: string,
  expectedRevision?: string): CoordinatorRegistration {
  const paths = coordinatorPaths(commonDir);
  const registration = readRegistration(paths.commonDir);
  if (!registration) throw new FactoryError(`coordinator is not registered; register the designated checkout first (${paths.registration})`, 3);
  const checkoutRoot = canonicalCheckout(checkout);
  if (registration.checkout !== checkoutRoot || registration.branch !== expectedBranch) {
    throw new FactoryError(`registered coordinator is ${registration.checkout} on ${registration.branch}; writes must run there`, 3);
  }
  try {
    assertRegisteredCoordinator(paths.commonDir, expectedRevision, checkoutRoot, expectedBranch);
  } catch (error) {
    if (error instanceof FactoryError && /coordinator revision changed/.test(error.message)) throw error;
    if (error instanceof FactoryError && /conflicting repository identity/.test(error.message)) throw error;
    throw new FactoryError("registered coordinator moved, changed branch, or left Git's worktree list; explicit idle re-registration required", 3);
  }
  return registration;
}

export function readActiveOperation(commonDir: string): ActiveOperation | undefined {
  return readJson<ActiveOperation>(coordinatorPaths(commonDir).activeOperation);
}

export function reserveOperation(commonDir: string, expectedRevision: string, fence: CoordinatorFence = {}): ActiveOperation {
  const paths = coordinatorPaths(commonDir);
  return withWriterLock(paths.commonDir, () => {
    assertRegisteredCoordinator(paths.commonDir, expectedRevision, fence.checkout, fence.expectedBranch);
    const existing = readActiveOperation(paths.commonDir);
    if (existing) throw new FactoryError(`coordinator busy with operation ${existing.operationId}`, 3);
    const owner = identity();
    const operation: ActiveOperation = {
      version: 1, operationId: randomUUID(), generation: 1, expectedRevision,
      ownerPid: owner.pid, ownerStart: owner.start, childProcesses: [],
      state: "active", cancelRequested: false, createdAt: new Date().toISOString(),
    };
    atomicWrite(paths.activeOperation, operation);
    return operation;
  });
}

export function handoffOperation(commonDir: string, operationId: string, generation: number, expectedRevision: string,
  fence: CoordinatorFence = {}): ActiveOperation {
  const owner = identity();
  return updateOperation(commonDir, operationId, generation, expectedRevision, (current) => {
    assertProcessesQuiescent(current.childProcesses, "cannot hand off while workers are alive or their state is uncertain");
    return { ...current, state: "handoff", ownerPid: owner.pid, ownerStart: owner.start, childProcesses: [] };
  }, fence)!;
}

export function registerOperationChild(commonDir: string, operationId: string, generation: number,
  expectedRevision: string, childPid: number, fence: CoordinatorFence = {}): ActiveOperation {
  const child = identity(childPid);
  return updateOperation(commonDir, operationId, generation, expectedRevision, (current) => {
    if (processIdentityState(child) !== "alive") {
      throw new FactoryError(`cannot register child process ${child.pid}; its identity is no longer live`, 3);
    }
    if (current.state !== "active") throw new FactoryError("workers can only be registered for an active operation", 3);
    if (current.childProcesses.some(({ pid }) => pid === child.pid)) {
      throw new FactoryError(`operation already tracks child process ${child.pid}`, 3);
    }
    return { ...current, childProcesses: [...current.childProcesses, child] };
  }, fence)!;
}

export function unregisterOperationChild(commonDir: string, operationId: string, generation: number,
  expectedRevision: string, childPid: number, fence: CoordinatorFence = {}): ActiveOperation {
  return updateOperation(commonDir, operationId, generation, expectedRevision, (current) => {
    const child = current.childProcesses.find(({ pid }) => pid === childPid);
    if (!child) throw new FactoryError(`operation does not track child process ${childPid}`, 3);
    assertProcessesQuiescent([child], `child process ${childPid} is still alive or its state is uncertain`);
    return { ...current, childProcesses: current.childProcesses.filter(({ pid }) => pid !== childPid) };
  }, fence)!;
}

function assertProcessesQuiescent(processes: ProcessIdentity[], message: string): void {
  if (!Array.isArray(processes)) throw new FactoryError(`${message}: child process list is malformed`, 3);
  for (const child of processes) {
    const state = processIdentityState(child);
    if (state !== "dead") throw new FactoryError(`${message}: pid ${child.pid} is ${state}`, 3);
  }
}

export function requestCancellation(commonDir: string, operationId: string, generation: number,
  expectedRevision: string, fence: CoordinatorFence = {}): ActiveOperation {
  return updateOperation(commonDir, operationId, generation, expectedRevision,
    (current) => ({ ...current, cancelRequested: true }), fence)!;
}

export function resumeOperation(commonDir: string, operationId: string, generation: number, expectedRevision: string,
  checkout: string, expectedBranch?: string): ActiveOperation {
  const canonical = canonicalCheckout(checkout);
  return updateOperation(commonDir, operationId, generation, expectedRevision, (current) => {
    if (current.state !== "handoff") throw new FactoryError("operation is not at a durable human handoff", 3);
    const owner = identity();
    return { ...current, generation: current.generation + 1, ownerPid: owner.pid, ownerStart: owner.start, state: "active" };
  }, { checkout: canonical, expectedBranch })!;
}

export function updateOperation(commonDir: string, operationId: string, generation: number,
  expectedRevision: string, update: (current: ActiveOperation) => ActiveOperation | undefined,
  fence: CoordinatorFence = {}): ActiveOperation | undefined {
  const paths = coordinatorPaths(commonDir);
  return withWriterLock(paths.commonDir, () => {
    const headRevision = fence.headRevision ?? expectedRevision;
    assertRegisteredCoordinator(paths.commonDir, headRevision, fence.checkout, fence.expectedBranch);
    const current = readActiveOperation(paths.commonDir);
    if (!current || current.operationId !== operationId || current.generation !== generation || current.expectedRevision !== expectedRevision) {
      throw new FactoryError("stale operation completion: operation ID, generation, or expected revision changed", 3);
    }
    const next = update(current);
    if (next) {
      if (next.operationId !== current.operationId || next.generation < current.generation
        || next.expectedRevision !== headRevision) {
        throw new FactoryError("operation update does not match its fenced coordinator revision", 3);
      }
      atomicWrite(paths.activeOperation, next);
    } else {
      if (current.expectedRevision !== headRevision) {
        throw new FactoryError("cannot finish an operation after the coordinator revision changed", 3);
      }
      assertProcessesQuiescent(current.childProcesses, "cannot finish while workers are alive or their state is uncertain");
      rmSync(paths.activeOperation);
    }
    return next;
  });
}

export function advanceOperationRevisionUnderLock(commonDir: string, owner: WriterLockOwner,
  operationId: string, generation: number, previousRevision: string, nextRevision: string,
  fence: CoordinatorFence = {}): ActiveOperation {
  const paths = coordinatorPaths(commonDir);
  const lock = readJson<WriterLockOwner>(paths.writerLock);
  if (!lock || lock.nonce !== owner.nonce || lock.pid !== owner.pid || lock.start !== owner.start) {
    throw new FactoryError("writer lock ownership changed while updating the active operation", 3);
  }
  assertRegisteredCoordinator(paths.commonDir, nextRevision, fence.checkout, fence.expectedBranch);
  const current = readActiveOperation(paths.commonDir);
  if (!current || current.operationId !== operationId || current.generation !== generation
    || current.expectedRevision !== previousRevision) {
    throw new FactoryError("active operation changed during a guarded write", 3);
  }
  const updated = { ...current, expectedRevision: nextRevision };
  atomicWrite(paths.activeOperation, updated);
  return updated;
}

export function recoverOperation(commonDir: string, fence: CoordinatorFence = {}): void {
  const paths = coordinatorPaths(commonDir);
  const recovery = lockOwner(paths.recoveryLock);
  try {
    const previousWriter = readJson<{ pid: number; start: string; nonce: string }>(paths.writerLock);
    if (previousWriter) {
      const state = processIdentityState(previousWriter);
      if (state !== "dead") throw new FactoryError(`writer lock owner is ${state}; recovery refused`, 3);
      rmSync(paths.writerLock);
    }
    const writerLock = lockOwner(paths.writerLock);
    try {
      const writer = readJson<WriterLockOwner>(paths.writerLock);
      if (!writer || writer.nonce !== writerLock.nonce) throw new FactoryError("recovery writer lock ownership changed", 3);
      const active = readActiveOperation(paths.commonDir);
      assertRegisteredCoordinator(paths.commonDir, active?.expectedRevision ?? fence.headRevision,
        fence.checkout, fence.expectedBranch);
      if (active) {
        const ownerState = processIdentityState({ pid: active.ownerPid, start: active.ownerStart });
        if (ownerState !== "dead") throw new FactoryError(`active operation owner is ${ownerState}; recovery refused`, 3);
        assertProcessesQuiescent(active.childProcesses, "active operation child cannot be proven quiescent");
        rmSync(paths.activeOperation);
      }
    } finally {
      const currentWriter = readJson<typeof writerLock>(paths.writerLock);
      if (currentWriter?.nonce === writerLock.nonce) rmSync(paths.writerLock);
    }
  } finally {
    const current = readJson<typeof recovery>(paths.recoveryLock);
    if (current?.nonce === recovery.nonce) rmSync(paths.recoveryLock);
  }
}
