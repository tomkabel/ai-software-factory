// factory intake [--root <checkout>] [--apply] [--json]
//
// ADR 008. Files tickets from the repository's own plans. `factory/intake.json` lists
// source commands; each prints the work items its plan marks as ready for the line,
// with a stable key per item. Intake files every item whose key no ticket carries yet
// (`source: <key>`), so a second run files nothing. It is a dry run unless `--apply`.
// Every ledger write is a `factory add` child process, which publishes its own ledger
// commit, so the coordinator and policy checks stay the single write path.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseTicket } from "./tickets.ts";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
export const CONFIG_PATH = "factory/intake.json";
const SOURCE_NAME = /^[a-z][a-z0-9-]*$/;
const TICKET_ID = /^T-\d{3,}$/;
const TYPES = ["feature", "fix", "refactor", "chore"];
const SOURCE_TIMEOUT_MS = 120_000;

export interface SourceConfig { name: string; command: string }
export interface LedgerTicket { id: string; title: string; status: string; source: string }
export interface IntakeItem {
  key: string; title: string; body: string; type?: string; priority?: number;
  dependsOn?: string[]; existing?: string;
}
export type Action = "new" | "filed" | "linked" | "invalid";
export interface PlannedItem { key: string; title: string; action: Action; id?: string; status?: string; detail?: string; item?: IntakeItem }

export function readSources(raw: string): SourceConfig[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`${CONFIG_PATH} is not valid JSON`); }
  const sources = (parsed as { sources?: unknown })?.sources;
  if (!Array.isArray(sources)) throw new Error(`${CONFIG_PATH} needs a "sources" array`);
  const seen = new Set<string>();
  return sources.map((entry, index) => {
    const { name, command } = (entry ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !SOURCE_NAME.test(name)) throw new Error(`${CONFIG_PATH}: sources[${index}].name must match ${SOURCE_NAME}`);
    if (seen.has(name)) throw new Error(`${CONFIG_PATH}: duplicate source name ${name}`);
    if (typeof command !== "string" || !command.trim()) throw new Error(`${CONFIG_PATH}: sources[${index}].command must be a non-empty string`);
    seen.add(name);
    return { name, command };
  });
}

// parseTicket does not return the source field, so it is read from the validated front matter only.
function sourceField(ticket: { raw: string; body: string }): string {
  const header = ticket.raw.slice(0, ticket.raw.length - ticket.body.length);
  return header.match(/^source:[ \t]*(.*)$/m)?.[1].trim() ?? "";
}

// Reads id, title, status and source from each ticket's front matter. Read-only.
export function readLedger(root: string): LedgerTicket[] {
  const dir = join(root, "factory/tickets");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => /^T-\d{3,}\.md$/.test(file)).sort().map((file) => {
    const path = join(dir, file);
    const ticket = parseTicket(readFileSync(path, "utf8"), path);
    return { id: ticket.id, title: ticket.title, status: ticket.status, source: sourceField(ticket) || "manual" };
  });
}

function validateItem(value: unknown, source: string): IntakeItem | string {
  if (!value || typeof value !== "object") return "item is not an object";
  const item = value as Record<string, unknown>;
  const key = item.key;
  if (typeof key !== "string" || !new RegExp(`^${source}#[A-Za-z0-9._-]+$`).test(key)) return `key must look like ${source}#<id>`;
  if (typeof item.title !== "string" || !item.title.trim() || /[\r\n]/.test(item.title) || item.title.length > 200) {
    return "title must be one non-empty line of at most 200 characters";
  }
  if (typeof item.body !== "string" || !item.body.trim()) return "body must be a non-empty string";
  if (item.type !== undefined && !TYPES.includes(item.type as string)) return `type must be one of ${TYPES.join(", ")}`;
  if (item.priority !== undefined && !(Number.isSafeInteger(item.priority) && (item.priority as number) >= 1)) return "priority must be a positive integer";
  if (item.dependsOn !== undefined && !(Array.isArray(item.dependsOn) && item.dependsOn.every((d) => typeof d === "string"))) {
    return "dependsOn must be an array of keys or ticket IDs";
  }
  if (item.existing !== undefined && !(typeof item.existing === "string" && TICKET_ID.test(item.existing))) return "existing must be a ticket ID";
  return {
    key, title: item.title.trim(), body: item.body, type: item.type as string | undefined,
    priority: item.priority as number | undefined, dependsOn: item.dependsOn as string[] | undefined, existing: item.existing as string | undefined,
  };
}

