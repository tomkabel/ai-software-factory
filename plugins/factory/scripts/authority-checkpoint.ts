import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FactoryError, gitEnv } from "./factory-error.ts";

export interface FactoryCheckpoint {
  version: 1;
  revision: string;
  tree: string;
}

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function git(checkout: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...gitEnv, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    }).trimEnd();
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    throw new FactoryError(`cannot verify the factory/ checkpoint in ${checkout}; reconcile before writing${stderr ? `: ${stderr}` : ""}`, 3);
  }
}

export function readFactoryCheckpoint(stateDir: string): FactoryCheckpoint | undefined {
  const path = join(stateDir, "factory-checkpoint.json");
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<FactoryCheckpoint> | null;
    if (!value || value.version !== 1 || typeof value.revision !== "string" || typeof value.tree !== "string"
      || !objectId.test(value.revision) || !objectId.test(value.tree)) throw new Error("invalid checkpoint");
    return { version: 1, revision: value.revision, tree: value.tree };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new FactoryError(`factory/ checkpoint is unreadable or malformed: ${path}`, 3);
  }
}

export function inspectFactoryCheckpoint(checkout: string): FactoryCheckpoint {
  if (!lstatSync(join(checkout, "factory"), { throwIfNoEntry: false })?.isDirectory()) {
    throw new FactoryError(`factory/ is missing or is not a real directory in ${checkout}`, 3);
  }
  const revision = git(checkout, "rev-parse", "HEAD");
  const tree = git(checkout, "rev-parse", `${revision}:factory`);
  if (git(checkout, "cat-file", "-t", tree) !== "tree") throw new FactoryError("committed factory/ is not a tree", 3);
  const entries = git(checkout, "ls-files", "-v", "-z", "--", "factory/").split("\0");
  if (entries.some((entry) => /^[Sa-z] /.test(entry)) || git(checkout, "status", "--porcelain=v1", "-z",
    "--untracked-files=all", "--ignore-submodules=none", "--", "factory/")) {
    throw new FactoryError(`factory/ has unreviewed changes or hidden index entries in ${checkout}; reconcile before writing`, 3);
  }
  if (git(checkout, "rev-parse", "HEAD") !== revision) throw new FactoryError("HEAD changed while inspecting factory/", 3);
  return { version: 1, revision, tree };
}

export function assertFactoryCheckpoint(stateDir: string, checkout: string): FactoryCheckpoint {
  const recorded = readFactoryCheckpoint(stateDir);
  if (!recorded) throw new FactoryError(`missing factory/ checkpoint in ${stateDir}; explicitly reconcile and re-register`, 3);
  const observed = inspectFactoryCheckpoint(checkout);
  if (observed.tree !== recorded.tree) {
    throw new FactoryError(`factory/ tree differs from the published checkpoint at ${recorded.revision}; reconcile before writing`, 3);
  }
  if (observed.revision !== recorded.revision) {
    throw new FactoryError(`coordinator history differs from the published checkpoint at ${recorded.revision}; reconcile before writing`, 3);
  }
  return recorded;
}

export function publishFactoryCheckpoint(stateDir: string, checkout: string): FactoryCheckpoint {
  const checkpoint = inspectFactoryCheckpoint(checkout);
  const path = join(stateDir, "factory-checkpoint.json");
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(checkpoint)}\n`, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return checkpoint;
}
