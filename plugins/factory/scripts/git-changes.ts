import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { gitEnv, type Policy } from "./policy.ts";

const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface InspectedChangeFile {
  status: string;
  path: string;
  previousPath?: string;
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

export interface ChangeInspectionSuccess {
  ok: true;
  files: InspectedChangeFile[];
  diffLines: number | null;
  mustEscalate: boolean;
  reasons: string[];
}

export interface ChangeInspectionError {
  ok: false;
  error: { code: "INVALID_REF" | "GIT_ERROR" | "INDETERMINATE" | "INVALID_POLICY" | "CANCELLED"; message: string };
  files: [];
  diffLines: null;
  mustEscalate: true;
  reasons: string[];
}

export type ChangeInspection = ChangeInspectionSuccess | ChangeInspectionError;

interface NameStatusRecord {
  status: string;
  kind: string;
  path: string;
  previousPath?: string;
}

interface NumstatRecord {
  key: string;
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

class InspectionFailure extends Error {
  readonly code: ChangeInspectionError["error"]["code"];

  constructor(code: ChangeInspectionError["error"]["code"], message: string) {
    super(message);
    this.code = code;
  }
}

function fail(code: ChangeInspectionError["error"]["code"], message: string): never {
  throw new InspectionFailure(code, message);
}

function decode(bytes: Uint8Array, label: string): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return fail("INDETERMINATE", `${label} contains a path or content that is not valid UTF-8`);
  }
}

function cleanDiagnostic(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 1000);
}

function git(root: string, args: string[]): Buffer {
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: resolve(root),
    env: { ...gitEnv, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_GIT_OUTPUT,
  });
  if (result.signal === "SIGINT") fail("CANCELLED", "Git inspection was interrupted");
  if (result.error) fail("GIT_ERROR", `could not run git ${args[0]}: ${cleanDiagnostic(result.error.message)}`);
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8") : String(result.stderr ?? "");
    const detail = cleanDiagnostic(stderr);
    fail("GIT_ERROR", `git ${args[0]} failed${detail ? `: ${detail}` : ` with exit status ${String(result.status)}`}`);
  }
  if (!Buffer.isBuffer(result.stdout)) fail("GIT_ERROR", `git ${args[0]} did not return byte output`);
  return result.stdout;
}

function assertRepository(root: string): void {
  git(root, ["rev-parse", "--show-toplevel"]);
}

function outputLine(bytes: Uint8Array, label: string): string {
  const value = decode(bytes, label);
  if (!value.endsWith("\n")) fail("INDETERMINATE", `${label} did not end with a line terminator`);
  const line = value.slice(0, -1);
  if (!line || /[\r\n\x00]/.test(line)) fail("INDETERMINATE", `${label} returned malformed output`);
  return line;
}

function resolveCommit(root: string, ref: string, label: string): string {
  if (typeof ref !== "string" || !ref.trim() || ref !== ref.trim() || /[\x00-\x20\x7f]/.test(ref)) {
    fail("INVALID_REF", `${label} must be a valid Git ref or commit id`);
  }

  try {
    return outputLine(git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]), `${label} resolution`);
  } catch (error) {
    if (error instanceof InspectionFailure && error.code === "GIT_ERROR" && error.message.startsWith("git rev-parse failed")) {
      fail("INVALID_REF", `${label} does not resolve to a commit`);
    }
    throw error;
  }
}

function nulFields(data: Buffer, label: string): Buffer[] {
  if (data.length === 0) return [];
  if (data[data.length - 1] !== 0) fail("INDETERMINATE", `${label} was not NUL terminated`);
  const fields: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < data.length; index += 1) {
    if (data[index] === 0) {
      fields.push(data.subarray(start, index));
      start = index + 1;
    }
  }
  return fields;
}

function requiredPath(bytes: Buffer | undefined, label: string): string {
  if (!bytes || bytes.length === 0) fail("INDETERMINATE", `${label} is missing`);
  const path = decode(bytes, label);
  if (!path) fail("INDETERMINATE", `${label} is empty`);
  return path;
}

