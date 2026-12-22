import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fchmodSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { FactoryError } from "./factory-error.ts";

declare const gitOriginIdentityBrand: unique symbol;

/** Canonical host/path identity shared by HTTPS, SSH URLs and scp-style remotes. */
export type GitOriginIdentity = string & { readonly [gitOriginIdentityBrand]: true };

/** The only persistent authority data: a pointer to the designated local checkout. */
export interface DesignatedCheckout {
  version: 1;
  origin: GitOriginIdentity;
  commonDir: string;
  checkout: string;
  branch: string;
  generation: number;
  pendingHandover?: HandoverRelease;
  consumedHandover?: { nonce: string; checkpoint: string };
}

/** One-use, two-party authority transfer; this is a receipt, not a signature. */
export interface HandoverRelease {
  version: 1;
  origin: GitOriginIdentity;
  repositoryRoot: string;
  sourceInstance: string;
  targetInstance: string;
  idle: true;
  publishedRevision: string;
  sourceCommonDir: string;
  sourceCheckout: string;
  sourceBranch: string;
  sourceGeneration: number;
  targetCommonDir: string;
  targetCheckout: string;
  targetBranch: string;
  targetGeneration: number;
  checkpoint: string;
  head: string;
  tree: string;
  historySequence: number | null;
  historyDigest: string | null;
  historyPreviousDigest: string | null;
  policyDigest: string;
  nonce: string;
  releasedAt: string;
  releaseCommit: string;
  releaseRecordPath: string;
}

export interface DesignatedCheckoutInput {
  commonDir: string;
  checkout: string;
  branch: string;
  generation: number;
  pendingHandover?: HandoverRelease;
  consumedHandover?: { nonce: string; checkpoint: string };
}

/** Owner token persisted in the exclusive lock file and checked before release. */
export interface AuthorityLockOwner {
  pid: number;
  processStart: string;
  bootId: string;
  nonce: string;
}

export interface AuthorityProviderPaths {
  directory: string;
  record: string;
  lock: string;
}

function fail(message: string): never {
  throw new FactoryError(message, 3);
}

function normalizedHost(host: string): string {
  let parsed: URL;
  try {
    parsed = new URL(`ssh://${host}/`);
  } catch {
    return fail("Git origin has an invalid host");
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return fail("Git origin has an invalid host");
  }
  const hostname = parsed.hostname.toLowerCase();
  return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
}

function normalizedPath(rawPath: string): string {
  const parts = rawPath.split("/").filter(Boolean).map((part) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return fail("Git origin has an invalid repository path");
    }
    if (decoded === "." || decoded === ".." || /[/\\\0]/.test(decoded)) {
      return fail("Git origin has an invalid repository path");
    }
    return decoded.normalize("NFC");
  });
  if (parts.length === 0) return fail("Git origin is missing its repository path");
  const last = parts[parts.length - 1]!;
  if (/\.git$/i.test(last)) parts[parts.length - 1] = last.slice(0, -4);
  if (!parts[parts.length - 1]) return fail("Git origin is missing its repository path");
  return parts.join("/");
}

function identity(host: string, path: string): GitOriginIdentity {
  return `${host}/${path}` as GitOriginIdentity;
}

/**
 * Normalize a network Git origin. Credentials and URL scheme are excluded;
 * host case, DNS trailing dots, repeated/trailing path separators, Unicode
 * composition and a final `.git` suffix are canonicalized. Path case is kept
 * because Git servers may distinguish case-sensitive repository paths.
 */
export function normalizeGitOrigin(origin: string): GitOriginIdentity {
  const value = origin.trim();
  if (!value) return fail("Git origin is required; checkout paths are not authority keys");

  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return fail("Git origin is invalid");
    }
    const protocol = url.protocol.toLowerCase();
    if (protocol !== "https:" && protocol !== "ssh:") return fail("Git origin must use HTTPS, SSH, or scp syntax");
    if (!url.hostname || url.search || url.hash) return fail("Git origin is missing a valid repository path");
    const host = normalizedHost(url.hostname);
    const defaultPort = (protocol === "https:" && url.port === "443") || (protocol === "ssh:" && url.port === "22");
    const authority = `${host}${url.port && !defaultPort ? `:${url.port}` : ""}`;
    return identity(authority, normalizedPath(url.pathname));
  }

  const match = /^(?:([^@/]+)@)?(\[[^\]]+\]|[^/:?#]+):(.+)$/u.exec(value);
  if (!match) return fail("Git origin must use HTTPS, SSH, or scp syntax");
  const [, , rawHost, rawPath] = match;
  if (!rawHost || !rawPath) return fail("Git origin is missing a valid repository path");
  return identity(normalizedHost(rawHost), normalizedPath(rawPath));
}

