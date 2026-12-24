import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { FactoryError, gitEnv } from "./factory-error.ts";
import { assertFactoryCheckpoint, inspectFactoryCheckpoint, publishFactoryCheckpoint } from "./authority-checkpoint.ts";
import { authorityProviderPaths, normalizeGitOrigin,readDesignatedCheckout, readDesignatedCheckoutIdentity, withAuthorityLock, writeDesignatedCheckout,
  type DesignatedCheckout, type HandoverRelease } from "./authority-provider.ts";
import { readHistory } from "./history.ts";

export interface CoordinatorRegistration {
  version: 1;
  commonDir: string;
  checkout: string;
  branch: string;
  originIdentity?: string;
  registeredAt: string;
  generation: number;
  instanceId?: string;
}

export interface ActiveOperation {
  version: 1;
  operationId: string;
  generation: number;
  expectedRevision: string;
  ownerPid: number;
  ownerStart: string;
  ownerBootId: string;
  childProcesses: ProcessIdentity[];
  state: "active" | "handoff";
  cancelRequested: boolean;
  createdAt: string;
}

interface OperationSlots {
  version: 2;
  active?: ActiveOperation;
  handoffs: ActiveOperation[];
}

export interface ProcessIdentity {
  pid: number;
  start: string;
  bootId: string;
}

export interface WriterLockOwner extends ProcessIdentity {
  nonce: string;
}

export interface CoordinatorFence {
  checkout?: string;
  expectedBranch?: string;
  headRevision?: string;
  ownerPid?: number;
  requireOwner?: boolean;
}

export interface CoordinatorPaths {
  commonDir: string;
  stateDir: string;
  registration: string;
  writerLock: string;
  recoveryLock: string;
  activeOperation: string;
}

export interface HandoverReceipt extends HandoverRelease {}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...gitEnv, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
  }).trim();
}

function originUrl(checkout: string): string | undefined {
  try {
    return git(checkout, "config", "--get", "remote.origin.url");
  } catch {
    return undefined;
  }
}

export function authorityOriginForCheckout(checkout: string): string | undefined {
  const origin = originUrl(checkout);
  return origin ? normalizeGitOrigin(origin) : undefined;
}

function sameDesignation(authority: DesignatedCheckout, registration: CoordinatorRegistration): boolean {
  return authority.commonDir === registration.commonDir && authority.checkout === registration.checkout
    && authority.branch === registration.branch && authority.generation === registration.generation;
}

function assertAuthorityDesignation(registration: CoordinatorRegistration): void {
  const originUrlValue = originUrl(registration.checkout);
  if (!originUrlValue) {
    if (registration.originIdentity) {
      throw new FactoryError(`registered repository origin was removed; restore ${registration.originIdentity} or explicitly reconcile authority`, 3);
    }
    return;
  }
  const currentOrigin = normalizeGitOrigin(originUrlValue);
  if (registration.originIdentity && registration.originIdentity !== currentOrigin) {
    throw new FactoryError(`registered repository origin changed from ${registration.originIdentity} to ${currentOrigin}; explicitly reconcile authority`, 3);
  }
  const authority = readDesignatedCheckout(originUrlValue);
  if (!authority || !sameDesignation(authority, registration)) {
    const target = authority ? `${authority.checkout} (${authority.commonDir})` : "no checkout";
    throw new FactoryError(`this checkout is not the designated authority for ${authority?.origin ?? normalizeGitOrigin(originUrlValue)}; registered authority: ${target}`, 3);
  }
  if (authority.pendingHandover) {
    throw new FactoryError(`coordinator authority was released to ${authority.pendingHandover.targetCheckout}; accept the one-use handover before writes resume`, 3);
  }
}