function parseNameStatus(data: Buffer): NameStatusRecord[] {
  const fields = nulFields(data, "Git name-status output");
  const records: NameStatusRecord[] = [];
  for (let index = 0; index < fields.length;) {
    const status = decode(fields[index]!, "Git change status");
    index += 1;
    const renameOrCopy = /^([RC])(\d{1,3})$/.exec(status);
    if (renameOrCopy) {
      const score = Number(renameOrCopy[2]);
      if (score > 100) fail("INDETERMINATE", `Git returned an invalid rename/copy score: ${status}`);
      const previousPath = requiredPath(fields[index], "Git rename/copy source path");
      const path = requiredPath(fields[index + 1], "Git rename/copy destination path");
      index += 2;
      records.push({ status, kind: renameOrCopy[1]!, previousPath, path });
      continue;
    }
    if (!["A", "D", "M", "T", "U", "X", "B"].includes(status)) {
      fail("INDETERMINATE", `Git returned an unsupported change status: ${status}`);
    }
    const path = requiredPath(fields[index], "Git change path");
    index += 1;
    records.push({ status, kind: status, path });
  }
  return records;
}

function pairKey(previousPath: string, path: string): string {
  return JSON.stringify(["pair", previousPath, path]);
}

function pathKey(path: string): string {
  return JSON.stringify(["path", path]);
}

function parseCount(value: string, label: string): number | null {
  if (value === "-") return null;
  if (!/^\d+$/.test(value)) fail("INDETERMINATE", `Git returned an invalid ${label} count`);
  const count = Number(value);
  if (!Number.isSafeInteger(count)) fail("INDETERMINATE", `Git returned an out-of-range ${label} count`);
  return count;
}

function parseNumstat(data: Buffer): NumstatRecord[] {
  const fields = nulFields(data, "Git numstat output");
  const records: NumstatRecord[] = [];
  for (let index = 0; index < fields.length;) {
    const row = decode(fields[index]!, "Git numstat record");
    index += 1;
    const firstTab = row.indexOf("\t");
    const secondTab = firstTab < 0 ? -1 : row.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) fail("INDETERMINATE", "Git returned a malformed numstat record");
    const added = parseCount(row.slice(0, firstTab), "added-line");
    const deleted = parseCount(row.slice(firstTab + 1, secondTab), "deleted-line");
    const path = row.slice(secondTab + 1);
    if (path.length > 0) {
      if ((added === null) !== (deleted === null)) fail("INDETERMINATE", "Git returned a partial binary numstat record");
      records.push({ key: pathKey(path), added, deleted, binary: added === null });
      continue;
    }
    const previousPath = requiredPath(fields[index], "Git numstat rename/copy source path");
    const destinationPath = requiredPath(fields[index + 1], "Git numstat rename/copy destination path");
    index += 2;
    if ((added === null) !== (deleted === null)) fail("INDETERMINATE", "Git returned a partial binary numstat record");
    records.push({ key: pairKey(previousPath, destinationPath), added, deleted, binary: added === null });
  }
  return records;
}

function statusKey(record: NameStatusRecord): string {
  return record.previousPath === undefined ? pathKey(record.path) : pairKey(record.previousPath, record.path);
}

function matchNumstat(names: NameStatusRecord[], stats: NumstatRecord[]): InspectedChangeFile[] {
  const byKey = new Map<string, NumstatRecord[]>();
  for (const stat of stats) {
    const queue = byKey.get(stat.key) ?? [];
    queue.push(stat);
    byKey.set(stat.key, queue);
  }
  const files = names.map((record) => {
    const queue = byKey.get(statusKey(record));
    const stat = queue?.shift();
    if (!stat) fail("INDETERMINATE", `Git numstat omitted change data for ${record.path}`);
    const file: InspectedChangeFile = {
      status: record.status,
      path: record.path,
      added: stat.added,
      deleted: stat.deleted,
      binary: stat.binary,
    };
    if (record.previousPath !== undefined) file.previousPath = record.previousPath;
    return file;
  });
  if ([...byKey.values()].some((queue) => queue.length > 0)) {
    fail("INDETERMINATE", "Git numstat contained a change that name-status did not report");
  }
  return files;
}