function stateRoot(): string {
  const home = userInfo().homedir;
  if (!isAbsolute(home)) return fail("could not resolve an absolute home directory for authority state");
  return join(home, ".local", "state");
}

/** Paths are origin-hashed so remote text can never become a filesystem path. */
export function authorityProviderPaths(origin: string): AuthorityProviderPaths {
  const normalized = normalizeGitOrigin(origin);
  return authorityProviderPathsForIdentity(normalized);
}

function authorityProviderPathsForIdentity(normalized: GitOriginIdentity): AuthorityProviderPaths {
  const key = createHash("sha256").update(normalized).digest("hex");
  const directory = join(stateRoot(), "ai-software-factory", "authority");
  return {
    directory,
    record: join(directory, `${key}.json`),
    lock: join(directory, `${key}.lock`),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validDesignatedCheckout(value: unknown, origin: GitOriginIdentity): value is DesignatedCheckout {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value).sort().join(",");
  if (!["branch,checkout,commonDir,generation,origin,version", "branch,checkout,commonDir,consumedHandover,generation,origin,version",
    "branch,checkout,commonDir,generation,origin,pendingHandover,version"].includes(keys)) return false;
  const validConsumed = value.consumedHandover === undefined || (isRecord(value.consumedHandover)
    && Object.keys(value.consumedHandover).sort().join(",") === "checkpoint,nonce"
    && typeof value.consumedHandover.nonce === "string" && value.consumedHandover.nonce.length > 0
    && /^sha256:[a-f0-9]{64}$/.test(String(value.consumedHandover.checkpoint)));
  const validPending = value.pendingHandover === undefined || validHandoverRelease(value.pendingHandover, origin);
  return validConsumed && validPending && !(value.consumedHandover && value.pendingHandover)
    && value.version === 1 && value.origin === origin
    && typeof value.commonDir === "string" && isAbsolute(value.commonDir) && resolve(value.commonDir) === value.commonDir
    && typeof value.checkout === "string" && isAbsolute(value.checkout) && resolve(value.checkout) === value.checkout
    && typeof value.branch === "string" && value.branch.length > 0 && !/[\0\r\n]/.test(value.branch)
    && Number.isSafeInteger(value.generation) && (value.generation as number) > 0;
}

function validHandoverRelease(value: unknown, origin: GitOriginIdentity): value is HandoverRelease {
  if (!isRecord(value) || Object.keys(value).sort().join(",") !==
    "checkpoint,head,historyDigest,historyPreviousDigest,historySequence,idle,nonce,origin,policyDigest,publishedRevision,releaseCommit,releaseRecordPath,releasedAt,repositoryRoot,sourceBranch,sourceCheckout,sourceCommonDir,sourceGeneration,sourceInstance,targetBranch,targetCheckout,targetCommonDir,targetGeneration,targetInstance,tree,version") return false;
  const absolute = (path: unknown) => typeof path === "string" && isAbsolute(path) && resolve(path) === path;
  return value.version === 1 && value.origin === origin
    && value.idle === true && /^[a-f0-9]{40,64}$/.test(String(value.repositoryRoot))
    && /^[a-f0-9]{40,64}$/.test(String(value.publishedRevision))
    && typeof value.sourceInstance === "string" && /^[a-f0-9-]{36}$/.test(value.sourceInstance)
    && typeof value.targetInstance === "string" && /^[a-f0-9-]{36}$/.test(value.targetInstance)
    && value.sourceInstance !== value.targetInstance
    && absolute(value.sourceCommonDir) && absolute(value.sourceCheckout)
    && absolute(value.targetCommonDir) && absolute(value.targetCheckout)
    && typeof value.sourceBranch === "string" && value.sourceBranch.length > 0
    && typeof value.targetBranch === "string" && value.targetBranch.length > 0
    && Number.isSafeInteger(value.sourceGeneration) && (value.sourceGeneration as number) > 0
    && Number.isSafeInteger(value.targetGeneration) && value.targetGeneration === (value.sourceGeneration as number) + 1
    && /^sha256:[a-f0-9]{64}$/.test(String(value.checkpoint))
    && /^[a-f0-9]{40,64}$/.test(String(value.head)) && /^[a-f0-9]{40,64}$/.test(String(value.tree))
    && (value.historySequence === null || (typeof value.historySequence === "number" && Number.isSafeInteger(value.historySequence) && value.historySequence >= 0))
    && (value.historyDigest === null || /^sha256:[a-f0-9]{64}$/.test(String(value.historyDigest)))
    && (value.historyPreviousDigest === null || /^sha256:[a-f0-9]{64}$/.test(String(value.historyPreviousDigest)))
    && ((value.historySequence === null && value.historyDigest === null && value.historyPreviousDigest === null)
      || (value.historySequence !== null && value.historyDigest !== null))
    && /^sha256:[a-f0-9]{64}$/.test(String(value.policyDigest))
    && typeof value.nonce === "string" && /^[a-f0-9-]{32,36}$/i.test(value.nonce)
    && typeof value.releasedAt === "string" && !Number.isNaN(Date.parse(value.releasedAt))
    && /^[a-f0-9]{40,64}$/.test(String(value.releaseCommit))
    && value.releaseRecordPath === `.factory-handover/${value.nonce}.json`;
}

/** Read the pointer for an explicit network origin; missing records are undefined. */
export function readDesignatedCheckout(origin: string): DesignatedCheckout | undefined {
  const normalized = normalizeGitOrigin(origin);
  return readDesignatedCheckoutIdentity(normalized);
}

export function readDesignatedCheckoutIdentity(identityValue: string): DesignatedCheckout | undefined {
  // The identity was normalized when it was written; compare it verbatim rather than re-parsing it as a URL.
  if (!identityValue) return fail("normalized Git origin identity is malformed");
  const normalized = identityValue as GitOriginIdentity;
  const { record } = authorityProviderPathsForIdentity(normalized);
  if (!existsSync(record)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(record, "utf8")) as unknown;
  } catch {
    return fail(`authority record is unreadable or malformed: ${record}`);
  }
  if (!validDesignatedCheckout(value, normalized)) return fail(`authority record has an invalid or conflicting identity: ${record}`);
  return value;
}