/** Resolve and validate the host-local authority pointer for live read routing. */
export function designatedCheckoutFor(checkout: string): DesignatedCheckout | undefined {
  const origin = originUrl(checkout);
  const commonDir = realpathSync(git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const registration = readRegistration(commonDir);
  if (origin && registration?.originIdentity && normalizeGitOrigin(origin) !== registration.originIdentity) {
    throw new FactoryError(`registered repository origin changed from ${registration.originIdentity}; explicitly reconcile authority`, 3);
  }
  const originIdentity = registration?.originIdentity ?? (origin ? normalizeGitOrigin(origin) : undefined);
  if (!originIdentity) return undefined;
  const authority = readDesignatedCheckoutIdentity(originIdentity);
  if (!authority) return undefined;
  const live = assertCheckout(authority.commonDir, authority.checkout, authority.branch);
  if (live.checkout !== authority.checkout) throw new FactoryError("designated authority checkout is not canonical", 3);
  const designatedOrigin = originUrl(authority.checkout);
  if (!designatedOrigin || normalizeGitOrigin(designatedOrigin) !== authority.origin) {
    throw new FactoryError("designated authority repository identity changed; explicit idle handover is required", 3);
  }
  return authority;
}

/** Serialize a CLI mutation against registration and handover on this host. */
export function withDesignatedAuthority<T>(commonDir: string, checkout: string, expectedBranch: string,
  action: () => T): T {
  const origin = originUrl(checkout);
  if (!origin) return action();
  return withAuthorityLock(origin, () => {
    const registration = assertRegisteredCoordinator(commonDir, undefined, checkout, expectedBranch);
    assertAuthorityDesignation(registration);
    return action();
  });
}

function identityForHandover(checkout: string, expectedBranch: string): { checkout: string; commonDir: string; head: string } {
  const canonical = canonicalCheckout(checkout);
  const commonDir = realpathSync(git(canonical, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const checked = assertCheckout(commonDir, canonical, expectedBranch);
  return { checkout: checked.checkout, commonDir, head: checked.head };
}

type HandoverBinding = Omit<HandoverRelease, "checkpoint" | "releasedAt" | "releaseCommit" | "releaseRecordPath">;
type CommittedHandoverRecord = Omit<HandoverRelease, "releaseCommit" | "releaseRecordPath">;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hashReceipt(value: HandoverBinding): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function historyBinding(checkout: string): { historySequence: number | null; historyDigest: string | null; historyPreviousDigest: string | null } {
  const directory = join(checkout, "factory/history/v1");
  try {
    // An empty stream has no tail; readHistory cannot replay it, so treat it like a missing one.
    if (readdirSync(directory).length === 0) return { historySequence: null, historyDigest: null, historyPreviousDigest: null };
    const records = readHistory(directory);
    const tail = records.at(-1)!;
    return { historySequence: tail.sequence, historyDigest: tail.digest, historyPreviousDigest: tail.previousDigest };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { historySequence: null, historyDigest: null, historyPreviousDigest: null };
    }
    throw new FactoryError(`cannot verify history stream in ${checkout}: ${(error as Error).message}`, 3);
  }
}

function repositoryRoot(checkout: string, revision: string): string {
  const root = git(checkout, "rev-list", "--max-parents=0", revision);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(root)) {
    throw new FactoryError("handover requires a repository with one unambiguous root commit", 3);
  }
  return root;
}

function isAncestor(checkout: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync("git", ["-c", "core.fsmonitor=false", "merge-base", "--is-ancestor", ancestor, descendant], {
      cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...gitEnv, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException & { status?: number }).status === 1) return false;
    throw new FactoryError(`cannot validate handover ancestry in ${checkout}`, 3);
  }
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
  assertAuthorityDesignation(registration);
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

export function verifyFactoryCheckpoint(commonDir: string, checkout: string): void {
  assertFactoryCheckpoint(coordinatorPaths(commonDir).stateDir, checkout);
}

// `git worktree list` reports a submodule's main worktree as its gitdir
// (`<super>/.git/modules/<name>`); resolve such entries to the real top level.
function worktreeTopLevel(entry: string): string {
  const path = resolve(entry);
  try {
    return realpathSync(git(path, "rev-parse", "--show-toplevel"));
  } catch {
    return path;
  }
}

/** The checkout that owns the repository; linked worktrees are never it. */
export function primaryWorktree(commonDir: string): string {
  const first = git(commonDir, "worktree", "list", "--porcelain", "-z").split("\0")[0]!;
  return worktreeTopLevel(first.slice("worktree ".length));
}

function worktreeRoots(commonDir: string): Set<string> {
  const listing = git(commonDir, "worktree", "list", "--porcelain", "-z");
  return new Set(listing.split("\0").filter((entry) => entry.startsWith("worktree "))
    .map((entry) => worktreeTopLevel(entry.slice("worktree ".length))));
}

function bootIdentity(): string {
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!/^[a-f0-9-]{36}$/.test(bootId)) throw new FactoryError("cannot verify the host boot identity", 3);
  return bootId;
}