const globCache = new Map<string, RegExp>();

// `**/` = zero or more directories, `**` = any characters, `*` = any except `/`, `?` = one except `/`.
function globRegExp(glob: string): RegExp {
  let cached = globCache.get(glob);
  if (cached) return cached;
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        if (glob[index + 2] === "/") {
          source += "(?:[^/]+/)*";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
    }
  }
  cached = new RegExp(`^${source}$`, "si");
  globCache.set(glob, cached);
  return cached;
}

function protectedHit(path: string, protectedPath: string): boolean {
  // Case-insensitive: on a case-insensitive filesystem a case variant names the same file.
  if (/[*?]/.test(protectedPath)) return globRegExp(protectedPath).test(path);
  const candidate = path.toLowerCase();
  const target = protectedPath.toLowerCase();
  if (target.endsWith("/")) return candidate.startsWith(target);
  return candidate === target;
}

function isMigration(path: string, migrations: NonNullable<Policy["migrations"]>): boolean {
  return path.startsWith(migrations.path);
}

const testGlobs = ["**/*.selftest.ts", "**/*.selftest.tsx", "**/*.spec.ts", "**/*.test.ts", "e2e/**"];

function isTestPath(path: string): boolean {
  return testGlobs.some((glob) => globRegExp(glob).test(path));
}

// A rename or copy counts as test only if both ends are tests, so source lines cannot move into the test count.
function isTestFile(file: InspectedChangeFile): boolean {
  return isTestPath(file.path) && (file.previousPath === undefined || isTestPath(file.previousPath));
}

function fileBody(root: string, commit: string, path: string): Buffer {
  return git(root, ["cat-file", "blob", `${commit}:${path}`]);
}

function validatePolicy(policy: Policy): void {
  if (!policy || !Number.isSafeInteger(policy.maxDiffLines) || policy.maxDiffLines < 0) {
    fail("INVALID_POLICY", "maxDiffLines must be a non-negative safe integer");
  }
  if (policy.maxTestDiffLines !== undefined &&
    (!Number.isSafeInteger(policy.maxTestDiffLines) || policy.maxTestDiffLines < 0)) {
    fail("INVALID_POLICY", "maxTestDiffLines must be a non-negative safe integer");
  }
  if (!Array.isArray(policy.alwaysEscalate) || policy.alwaysEscalate.some((path) => typeof path !== "string" || path.length === 0)) {
    fail("INVALID_POLICY", "alwaysEscalate must contain repository paths");
  }
  if (policy.migrations !== null) {
    if (typeof policy.migrations?.path !== "string" || !policy.migrations.path.endsWith("/") ||
      typeof policy.migrations.destructive !== "string") {
      fail("INVALID_POLICY", "migrations must include a directory path and destructive pattern");
    }
    try {
      new RegExp(policy.migrations.destructive, "i");
    } catch {
      fail("INVALID_POLICY", "migrations.destructive must be a valid regular expression");
    }
  }
}