function cleanAbsolutePath(value: string, field: string): string {
  if (!value || !isAbsolute(value)) return fail(`${field} must be an absolute path`);
  return resolve(value);
}

/**
 * Atomically replace the routing pointer. Call this under withAuthorityLock
 * while checking/updating the local coordinator registration and generation.
 */
export function writeDesignatedCheckout(origin: string, input: DesignatedCheckoutInput): DesignatedCheckout {
  const normalized = normalizeGitOrigin(origin);
  if (!input || typeof input !== "object") return fail("designated checkout input is required");
  const value: DesignatedCheckout = {
    version: 1,
    origin: normalized,
    commonDir: cleanAbsolutePath(input.commonDir, "commonDir"),
    checkout: cleanAbsolutePath(input.checkout, "checkout"),
    branch: input.branch,
    generation: input.generation,
    ...(input.pendingHandover ? { pendingHandover: input.pendingHandover } : {}),
    ...(input.consumedHandover ? { consumedHandover: input.consumedHandover } : {}),
  };
  if (!validDesignatedCheckout(value, normalized)) return fail("designated checkout pointer is invalid");

  const { directory, record } = authorityProviderPaths(origin);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${record}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, record);
    const directoryFd = openSync(directory, "r");
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* Preserve the original write failure. */ }
    }
    try { unlinkSync(temporary); } catch { /* The rename may already have consumed it. */ }
    throw error;
  }
  return value;
}

function linuxProcessStart(): string {
  if (process.platform !== "linux") return fail("authority locking requires Linux process identity from /proc");
  let stat: string;
  try {
    stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  } catch {
    return fail(`cannot read Linux process identity for PID ${process.pid}`);
  }
  // The comm field is parenthesized and may itself contain spaces or `)`.
  const close = stat.lastIndexOf(")");
  const fields = close < 0 ? [] : stat.slice(close + 1).trim().split(/\s+/);
  const start = fields[19]; // Field 22 (starttime), with field 3 at index zero.
  if (!start || !/^\d+$/.test(start)) return fail(`cannot parse Linux process start time for PID ${process.pid}`);
  return start;
}

