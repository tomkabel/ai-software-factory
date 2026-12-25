import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { designatedCheckoutFor, primaryWorktree, readRegistration } from "./coordinator.ts";
import { FactoryError, gitEnv } from "./factory-error.ts";

export { FactoryError, gitEnv };

const commandKeys = ["setup", "check", "e2e", "screenshot"] as const;
const stationKeys = ["spec-writer", "builder", "evaluator", "approver"] as const;
type Model = "haiku" | "sonnet" | "opus";
type Models = Record<typeof stationKeys[number], Model>;

export interface Policy {
  defaultBranch: string;
  maxParallel: number;
  maxRounds: number;
  maxDiffLines: number;
  maxTestDiffLines?: number;
  commands: { setup: string; check: string; e2e: string; screenshot: string | null };
  editChecks: Record<string, string>;
  alwaysEscalate: string[];
  migrations: { path: string; destructive: string } | null;
  models: Models;
  supervisedCanary: { enabled: true; maxBudgetUsd: number; stopAt: "approved" } | null;
  /** ADR 007. Absent from the digest when unset, so existing policies keep their digest. */
  pullRequests?: { remote: string; branchPrefix: string };
  /** ADR 010. The branch that holds the factory's records. Absent from the digest when unset. */
  ledger?: { branch: string };
}

function readGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...gitEnv, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
  });
}

function checkout(directory: string): { root: string; common: string } {
  const root = realpathSync(readGit(directory, "rev-parse", "--show-toplevel").replace(/\n$/, ""));
  const common = realpathSync(readGit(root, "rev-parse", "--path-format=absolute", "--git-common-dir").replace(/\n$/, ""));
  return { root, common };
}

function hasLocalOrigin(root: string): boolean {
  try {
    const origin = readGit(root, "config", "--get", "remote.origin.url").trim();
    return isAbsolute(origin) || /^(?:\.\.?\/|file:\/\/)/.test(origin)
      || Boolean(origin && !origin.includes(":"));
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

export function resolveContext(options: { root?: string; file?: string; cwd?: string; allowUnregistered?: boolean;
  handoverAcceptance?: boolean } = {}) {
  const cwd = options.cwd ?? process.cwd();
  const configured = [options.root, process.env.FACTORY_ROOT].filter((root): root is string => root !== undefined)
    .map((root) => {
      if (!root.trim()) throw new FactoryError("checkout root must not be empty", 2);
      return checkout(resolve(cwd, root));
    });
  const file = options.file === undefined ? undefined : realpathSync(resolve(cwd, options.file));
  const edited = file === undefined ? undefined : checkout(dirname(file));
  let ambient: ReturnType<typeof checkout> | undefined;
  try {
    ambient = checkout(cwd);
  } catch (error) {
    if (!configured[0] && !edited) throw error;
  }
  const selected = configured[0] ?? edited ?? ambient;
  if (!selected) throw new FactoryError("could not resolve a checkout");
  for (const hint of [...configured, ...(edited ? [edited] : [])]) {
    if (selected.root !== hint.root) {
      throw new FactoryError(`conflicting checkout roots: ${selected.root} and ${hint.root}`, 3);
    }
  }
  if (ambient && selected.common !== ambient.common) {
    throw new FactoryError(`conflicting repositories: ${selected.root} and cwd ${ambient.root}`, 3);
  }
  const localRegistration = readRegistration(selected.common);
  const authority = options.handoverAcceptance || (!localRegistration && hasLocalOrigin(selected.root))
    ? undefined : designatedCheckoutFor(selected.root);
  const source = authority ? checkout(authority.checkout) : selected;
  if (authority && (source.root !== authority.checkout || source.common !== authority.commonDir)) {
    throw new FactoryError("designated authority checkout changed during context resolution", 3);
  }
  const registration = readRegistration(source.common);
  if (!registration && !options.allowUnregistered) {
    throw new FactoryError(`coordinator is not registered; explicitly register the designated checkout under ${source.common}`, 3);
  }
  if (authority && (!registration || registration.commonDir !== authority.commonDir
    || registration.checkout !== authority.checkout || registration.branch !== authority.branch
    || registration.generation !== authority.generation)) {
    throw new FactoryError(`missing or conflicting registration at designated authority ${authority.checkout}`, 3);
  }
  const coordinator = registration ? checkout(registration.checkout) : source;
  if (coordinator.common !== source.common) throw new FactoryError("registered coordinator has a different Git identity", 3);
  return {
    checkoutRoot: selected.root,
    cwdRoot: ambient?.root,
    coordinatorRoot: coordinator.root,
    // A ledger branch (ADR 010) holds records only; policy and code are in the main checkout.
    codeRoot: existsSync(join(coordinator.root, "factory/config.json")) ? coordinator.root : primaryWorktree(coordinator.common),
    commonDir: coordinator.common,
    authority,
    registration,
    sourceRevision: readGit(coordinator.root, "rev-parse", "HEAD").trim(),
    editedPath: file === undefined ? undefined : relative(selected.root, file),
  };
}

function record(value: unknown, label: string, keys?: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new FactoryError(`${label} must be an object`);
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (keys && !keys.includes(key)) throw new FactoryError(`${label}.${key} is not supported`);
  }
  return fields;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new FactoryError(`${label} must be a non-empty single-line string`);
  }
  return value;
}