function inspectFilePolicy(root: string, branchCommit: string, policy: Policy, files: InspectedChangeFile[], reasons: string[]): void {
  const migrations = policy.migrations;
  let destructive: RegExp | undefined;
  if (migrations) destructive = new RegExp(migrations.destructive, "i");

  const addReason = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  for (const file of files) {
    const paths = [...new Set([file.previousPath, file.path].filter((path): path is string => path !== undefined))];
    if (file.status === "D") addReason(`deletes ${file.path}`);
    if (["T", "U", "X", "B"].includes(file.status)) addReason(`requires review for Git change status ${file.status}: ${file.path}`);

    for (const path of paths) {
      for (const protectedPath of policy.alwaysEscalate) {
        if (protectedHit(path, protectedPath)) addReason(`touches protected path ${path}`);
      }
    }

    if (!migrations || !destructive) continue;
    // Rename and copy statuses carry a similarity score (C075), so classify by the letter.
    const letter = file.status[0]!;
    const existingMigration = (letter !== "C" && file.previousPath !== undefined && isMigration(file.previousPath, migrations)) ||
      (isMigration(file.path, migrations) && !["A", "C"].includes(letter));
    if (existingMigration) addReason(`edits existing migration ${file.previousPath ?? file.path}`);

    const isNewMigration = isMigration(file.path, migrations) && ["A", "C"].includes(letter);
    if (!isNewMigration) continue;
    if (file.binary) {
      addReason(`cannot inspect binary migration body ${file.path}`);
      continue;
    }
    const body = fileBody(root, branchCommit, file.path);
    if (body.includes(0)) {
      addReason(`cannot inspect binary migration body ${file.path}`);
      continue;
    }
    let sql: string;
    try {
      sql = decoder.decode(body);
    } catch {
      fail("INDETERMINATE", `new migration body is not valid UTF-8: ${file.path}`);
    }
    const match = destructive.exec(sql);
    if (match) addReason(`migration ${file.path} contains ${match[0].toUpperCase()}`);
  }
}

export function inspectChanges(root: string, base: string, branch: string, policy: Policy): ChangeInspection {
  try {
    validatePolicy(policy);
    assertRepository(root);
    const baseCommit = resolveCommit(root, base, "base");
    const branchCommit = resolveCommit(root, branch, "branch");
    const comparison = `${baseCommit}...${branchCommit}`;
    const diffOptions = ["--no-ext-diff", "--no-textconv", "--find-renames=50%", "--find-copies=50%", "--find-copies-harder"];
    const names = parseNameStatus(git(root, ["diff", "--name-status", "-z", ...diffOptions, comparison, "--"]));
    const stats = parseNumstat(git(root, ["diff", "--numstat", "-z", ...diffOptions, comparison, "--"]));
    const files = matchNumstat(names, stats);
    const reasons: string[] = [];
    let total = 0;
    let testTotal = 0;
    let unknownLines = false;
    for (const file of files) {
      if (file.binary) {
        unknownLines = true;
        reasons.push(`binary diff line count is unknown: ${file.path}`);
        continue;
      }
      total += file.added! + file.deleted!;
      if (isTestFile(file)) testTotal += file.added! + file.deleted!;
      if (!Number.isSafeInteger(total)) fail("INDETERMINATE", "Git diff line count exceeds the safe integer range");
    }
    const diffLines = unknownLines ? null : total;
    if (diffLines !== null) {
      const testLimit = policy.maxTestDiffLines;
      if (testLimit === undefined) {
        if (diffLines > policy.maxDiffLines) reasons.push(`diff is ${diffLines} lines (limit ${policy.maxDiffLines})`);
      } else {
        const sourceLines = diffLines - testTotal;
        if (sourceLines > policy.maxDiffLines) {
          reasons.push(`non-test diff is ${sourceLines} lines (maxDiffLines limit ${policy.maxDiffLines})`);
        }
        if (testTotal > testLimit) reasons.push(`test diff is ${testTotal} lines (maxTestDiffLines limit ${testLimit})`);
      }
    }
    inspectFilePolicy(root, branchCommit, policy, files, reasons);
    return { ok: true, files, diffLines, mustEscalate: reasons.length > 0, reasons };
  } catch (error) {
    const failure = error instanceof InspectionFailure
      ? error
      : new InspectionFailure("INDETERMINATE", error instanceof Error ? cleanDiagnostic(error.message) : "unknown Git inspection failure");
    return {
      ok: false,
      error: { code: failure.code, message: failure.message },
      files: [],
      diffLines: null,
      mustEscalate: true,
      reasons: [failure.message],
    };
  }
}