function processIdentityState(identity: ProcessIdentity): "alive" | "dead" | "unknown" {
  if (!Number.isSafeInteger(identity?.pid) || identity.pid < 1 || typeof identity.start !== "string"
    || !/^\d+$/.test(identity.start) || !/^[a-f0-9-]{36}$/.test(identity.bootId ?? "")) return "unknown";
  try {
    if (identity.bootId !== bootIdentity()) return "dead";
  } catch {
    return "unknown";
  }
  try {
    const stat = readFileSync(`/proc/${identity.pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!/^\d+$/.test(fields[19] ?? "")) return "unknown";
    return fields[19] === identity.start && fields[0] !== "Z" ? "alive" : "dead";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ESRCH") return "unknown";
    try {
      process.kill(identity.pid, 0);
      return "unknown";
    } catch (probe) {
      return (probe as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
    }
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
  return { pid, start, bootId: bootIdentity() };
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
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    // The rename has already replaced `path`, so a failure from here on must not read as "not written".
    try {
      const directoryFd = openSync(dirname(path), "r");
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    } catch (error) {
      throw new FactoryError(`${path} was replaced, but syncing its directory failed, so the new content is in place and not yet durable: ${(error as Error).message}`, 3);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* Preserve the original write failure. */ }
    }
    rmSync(temporary, { force: true });
    throw error;
  }
}

function lockOwner(path: string): WriterLockOwner {
  const owner = { ...identity(), nonce: randomUUID() };
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.lock-${owner.nonce}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(owner)}\n`, { flag: "wx", mode: 0o600, flush: true });
    linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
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
  let result: T;
  try {
    if (existsSync(paths.recoveryLock)) throw new FactoryError("coordinator recovery is in progress", 3);
    result = action(owner);
  } catch (error) {
    // The action's failure is the one to report; a release failure is attached to it.
    try { releaseWriterLock(paths.writerLock, owner); }
    catch (releaseError) { if (error instanceof Error) error.cause ??= releaseError; }
    throw error;
  }
  releaseWriterLock(paths.writerLock, owner);
  return result;
}

function releaseWriterLock(path: string, owner: { nonce: string }): void {
  const current = readJson<{ nonce: string }>(path);
  if (!current || current.nonce !== owner.nonce) {
    throw new FactoryError("writer lock ownership changed while held", 3);
  }
  rmSync(path);
}

export function readRegistration(commonDir: string): CoordinatorRegistration | undefined {
  return readJson<CoordinatorRegistration>(coordinatorPaths(commonDir).registration);
}

export function registerCoordinator(commonDir: string, checkout: string, expectedBranch: string,
  options: { reRegister?: boolean; reconciledHead?: string; moveFrom?: string } = {}): CoordinatorRegistration {
  const paths = coordinatorPaths(commonDir);
  const initial = assertCheckout(paths.commonDir, checkout, expectedBranch);
  const canonicalCheckout = initial.checkout;
  const originUrlValue = originUrl(canonicalCheckout);
  const register = () => withWriterLock(paths.commonDir, () => {
    const live = assertCheckout(paths.commonDir, checkout, expectedBranch);
    if (live.checkout !== canonicalCheckout || live.head !== initial.head
      || (options.reconciledHead && live.head !== options.reconciledHead)) {
      throw new FactoryError("coordinator checkout or HEAD changed before registration", 3);
    }
    const existing = readRegistration(paths.commonDir);
    const slots = readOperationSlots(paths.activeOperation);
    if (slots.active || slots.handoffs.length) throw new FactoryError("cannot register while an operation is active or awaiting continuation", 3);
    const authority = originUrlValue ? readDesignatedCheckout(originUrlValue) : undefined;
    if (authority?.pendingHandover) throw new FactoryError("authority handover is pending acceptance; automatic registration is refused", 3);
    // `ledger-init` moves the coordinator to another worktree of the same repository. It names the
    // checkout it moves from, so it cannot take over a designation it did not read.
    const moving = options.moveFrom !== undefined && existing?.checkout === options.moveFrom
      && (!authority || (authority.checkout === options.moveFrom && authority.commonDir === paths.commonDir));
    if (authority && !moving && (authority.checkout !== canonicalCheckout || authority.commonDir !== paths.commonDir
      || authority.branch !== expectedBranch)) {
      throw new FactoryError(`authority is designated at ${authority.checkout}; use the two-party coordinator-release/coordinator-accept handover`, 3);
    }
    if (existing && !moving && existing.checkout !== canonicalCheckout) {
      throw new FactoryError(`coordinator already registered at ${existing.checkout}; use explicit idle handover`, 3);
    }
    if (existing && !options.reRegister) {
      throw new FactoryError("coordinator is already registered; use explicit re-registration only while idle", 3);
    }
    const checkpointPath = join(paths.stateDir, "factory-checkpoint.json");
    if (existing && options.reRegister && existsSync(checkpointPath) && options.reconciledHead !== live.head) {
      throw new FactoryError("explicit idle re-registration requires --reconciled-head equal to the inspected HEAD", 3);
    }
    inspectFactoryCheckpoint(canonicalCheckout);
    const registration: CoordinatorRegistration = {
      version: 1,
      commonDir: paths.commonDir,
      checkout: canonicalCheckout,
      branch: expectedBranch,
      ...(originUrlValue ? { originIdentity: normalizeGitOrigin(originUrlValue) } : {}),
      registeredAt: new Date().toISOString(),
      generation: authority ? authority.generation + 1 : (existing?.generation ?? 0) + 1,
      instanceId: existing?.instanceId ?? randomUUID(),
    };
    const previousRegistration = existing;
    try {
      atomicWrite(paths.registration, registration);
      if (originUrlValue) writeDesignatedCheckout(originUrlValue, {
        commonDir: paths.commonDir, checkout: canonicalCheckout, branch: expectedBranch, generation: registration.generation,
      });
      publishFactoryCheckpoint(paths.stateDir, canonicalCheckout);
    } catch (error) {
      try {
        if (originUrlValue) {
          if (authority) writeDesignatedCheckout(originUrlValue, authority);
          else rmSync(authorityProviderPaths(originUrlValue).record, { force: true });
        }
      } finally {
        if (previousRegistration) atomicWrite(paths.registration, previousRegistration);
        else rmSync(paths.registration, { force: true });
      }
      throw error;
    }
    return registration;
  });
  return originUrlValue ? withAuthorityLock(originUrlValue, () => register()) : register();
}

export function releaseCoordinatorHandover(commonDir: string, checkout: string, expectedBranch: string,
  targetCheckout: string, policyDigest: string): HandoverReceipt {
  const originValue = originUrl(checkout);
  if (!originValue) throw new FactoryError("two-party handover requires a configured Git origin", 3);
  if (!/^sha256:[a-f0-9]{64}$/.test(policyDigest)) throw new FactoryError("handover requires the effective sha256 policy digest", 3);
  return withAuthorityLock(originValue, () => {
    const paths = coordinatorPaths(commonDir);
    return withWriterLock(paths.commonDir, () => {
      const registration = assertRegisteredCoordinator(paths.commonDir, undefined, checkout, expectedBranch);
      const authority = readDesignatedCheckout(originValue);
      if (!authority || authority.pendingHandover || !sameDesignation(authority, registration)) {
        throw new FactoryError("only the active designated coordinator can release authority", 3);
      }
      const slots = readOperationSlots(paths.activeOperation);
      if (slots.active || slots.handoffs.length) {
        throw new FactoryError("coordinator handover requires an idle coordinator with no active operation", 3);
      }
      const source = assertCheckout(paths.commonDir, checkout, expectedBranch);
      const published = assertFactoryCheckpoint(paths.stateDir, source.checkout);
      if (!registration.instanceId) throw new FactoryError("coordinator must re-register before handover", 3);
      const target = identityForHandover(targetCheckout, expectedBranch);
      if (target.checkout === source.checkout || target.commonDir === paths.commonDir) {
        throw new FactoryError("handover target must be a different independent checkout", 3);
      }
      const targetOrigin = originUrl(target.checkout);
      if (!targetOrigin || normalizeGitOrigin(targetOrigin) !== authority.origin) {
        throw new FactoryError("handover target must identify the same canonical Git origin", 3);
      }
      const targetPaths = coordinatorPaths(target.commonDir);
      const targetSlots = readOperationSlots(targetPaths.activeOperation);
      if (targetSlots.active || targetSlots.handoffs.length) {
        throw new FactoryError("handover target has an active or paused coordinator operation", 3);
      }
      const targetRegistration = readRegistration(target.commonDir);
      if (targetRegistration && (targetRegistration.checkout !== target.checkout
        || targetRegistration.commonDir !== target.commonDir || targetRegistration.branch !== expectedBranch
        || targetRegistration.originIdentity !== authority.origin || !targetRegistration.instanceId)) {
        throw new FactoryError("handover target has a conflicting local coordinator registration", 3);
      }
      if (git(source.checkout, "status", "--porcelain", "--untracked-files=all")) {
        throw new FactoryError("handover requires a clean checkpoint with no tracked or untracked changes", 3);
      }
      const head = source.head;
      const base = {
        version: 1 as const,
        origin: authority.origin,
        repositoryRoot: repositoryRoot(source.checkout, head),
        sourceInstance: registration.instanceId,
        targetInstance: targetRegistration?.instanceId ?? randomUUID(),
        idle: true as const,
        publishedRevision: published.revision,
        sourceCommonDir: paths.commonDir,
        sourceCheckout: source.checkout,
        sourceBranch: expectedBranch,
        sourceGeneration: authority.generation,
        targetCommonDir: target.commonDir,
        targetCheckout: target.checkout,
        targetBranch: expectedBranch,
        targetGeneration: authority.generation + 1,
        head,
        tree: published.tree,
        ...historyBinding(source.checkout),
        policyDigest,
        nonce: randomUUID(),
      };
      const record: CommittedHandoverRecord = {
        ...base,
        checkpoint: hashReceipt(base),
        releasedAt: new Date().toISOString(),
      };
      const releaseRecordPath = `.factory-handover/${base.nonce}.json`;
      const absoluteRecordPath = join(source.checkout, releaseRecordPath);
      mkdirSync(dirname(absoluteRecordPath), { recursive: true });
      let commitCreated = false;
      let recordCreated = false;
      try {
        writeFileSync(absoluteRecordPath, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        recordCreated = true;
        git(source.checkout, "add", "--", releaseRecordPath);
        git(source.checkout, "commit", "--no-verify", "-m", "factory: release coordinator authority");
        commitCreated = true;
      } catch (error) {
        if (!commitCreated && recordCreated) {
          try { git(source.checkout, "reset", "--quiet", "--", releaseRecordPath); } catch { /* Cleanup is best effort for our nonce path only. */ }
          rmSync(absoluteRecordPath, { force: true });
        }
        throw error;
      }
      const releaseCommit = git(source.checkout, "rev-parse", "HEAD");
      const releaseParents = git(source.checkout, "show", "-s", "--format=%P", releaseCommit).split(/\s+/).filter(Boolean);
      if (releaseParents.length !== 1 || releaseParents[0] !== head) {
        throw new FactoryError("committed handover record is not a single child of the checkpoint head", 3);
      }
      const receipt: HandoverRelease = { ...record, releaseCommit, releaseRecordPath };
      try {
        writeDesignatedCheckout(originValue, {
          commonDir: paths.commonDir, checkout: source.checkout, branch: expectedBranch,
          generation: authority.generation, pendingHandover: receipt,
        });
        publishFactoryCheckpoint(paths.stateDir, source.checkout);
      } catch (error) {
        // The release commit already exists on the source branch. Name it so an operator can recover it.
        const failure = new FactoryError(`handover release commit ${releaseCommit} (${releaseRecordPath}) was created, but publishing the authority pointer or checkpoint failed; recover from that commit: ${error instanceof Error ? error.message : String(error)}`,
          error instanceof FactoryError ? error.code : 1);
        failure.cause = error;
        throw failure;
      }
      return receipt;
    });
  });
}

export function acceptCoordinatorHandover(commonDir: string, checkout: string, expectedBranch: string,
  nonce: string, checkpoint: string, policyDigest: string): CoordinatorRegistration {
  const originValue = originUrl(checkout);
  if (!originValue) throw new FactoryError("handover acceptance requires a configured Git origin", 3);
  return withAuthorityLock(originValue, () => {
    const authority = readDesignatedCheckout(originValue);
    const release = authority?.pendingHandover;
    if (!authority || !release) throw new FactoryError("there is no unused released handover to accept", 3);
    if (release.nonce !== nonce || release.checkpoint !== checkpoint) {
      throw new FactoryError("handover nonce or checkpoint does not match the pending release", 3);
    }
    if (release.origin !== authority.origin || release.sourceGeneration !== authority.generation
      || release.targetGeneration !== authority.generation + 1) {
      throw new FactoryError("handover generation or repository identity changed", 3);
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(policyDigest) || release.policyDigest !== policyDigest) {
      throw new FactoryError("handover policy digest does not match the receiving coordinator", 3);
    }
    const target = identityForHandover(checkout, expectedBranch);
    if (coordinatorPaths(commonDir).commonDir !== target.commonDir) {
      throw new FactoryError("acceptance common directory does not match the receiving checkout", 3);
    }
    if (release.targetCheckout !== target.checkout || release.targetCommonDir !== target.commonDir
      || release.targetBranch !== expectedBranch) {
      throw new FactoryError("handover was released to a different checkout, common directory, or branch", 3);
    }
    return withWriterLock(target.commonDir, () => {
    const currentTarget = identityForHandover(checkout, expectedBranch);
    if (currentTarget.checkout !== target.checkout || currentTarget.commonDir !== target.commonDir) {
      throw new FactoryError("receiving checkout changed while accepting handover", 3);
    }
    if (release.sourceCheckout !== authority.checkout || release.sourceCommonDir !== authority.commonDir
      || release.sourceBranch !== authority.branch) {
      throw new FactoryError("handover source identity no longer matches the designated authority", 3);
    }
    const targetOrigin = originUrl(target.checkout);
    if (!targetOrigin || normalizeGitOrigin(targetOrigin) !== authority.origin) {
      throw new FactoryError("receiving checkout has a conflicting Git origin identity", 3);
    }
    const { checkpoint: _checkpoint, releasedAt: _releasedAt, releaseCommit: _releaseCommit,
      releaseRecordPath: _releaseRecordPath, ...binding } = release;
    if (hashReceipt(binding) !== release.checkpoint) throw new FactoryError("handover checkpoint binding is malformed", 3);
    let sourceTree: string;
    let parent: string;
    let recordText: string;
    try {
      sourceTree = git(target.checkout, "rev-parse", `${release.head}:factory`);
      parent = git(target.checkout, "rev-parse", `${release.releaseCommit}^`);
      recordText = git(target.checkout, "show", `${release.releaseCommit}:${release.releaseRecordPath}`);
    } catch {
      throw new FactoryError("receiving checkout has not fetched the committed handover record", 3);
    }
    let committedRecord: CommittedHandoverRecord;
    try {
      committedRecord = JSON.parse(recordText) as CommittedHandoverRecord;
    } catch {
      throw new FactoryError("committed handover record is malformed", 3);
    }
    const expectedRecord: CommittedHandoverRecord = {
      version: release.version, origin: release.origin, sourceCommonDir: release.sourceCommonDir,
      repositoryRoot: release.repositoryRoot, sourceInstance: release.sourceInstance, targetInstance: release.targetInstance,
      idle: release.idle, publishedRevision: release.publishedRevision,
      sourceCheckout: release.sourceCheckout, sourceBranch: release.sourceBranch,
      sourceGeneration: release.sourceGeneration, targetCommonDir: release.targetCommonDir,
      targetCheckout: release.targetCheckout, targetBranch: release.targetBranch,
      targetGeneration: release.targetGeneration, checkpoint: release.checkpoint,
      head: release.head, tree: release.tree, policyDigest: release.policyDigest,
      historySequence: release.historySequence, historyDigest: release.historyDigest,
      historyPreviousDigest: release.historyPreviousDigest,
      nonce: release.nonce, releasedAt: release.releasedAt,
    };
    if (sourceTree !== release.tree || parent !== release.head
      || canonicalJson(committedRecord) !== canonicalJson(expectedRecord)) {
      throw new FactoryError("committed handover record does not match the released checkpoint", 3);
    }
    if (!isAncestor(target.checkout, release.releaseCommit, currentTarget.head)) {
      throw new FactoryError("receiving checkout does not contain the committed release record as an ancestor", 3);
    }
    const receiving = inspectFactoryCheckpoint(target.checkout);
    const receivingHistory = historyBinding(target.checkout);
    if (receiving.revision !== currentTarget.head || receiving.tree !== release.tree
      || repositoryRoot(target.checkout, receiving.revision) !== release.repositoryRoot
      || !isAncestor(target.checkout, release.publishedRevision, release.head)
      || git(target.checkout, "rev-parse", `${release.publishedRevision}:factory`) !== release.tree
      || receivingHistory.historySequence !== release.historySequence
      || receivingHistory.historyDigest !== release.historyDigest
      || receivingHistory.historyPreviousDigest !== release.historyPreviousDigest) {
      throw new FactoryError("receiving factory/ tree or history differs from the released checkpoint", 3);
    }
    const paths = coordinatorPaths(target.commonDir);
    const slots = readOperationSlots(paths.activeOperation);
    if (slots.active || slots.handoffs.length) throw new FactoryError("receiving checkout has an active or paused coordinator operation", 3);
    const existing = readRegistration(paths.commonDir);
    if (existing && (existing.checkout !== target.checkout || existing.branch !== expectedBranch
      || existing.commonDir !== target.commonDir || existing.originIdentity !== authority.origin
      || existing.instanceId !== release.targetInstance || existing.generation > release.targetGeneration)) {
      throw new FactoryError("receiving checkout has conflicting local coordinator registration", 3);
    }
    const registration: CoordinatorRegistration = {
      version: 1, commonDir: target.commonDir, checkout: target.checkout, branch: expectedBranch,
      originIdentity: authority.origin, registeredAt: new Date().toISOString(),
      generation: release.targetGeneration, instanceId: release.targetInstance,
    };
    atomicWrite(paths.registration, registration);
    publishFactoryCheckpoint(paths.stateDir, target.checkout);
    writeDesignatedCheckout(originValue, {
      commonDir: target.commonDir, checkout: target.checkout, branch: expectedBranch,
      generation: release.targetGeneration, consumedHandover: { nonce: release.nonce, checkpoint: release.checkpoint },
    });
    assertAuthorityDesignation(registration);
    return registration;
    });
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
    if (error instanceof FactoryError && /authority was released|not the designated authority|authority is designated|repository origin (?:was removed|changed)/.test(error.message)) throw error;
    if (error instanceof FactoryError && !/^expected branch |does not belong to this Git common directory|worktree list|is not canonical|writes must run there|^registered coordinator is on /.test(error.message)) throw error;
    throw new FactoryError(`registered coordinator moved, changed branch, or left Git's worktree list; explicit idle re-registration required (${(error as Error).message})`, 3);
  }
  return registration;
}

function readOperationSlots(path: string): OperationSlots {
  const stored = readJson<ActiveOperation | OperationSlots>(path);
  if (stored === undefined) return { version: 2, handoffs: [] };
  if (stored?.version === 1 && stored.state === "active") return { version: 2, active: stored, handoffs: [] };
  if (stored?.version === 1 && stored.state === "handoff") return { version: 2, handoffs: [stored] };
  if (stored?.version !== 2 || !Array.isArray(stored.handoffs) || stored.handoffs.some((item) => item?.state !== "handoff")
    || (stored.active !== undefined && stored.active?.state !== "active")) {
    throw new FactoryError(`coordinator operation slots are malformed: ${path}`, 3);
  }
  return stored;
}

function writeOperationSlots(path: string, slots: OperationSlots): void {
  if (slots.handoffs.length) atomicWrite(path, slots);
  else if (slots.active) atomicWrite(path, slots.active);
  else rmSync(path, { force: true });
}

export function readOperationStatus(commonDir: string): { active?: ActiveOperation; handoffs: ActiveOperation[] } {
  return readOperationSlots(coordinatorPaths(commonDir).activeOperation);
}

export function readActiveOperation(commonDir: string): ActiveOperation | undefined {
  return readOperationStatus(commonDir).active;
}

export function reserveOperation(commonDir: string, expectedRevision: string, fence: CoordinatorFence = {}): ActiveOperation {
  const paths = coordinatorPaths(commonDir);
  return withWriterLock(paths.commonDir, () => {
    const registration = assertRegisteredCoordinator(paths.commonDir, expectedRevision, fence.checkout, fence.expectedBranch);
    const slots = readOperationSlots(paths.activeOperation);
    const existing = slots.active;
    if (existing) throw new FactoryError(`coordinator busy with operation ${existing.operationId}`, 3);
    if (slots.handoffs.length) {
      throw new FactoryError(`coordinator has an operation awaiting continuation: ${slots.handoffs.map((handoff) => handoff.operationId).join(", ")}`, 3);
    }
    verifyFactoryCheckpoint(paths.commonDir, registration.checkout);
    const owner = identity(fence.ownerPid);
    const operation: ActiveOperation = {
      version: 1, operationId: randomUUID(), generation: 1, expectedRevision,
      ownerPid: owner.pid, ownerStart: owner.start, ownerBootId: owner.bootId, childProcesses: [],
      state: "active", cancelRequested: false, createdAt: new Date().toISOString(),
    };
    writeOperationSlots(paths.activeOperation, { ...slots, active: operation });
    return operation;
  });
}

export function handoffOperation(commonDir: string, operationId: string, generation: number, expectedRevision: string,
  fence: CoordinatorFence = {}): ActiveOperation {
  return updateOperation(commonDir, operationId, generation, expectedRevision, (current) => {
    assertProcessesQuiescent(current.childProcesses, "cannot hand off while workers are alive or their state is uncertain");
    assertTaggedProcessesQuiescent(current);
    return { ...current, state: "handoff", childProcesses: [] };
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

function assertTaggedProcessesQuiescent(operation: ActiveOperation): void {
  const uid = process.getuid?.();
  if (uid === undefined) throw new FactoryError("cannot verify tagged operation processes on this host", 3);
  if (!/^[a-f0-9-]{36}$/.test(operation.ownerBootId) || !/^\d+$/.test(operation.ownerStart)) {
    throw new FactoryError("cannot verify tagged processes without the original owner identity", 3);
  }
  if (operation.ownerBootId !== bootIdentity()) return;
  const tag = `FACTORY_OPERATION_ID=${operation.operationId}`;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const path = `/proc/${entry}`;
    try {
      if (statSync(path).uid !== uid) continue;
      const stat = readFileSync(`${path}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") continue;
      if (!/^\d+$/.test(fields[19] ?? "")) throw new FactoryError(`invalid identity for pid ${entry}`, 3);
      if (BigInt(fields[19]!) < BigInt(operation.ownerStart)) continue;
      const start = fields[19]!;
      if (readTaggedEnviron(path, { pid: Number(entry), start, bootId: operation.ownerBootId }).includes(tag)) {
        throw new FactoryError(`operation child cannot be proven quiescent: tagged pid ${entry} is alive`, 3);
      }
    } catch (error) {
      if (error instanceof FactoryError) throw error;
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      if (!["ENOENT", "ESRCH"].includes(code)) {
        throw new FactoryError(`operation child liveness cannot be verified for pid ${entry} (${processName(path)}: ${code})`, 3);
      }
    }
  }
}

// An unrelated process caught between fork and exec (or a setuid exec) can deny /proc/<pid>/environ with EACCES
// for a short window. Retry with backoff (about 0.6 s in total) and treat the denial as resolved once that exact
// process identity is dead. A live process that keeps denying access stays unverifiable and the caller fails closed.
function readTaggedEnviron(path: string, target: ProcessIdentity): string[] {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return readFileSync(`${path}/environ`, "utf8").split("\0");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
      if (processIdentityState(target) === "dead") return [];
      if (attempt >= 6) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
    }
  }
}

function processName(path: string): string {
  try {
    return readFileSync(`${path}/comm`, "utf8").trim();
  } catch {
    return "unknown";
  }
}

export function verifyOperationOwner(operation: ActiveOperation): void {
  if (![process.pid, process.ppid].includes(operation.ownerPid)
    || processIdentityState({ pid: operation.ownerPid, start: operation.ownerStart, bootId: operation.ownerBootId }) !== "alive") {
    throw new FactoryError("only the live operation supervisor or its direct child can continue the operation", 3);
  }
}

export function requestCancellation(commonDir: string, operationId: string, generation: number,
  expectedRevision: string, fence: CoordinatorFence = {}): ActiveOperation {
  return updateOperation(commonDir, operationId, generation, expectedRevision,
    (current) => ({ ...current, cancelRequested: true }), fence)!;
}

export function resumeOperation(commonDir: string, operationId: string, generation: number, expectedRevision: string,
  checkout: string, expectedBranch?: string, ownerPid?: number): ActiveOperation {
  const canonical = canonicalCheckout(checkout);
  return updateOperation(commonDir, operationId, generation, expectedRevision, (current) => {
    if (current.state !== "handoff") throw new FactoryError("operation is not at a durable human handoff", 3);
    const owner = identity(ownerPid);
    return { ...current, generation: current.generation + 1, ownerPid: owner.pid, ownerStart: owner.start,
      ownerBootId: owner.bootId, state: "active" };
  }, { checkout: canonical, expectedBranch })!;
}

export function updateOperation(commonDir: string, operationId: string, generation: number,
  expectedRevision: string, update: (current: ActiveOperation) => ActiveOperation | undefined,
  fence: CoordinatorFence = {}): ActiveOperation | undefined {
  const paths = coordinatorPaths(commonDir);
  return withWriterLock(paths.commonDir, () => {
    const headRevision = fence.headRevision ?? expectedRevision;
    const registration = assertRegisteredCoordinator(paths.commonDir, headRevision, fence.checkout, fence.expectedBranch);
    verifyFactoryCheckpoint(paths.commonDir, registration.checkout);
    const slots = readOperationSlots(paths.activeOperation);
    if (slots.active && slots.active.operationId !== operationId) {
      throw new FactoryError(`coordinator busy with operation ${slots.active.operationId}`, 3);
    }
    const current = slots.active ?? slots.handoffs.find((handoff) => handoff.operationId === operationId);
    if (!current || current.operationId !== operationId || current.generation !== generation || current.expectedRevision !== expectedRevision) {
      throw new FactoryError("stale operation completion: operation ID, generation, or expected revision changed", 3);
    }
    if (fence.requireOwner) verifyOperationOwner(current);
    const next = update(current);
    if (next) {
      if (next.operationId !== current.operationId || next.generation < current.generation
        || next.expectedRevision !== headRevision) {
        throw new FactoryError("operation update does not match its fenced coordinator revision", 3);
      }
    } else {
      if (current.expectedRevision !== headRevision) {
        throw new FactoryError("cannot finish an operation after the coordinator revision changed", 3);
      }
      assertProcessesQuiescent(current.childProcesses, "cannot finish while workers are alive or their state is uncertain");
      assertTaggedProcessesQuiescent(current);
    }
    const handoffs = slots.handoffs.filter((handoff) => handoff.operationId !== operationId);
    if (next?.state === "handoff") handoffs.push(next);
    writeOperationSlots(paths.activeOperation, { version: 2, active: next?.state === "active" ? next : undefined, handoffs });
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
  const slots = readOperationSlots(paths.activeOperation);
  const current = slots.active;
  if (!current || current.operationId !== operationId || current.generation !== generation
    || current.expectedRevision !== previousRevision) {
    throw new FactoryError("active operation changed during a guarded write", 3);
  }
  const updated = { ...current, expectedRevision: nextRevision };
  writeOperationSlots(paths.activeOperation, { ...slots, active: updated });
  return updated;
}

function acquireRecoveryLock(path: string, depth = 0): { owner: WriterLockOwner; reaped: boolean } {
  try {
    return { owner: lockOwner(path), reaped: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const previous = readJson<WriterLockOwner>(path);
  if (!previous || !/^[a-f0-9-]{36}$/.test(previous.nonce) || depth >= 16) {
    throw new FactoryError("recovery lock identity changed or cannot be verified; retry after inspection", 3);
  }
  const state = processIdentityState(previous);
  if (state !== "dead") throw new FactoryError(`recovery lock owner is ${state}; recovery refused`, 3);
  const claimPath = join(dirname(path), `.reap-${previous.nonce}`);
  const { owner: claim } = acquireRecoveryLock(claimPath, depth + 1);
  try {
    if (readJson<WriterLockOwner>(path)?.nonce !== previous.nonce) {
      throw new FactoryError("recovery lock changed during dead-owner recovery", 3);
    }
    rmSync(path);
    try {
      return { owner: lockOwner(path), reaped: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FactoryError("coordinator recovery is in progress", 3);
      throw error;
    }
  } finally {
    if (readJson<WriterLockOwner>(claimPath)?.nonce === claim.nonce) rmSync(claimPath);
  }
}

export function recoverOperation(commonDir: string, fence: CoordinatorFence = {}): void {
  const paths = coordinatorPaths(commonDir);
  const { owner: recovery, reaped } = acquireRecoveryLock(paths.recoveryLock);
  try {
    const previousWriter = readJson<WriterLockOwner>(paths.writerLock);
    if (previousWriter) {
      const state = processIdentityState(previousWriter);
      if (state !== "dead") throw new FactoryError(`writer lock owner is ${state}; recovery refused`, 3);
      rmSync(paths.writerLock);
    }
    const writerLock = lockOwner(paths.writerLock);
    try {
      const writer = readJson<WriterLockOwner>(paths.writerLock);
      if (!writer || writer.nonce !== writerLock.nonce) throw new FactoryError("recovery writer lock ownership changed", 3);
      const slots = readOperationSlots(paths.activeOperation);
      const active = slots.active;
      const registration = assertRegisteredCoordinator(paths.commonDir, active?.expectedRevision ?? fence.headRevision,
        fence.checkout, fence.expectedBranch);
      verifyFactoryCheckpoint(paths.commonDir, registration.checkout);
      if (active) {
        const ownerState = processIdentityState({ pid: active.ownerPid, start: active.ownerStart, bootId: active.ownerBootId });
        if (ownerState !== "dead") throw new FactoryError(`active operation owner is ${ownerState}; recovery refused`, 3);
        assertProcessesQuiescent(active.childProcesses, "active operation child cannot be proven quiescent");
        assertTaggedProcessesQuiescent(active);
        writeOperationSlots(paths.activeOperation, { ...slots, active: undefined });
      } else if (!previousWriter && !reaped) {
        throw new FactoryError("no recoverable coordinator operation or lock", 3);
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