function limit(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new FactoryError(`${label} must be a positive integer`);
  }
  return value;
}

function repoPath(value: unknown, label: string): string {
  const path = text(value, label);
  if (path.includes("\\") || path.replace(/\/$/, "").split("/").some((part) => !part || part === "." || part === "..")) {
    throw new FactoryError(`${label} must be a relative repository path`);
  }
  return path;
}

function readConfig(root: string, path: string): unknown {
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new FactoryError(`${path} must be a regular file in ${root}`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new FactoryError(`cannot read ${path}: ${(error as Error).message}`);
  }
}

function agentModels(root: string, value: unknown): Models {
  const configured = value === undefined ? {} : record(value, "models", stationKeys);
  const coordinatorAgents = join(root, "plugins/factory/agents");
  const source = existsSync(coordinatorAgents) ? coordinatorAgents : new URL("../agents/", import.meta.url);
  const entries = stationKeys.map((station) => {
    const file = typeof source === "string" ? join(source, `${station}.md`) : new URL(`${station}.md`, source);
    const agent = readFileSync(file, "utf8").split(/^---\r?$/m)[1];
    const model = /^model:[ \t]*(haiku|sonnet|opus)[ \t]*\r?$/m.exec(agent ?? "")?.[1];
    if (!model) throw new FactoryError(`installed ${station} has no supported model tier`);
    if (Object.hasOwn(configured, station) && configured[station] !== model) {
      throw new FactoryError(`models.${station} must match the installed agent (${model})`);
    }
    return [station, model];
  });
  return Object.fromEntries(entries) as Models;
}

function command(value: unknown, key: typeof commandKeys[number], source: string, warnings: string[]): string | null {
  const label = `${source}.commands.${key}`;
  if (key !== "screenshot") return text(value, label);
  if (value === "true") {
    warnings.push(`${label}: legacy "true" disables screenshots; use null instead`);
    return null;
  }
  if (value === null) return null;
  const screenshot = text(value, label);
  if (!screenshot.includes("{out}")) throw new FactoryError(`${label} must contain {out}, or be null`);
  return screenshot;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
}