// Decides what to do with each item, given the ledger. Pure, so the rules are testable.
export function planSource(source: string, output: unknown, ledger: LedgerTicket[]): PlannedItem[] {
  const envelope = output as { contractVersion?: unknown; items?: unknown };
  if (!envelope || envelope.contractVersion !== 1 || !Array.isArray(envelope.items)) {
    throw new Error(`source ${source} must print {"contractVersion": 1, "items": [...]}`);
  }
  const bySource = new Map(ledger.filter((t) => t.source !== "manual").map((t) => [t.source, t]));
  const byId = new Map(ledger.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const plannedKeys = new Set<string>();
  const declaredExisting = new Map<string, number>();
  for (const raw of envelope.items) {
    const existing = (raw as { existing?: unknown } | null)?.existing;
    if (typeof existing === "string") declaredExisting.set(existing, (declaredExisting.get(existing) ?? 0) + 1);
  }
  return envelope.items.map((raw): PlannedItem => {
    const item = validateItem(raw, source);
    const fallbackKey = typeof (raw as { key?: unknown })?.key === "string" ? (raw as { key: string }).key : "(no key)";
    if (typeof item === "string") return { key: fallbackKey, title: "", action: "invalid", detail: item };
    if (seen.has(item.key)) return { key: item.key, title: item.title, action: "invalid", detail: "duplicate key in source output" };
    seen.add(item.key);
    const filed = bySource.get(item.key);
    if (filed) return { key: item.key, title: item.title, action: "filed", id: filed.id, status: filed.status };
    if (item.existing) {
      if ((declaredExisting.get(item.existing) ?? 0) > 1) {
        return { key: item.key, title: item.title, action: "invalid", detail: `${item.existing} is declared by more than one item in this source` };
      }
      const ticket = byId.get(item.existing);
      if (!ticket) return { key: item.key, title: item.title, action: "invalid", detail: `existing ticket ${item.existing} is not in the ledger` };
      if (ticket.source !== "manual" && ticket.source !== item.key) {
        return { key: item.key, title: item.title, action: "invalid", detail: `${item.existing} already belongs to ${ticket.source}` };
      }
      return { key: item.key, title: item.title, action: "linked", id: ticket.id, status: ticket.status };
    }
    for (const dep of item.dependsOn ?? []) {
      if (TICKET_ID.test(dep) ? byId.has(dep) : bySource.has(dep) || plannedKeys.has(dep) || resolvesLinked(dep, envelope.items as unknown[], byId)) continue;
      return { key: item.key, title: item.title, action: "invalid", detail: `dependency ${dep} is neither filed nor earlier in this source` };
    }
    plannedKeys.add(item.key);
    return { key: item.key, title: item.title, action: "new", item };
  });
}

function resolvesLinked(key: string, items: unknown[], byId: Map<string, LedgerTicket>): boolean {
  const match = items.find((raw) => (raw as { key?: unknown })?.key === key) as { existing?: unknown } | undefined;
  return typeof match?.existing === "string" && byId.has(match.existing);
}

function dependencyId(dep: string, planned: PlannedItem[], ledger: LedgerTicket[], filedNow: Map<string, string>): string | undefined {
  if (TICKET_ID.test(dep)) return dep;
  return filedNow.get(dep) ?? ledger.find((t) => t.source === dep)?.id ?? planned.find((p) => p.key === dep && p.id)?.id;
}

function cli(root: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", CLI, ...args], { cwd: root, encoding: "utf8", env: process.env });
  return { ok: result.status === 0, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}

function main(): number {
  const { values } = parseArgs({ options: {
    root: { type: "string" }, apply: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("Usage: factory intake [--root <checkout>] [--apply] [--json]\nDry run unless --apply. Sources: factory/intake.json (ADR 008).");
    return 0;
  }
  const root = resolve(values.root ?? (spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout ?? "").trim());
  const configFile = join(root, CONFIG_PATH);
  if (!existsSync(configFile)) {
    if (values.json) console.log(JSON.stringify({ contractVersion: 1, data: { dryRun: !values.apply, sources: [] }, warnings: [`no ${CONFIG_PATH}`] }));
    else console.log(`intake: no ${CONFIG_PATH}; nothing to do`);
    return 0;
  }
  const sources = readSources(readFileSync(configFile, "utf8"));
  // The tickets may be on a ledger branch (ADR 010), in another worktree than the plans.
  const resolved = cli(root, ["config", "--json"]);
  if (!resolved.ok) throw new Error(`cannot read the factory policy: ${resolved.stderr.slice(-500)}`);
  const ledgerRoot = (JSON.parse(resolved.stdout) as { data: { coordinatorRoot: string } }).data.coordinatorRoot;
  let ledger = readLedger(ledgerRoot);
  let failed = false;
  const report: Array<{ name: string; error?: string; items: PlannedItem[]; command?: string; notRun?: boolean }> = [];
  const filedNow = new Map<string, string>();
  for (const source of sources) {
    // Source commands are arbitrary shell, so a dry run names them and executes nothing.
    if (!values.apply) {
      report.push({ name: source.name, items: [], command: source.command, notRun: true });
      continue;
    }
    const input = JSON.stringify({ contractVersion: 1, tickets: ledger });
    const run = spawnSync("sh", ["-c", source.command], { cwd: root, input, encoding: "utf8", timeout: SOURCE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    if (run.status !== 0) {
      failed = true;
      report.push({ name: source.name, error: `command exited ${run.status ?? run.signal}: ${(run.stderr ?? "").trim().slice(-500)}`, items: [] });
      continue;
    }
    let planned: PlannedItem[];
    try {
      planned = planSource(source.name, JSON.parse(run.stdout), ledger);
    } catch (error) {
      failed = true;
      report.push({ name: source.name, error: error instanceof SyntaxError ? "output is not JSON" : (error as Error).message, items: [] });
      continue;
    }
    if (planned.some((p) => p.action === "invalid")) failed = true;
    if (values.apply) {
      const scratch = mkdtempSync(join(tmpdir(), "factory-intake-"));
      try {
        for (const entry of planned) {
          if (entry.action !== "new" || !entry.item) continue;
          const { item } = entry;
          const bodyFile = join(scratch, "body.md");
          writeFileSync(bodyFile, item.body.endsWith("\n") ? item.body : `${item.body}\n`);
          const args = ["add", "--title", item.title, "--body-file", bodyFile, "--source", item.key];
          if (item.type) args.push("--type", item.type);
          if (item.priority !== undefined) args.push("--priority", String(item.priority));
          const deps = (item.dependsOn ?? []).map((dep) => dependencyId(dep, planned, ledger, filedNow));
          if (deps.some((dep) => dep === undefined)) {
            entry.action = "invalid"; entry.detail = "a dependency was not filed"; failed = true; continue;
          }
          for (const dep of deps) args.push("--depends-on", dep!);
          const added = cli(root, args);
          if (!added.ok || !TICKET_ID.test(added.stdout.split("\n").pop() ?? "")) {
            entry.action = "invalid"; entry.detail = `factory add failed: ${added.stderr.slice(-500)}`; failed = true; continue;
          }
          entry.id = added.stdout.split("\n").pop()!;
          entry.status = "ready";
          filedNow.set(item.key, entry.id);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
      ledger = readLedger(ledgerRoot);
    }
    report.push({ name: source.name, items: planned });
  }
  const strip = report.map((r) => ({ ...r, items: r.items.map(({ item: _item, ...rest }) => rest) }));
  if (values.json) {
    console.log(JSON.stringify({ contractVersion: 1, data: { dryRun: !values.apply, sources: strip }, warnings: [] }));
  } else {
    for (const r of strip) {
      if (r.notRun) {
        console.log(`${r.name}: not run (dry run); would run: ${r.command}`);
        continue;
      }
      console.log(`${r.name}${r.error ? `: ERROR ${r.error}` : ""}`);
      for (const p of r.items) {
        const where = p.id ? ` ${p.id}${p.status ? ` (${p.status})` : ""}` : "";
        console.log(`  ${p.action.padEnd(7)} ${p.key}${where}${p.detail ? ` - ${p.detail}` : ""}`);
      }
    }
    if (!values.apply) console.log("dry run; rerun with --apply to file the new items");
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`intake: ${(error as Error).message}`);
    process.exitCode = 2;
  }
}