function readLockOwner(path: string): AuthorityLockOwner | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(value) || Object.keys(value).sort().join(",") !== "bootId,nonce,pid,processStart"
      || !Number.isSafeInteger(value.pid) || typeof value.processStart !== "string"
      || !/^\d+$/.test(value.processStart) || !/^[a-f0-9-]{36}$/.test(String(value.bootId))
      || typeof value.nonce !== "string" || !/^[a-f0-9-]{36}$/.test(value.nonce)) return undefined;
    return value as unknown as AuthorityLockOwner;
  } catch {
    return undefined;
  }
}

function sameOwner(left: AuthorityLockOwner | undefined, right: AuthorityLockOwner): boolean {
  return left?.pid === right.pid && left.processStart === right.processStart
    && left.bootId === right.bootId && left.nonce === right.nonce;
}

function currentBootId(): string {
  let value: string;
  try {
    value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return fail("cannot verify the host boot identity for authority locking");
  }
  if (!/^[a-f0-9-]{36}$/.test(value)) return fail("cannot verify the host boot identity for authority locking");
  return value;
}

function processState(owner: AuthorityLockOwner): "alive" | "dead" | "unknown" {
  if (owner.bootId !== currentBootId()) return "dead";
  try {
    const stat = readFileSync(`/proc/${owner.pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const fields = close < 0 ? [] : stat.slice(close + 1).trim().split(/\s+/);
    const start = fields[19];
    if (!start || !/^\d+$/.test(start)) return "unknown";
    return start === owner.processStart && fields[0] !== "Z" && fields[0] !== "X" ? "alive" : "dead";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return "dead";
    try {
      process.kill(owner.pid, 0);
      return "unknown";
    } catch (probe) {
      return (probe as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
    }
  }
}

function makeLockOwner(): AuthorityLockOwner {
  return { pid: process.pid, processStart: linuxProcessStart(), bootId: currentBootId(), nonce: randomUUID() };
}

function publishLock(path: string, owner: AuthorityLockOwner): void {
  const temporary = join(dirname(path), `.${basename(path)}-${owner.nonce}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(owner)}\n`, { flag: "wx", mode: 0o600, flush: true });
    linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function acquireLock(path: string, depth = 0): AuthorityLockOwner {
  const owner = makeLockOwner();
  try {
    publishLock(path, owner);
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const previous = readLockOwner(path);
  if (!previous || depth >= 16) return fail(`authority lock identity cannot be verified; inspect ${path}`);
  const state = processState(previous);
  if (state !== "dead") return fail(`authority lock owner is ${state}; inspect ${path}`);
  const claimPath = join(dirname(path), `.${basename(path)}-reap-${previous.nonce}`);
  const claim = acquireLock(claimPath, depth + 1);
  try {
    if (!sameOwner(readLockOwner(path), previous)) return fail(`authority lock changed during dead-owner recovery: ${path}`);
    unlinkSync(path);
    try {
      publishLock(path, owner);
      return owner;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail(`authority lock recovery raced with another writer: ${path}`);
      throw error;
    }
  } finally {
    if (sameOwner(readLockOwner(claimPath), claim)) unlinkSync(claimPath);
  }
}

/**
 * Run a synchronous critical section under an exclusive host-local lock.
 * Existing locks, including stale or malformed ones, are never taken over;
 * inspect the reported lock location for manual recovery.
 */
export function withAuthorityLock<T>(origin: string, action: (owner: AuthorityLockOwner) => T): T {
  const { directory, lock } = authorityProviderPaths(origin);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const owner = acquireLock(lock);

  let result: T;
  try {
    result = action(owner);
    if (result !== null && typeof result === "object" && "then" in result) {
      fail(`authority lock callback must be synchronous: ${lock}`);
    }
  } catch (error) {
    // The action's failure is the one to report; a release failure is attached to it.
    try { releaseAuthorityLock(lock, owner); }
    catch (releaseError) { if (error instanceof Error) error.cause ??= releaseError; }
    throw error;
  }
  releaseAuthorityLock(lock, owner);
  return result;
}

function releaseAuthorityLock(lock: string, owner: AuthorityLockOwner): void {
  if (!sameOwner(readLockOwner(lock), owner)) {
    fail(`authority lock ownership changed; refusing to remove it: ${lock}`);
  }
  try {
    unlinkSync(lock);
  } catch (error) {
    fail(`could not release authority lock at ${lock}: ${String(error)}`);
  }
}