export function loadPolicy(root: string, expected?: string) {
  const warnings: string[] = [];
  const path = join(root, "factory/config.json");
  if (!existsSync(path)) throw new FactoryError(`${path} not found. Run /factory:init in the coordinator checkout first.`);
  const fields = record(readConfig(root, path), "config", [
    "defaultBranch", "maxParallel", "maxRounds", "maxDiffLines", "maxTestDiffLines", "commands", "editChecks", "alwaysEscalate", "migrations", "models", "supervisedCanary",
    "pullRequests", "ledger",
  ]);
  const defaultBranch = text(fields.defaultBranch, "defaultBranch");
  try {
    readGit(root, "check-ref-format", "--branch", defaultBranch);
  } catch {
    throw new FactoryError("defaultBranch must be a valid Git branch name");
  }
  if (defaultBranch.startsWith("@{")) throw new FactoryError("defaultBranch must be a literal Git branch name");
  const base = record(fields.commands, "commands", commandKeys);
  const overridePath = join(root, "factory/config.local.json");
  const hasOverride = existsSync(overridePath);
  let overrides: Record<string, unknown> = {};
  if (hasOverride) {
    try {
      readGit(root, "check-ignore", "--quiet", "--", "factory/config.local.json");
    } catch {
      throw new FactoryError(`${overridePath} must be untracked and Git-ignored`);
    }
    const local = record(readConfig(root, overridePath), "local config", ["commands"]);
    overrides = record(local.commands, "local config.commands", commandKeys);
  }
  const commands = Object.fromEntries(commandKeys.map((key) => {
    const baseline = command(base[key], key, "config", warnings);
    return [key, Object.hasOwn(overrides, key) ? command(overrides[key], key, "local config", warnings) : baseline];
  })) as Policy["commands"];
  const checks = record(fields.editChecks === undefined ? {} : fields.editChecks, "editChecks");
  const editChecks = Object.fromEntries(Object.keys(checks).sort().map((glob) => [repoPath(glob, "editChecks glob"), text(checks[glob], `editChecks.${glob}`)]));
  if (!Array.isArray(fields.alwaysEscalate)) throw new FactoryError("alwaysEscalate must be an array of repository paths");
  const alwaysEscalate = fields.alwaysEscalate.map((item: unknown) => repoPath(item, "alwaysEscalate entry"));
  let migrations: Policy["migrations"] = null;
  if (fields.migrations !== undefined && fields.migrations !== null) {
    const migration = record(fields.migrations, "migrations", ["path", "destructive"]);
    const path = repoPath(migration.path, "migrations.path");
    if (!path.endsWith("/")) throw new FactoryError("migrations.path must end with /");
    const destructive = text(migration.destructive, "migrations.destructive");
    try {
      new RegExp(destructive, "i");
    } catch {
      throw new FactoryError("migrations.destructive must be a valid regular expression");
    }
    migrations = { path, destructive };
  }
  let supervisedCanary: Policy["supervisedCanary"] = null;
  if (fields.supervisedCanary !== undefined && fields.supervisedCanary !== null) {
    const canary = record(fields.supervisedCanary, "supervisedCanary", ["enabled", "maxBudgetUsd", "stopAt"]);
    if (canary.enabled !== true) throw new FactoryError("supervisedCanary.enabled must be true; use null to disable");
    if (typeof canary.maxBudgetUsd !== "number" || !Number.isFinite(canary.maxBudgetUsd) || canary.maxBudgetUsd <= 0) {
      throw new FactoryError("supervisedCanary.maxBudgetUsd must be a finite number greater than 0");
    }
    if (canary.stopAt !== "approved") throw new FactoryError('supervisedCanary.stopAt must be "approved"');
    supervisedCanary = { enabled: true, maxBudgetUsd: canary.maxBudgetUsd, stopAt: "approved" };
  }
  let pullRequests: Policy["pullRequests"];
  if (fields.pullRequests !== undefined && fields.pullRequests !== null) {
    const pr = record(fields.pullRequests, "pullRequests", ["remote", "branchPrefix"]);
    const remote = text(pr.remote, "pullRequests.remote");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw new FactoryError("pullRequests.remote must be a Git remote name");
    const branchPrefix = text(pr.branchPrefix, "pullRequests.branchPrefix");
    try {
      readGit(root, "check-ref-format", "--branch", `${branchPrefix}T-001`);
    } catch {
      throw new FactoryError("pullRequests.branchPrefix must form valid Git branch names");
    }
    pullRequests = { remote, branchPrefix };
  }
  let ledger: Policy["ledger"];
  if (fields.ledger !== undefined && fields.ledger !== null) {
    const branch = text(record(fields.ledger, "ledger", ["branch"]).branch, "ledger.branch");
    try {
      readGit(root, "check-ref-format", `refs/heads/${branch}`);
    } catch {
      throw new FactoryError("ledger.branch must be a valid Git branch name");
    }
    if (branch.startsWith("-") || branch === defaultBranch) throw new FactoryError("ledger.branch must differ from defaultBranch");
    if (!pullRequests) throw new FactoryError("ledger needs pullRequests: without it nothing can reach the default branch");
    // Pull request branches are `${branchPrefix}${ticket}`. A ledger branch inside that namespace, or one that is a
    // parent path of it (`factory` against `factory/T-002`), cannot coexist with them as Git refs.
    if (branch.startsWith(pullRequests.branchPrefix) || pullRequests.branchPrefix.startsWith(`${branch}/`)) {
      throw new FactoryError(`ledger.branch ${branch} collides with the pull request branches under pullRequests.branchPrefix ${pullRequests.branchPrefix}`);
    }
    ledger = { branch };
  }
  const policy: Policy = {
    defaultBranch, commands, editChecks, alwaysEscalate, migrations, models: agentModels(root, fields.models),
    maxParallel: limit(fields.maxParallel, "maxParallel"), maxRounds: limit(fields.maxRounds, "maxRounds"),
    maxDiffLines: limit(fields.maxDiffLines, "maxDiffLines"), supervisedCanary,
    ...(pullRequests ? { pullRequests } : {}),
    ...(ledger ? { ledger } : {}),
    // Omitted rather than null when unset, so existing policy digests do not change.
    ...(fields.maxTestDiffLines === undefined ? {} : { maxTestDiffLines: limit(fields.maxTestDiffLines, "maxTestDiffLines") }),
  };
  if (hasOverride) warnings.push(`using coordinator command overrides from ${overridePath}`);
  const digest = `sha256:${createHash("sha256").update(canonical(policy)).digest("hex")}`;
  if (expected !== undefined && expected !== digest) {
    throw new FactoryError(`policy drift: expected ${expected}, found ${digest}; restart with the coordinator's current policy`, 3);
  }
  return { policy, digest, path, overridePath: hasOverride ? overridePath : null, warnings };
}

export function reconciliation(root: string): string[] {
  const paths = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"];
  return paths.filter((path) => existsSync(join(root, path)));
}
