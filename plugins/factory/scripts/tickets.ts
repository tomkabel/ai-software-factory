import { basename, extname } from "node:path";

export const STATUSES = [
  "ready", "specced", "building", "reviewing", "approved", "needs-human", "merged", "rejected",
] as const;
export type Status = (typeof STATUSES)[number];
const TYPES = ["feature", "fix", "refactor", "chore"] as const;
const KNOWN_KEYS = new Set(["id", "title", "status", "type", "priority", "depends_on", "source", "fixes", "new_files"]);
const TICKET_ID = /^T-\d{3,}$/;

export class TicketError extends Error {}

export interface Ticket {
  id: string;
  title: string;
  status: Status;
  type: (typeof TYPES)[number];
  priority: number;
  depends_on: string[];
  fixes: string[];
  newFiles: string[];
  body: string;
  file: string;
  raw: string;
  statusStart: number;
}

function invalid(file: string, message: string): never {
  throw new TicketError(`${basename(file)}: ${message}`);
}

export function isStatus(value: string): value is Status {
  return (STATUSES as readonly string[]).includes(value);
}

function ticketIds(value: string, key: string, file: string): string[] {
  const list = value.match(/^\[(.*)\]$/);
  const ids = list ? (list[1].trim() ? list[1].split(",").map((id) => id.trim()) : [])
    : key === "fixes" ? [value] : null;
  if (!ids || ids.some((id) => !TICKET_ID.test(id))) invalid(file, `${key} must contain ticket IDs`);
  if (new Set(ids).size !== ids.length) invalid(file, `duplicate ID in ${key}`);
  return ids;
}

function relativePath(value: string): string | undefined {
  const clean = value.replace(/^\.\//, "");
  if (!clean || /[\u0000-\u001f\\:]/.test(clean) || clean.split("/").some((part) => !part || part === "." || part === "..")) return undefined;
  return clean;
}

function newFilePaths(value: string, file: string): string[] {
  let paths: unknown;
  try {
    paths = JSON.parse(value);
  } catch {
    invalid(file, "new_files must be a JSON array of relative file paths");
  }
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string" || !relativePath(entry))) {
    invalid(file, "new_files must be a JSON array of relative file paths");
  }
  return paths.map((entry: string) => relativePath(entry)!);
}

export function parseTicket(raw: string, file: string): Ticket {
  const opening = /^---\r?\n/.exec(raw);
  if (!opening) invalid(file, "missing opening front matter delimiter");
  const afterOpening = raw.slice(opening[0].length);
  const closing = /^---(?:\r?\n|$)/m.exec(afterOpening);
  if (!closing) invalid(file, "missing closing front matter delimiter");
  const header = afterOpening.slice(0, closing.index);
  const fields = new Map<string, { value: string; start: number }>();
  for (const match of header.matchAll(/^([A-Za-z_][\w-]*):([ \t]*)([^\r\n]*)/gm)) {
    const [, key, spacing, value] = match;
    if (!KNOWN_KEYS.has(key)) continue;
    if (fields.has(key)) invalid(file, `duplicate ${key} field`);
    fields.set(key, { value: value.trimEnd(), start: opening[0].length + match.index + key.length + 1 + spacing.length });
  }
  const value = (key: string) => fields.get(key)?.value ?? "";
  const id = value("id");
  const title = value("title");
  const status = value("status");
  const type = value("type");
  const priority = value("priority");
  if (!TICKET_ID.test(id) || basename(file) !== `${id}.md`) invalid(file, "id must match the T-NNN filename");
  if (!title) invalid(file, "title cannot be blank");
  if (!isStatus(status)) invalid(file, `invalid status ${JSON.stringify(status)}`);
  if (!(TYPES as readonly string[]).includes(type)) invalid(file, `type must be one of ${TYPES.join(", ")}`);
  if (!/^-?\d+$/.test(priority) || !Number.isSafeInteger(Number(priority))) invalid(file, "priority must be an integer");
  return {
    id, title, status, type: type as Ticket["type"], priority: Number(priority),
    depends_on: fields.has("depends_on") ? ticketIds(value("depends_on"), "depends_on", file) : [],
    fixes: fields.has("fixes") ? ticketIds(value("fixes"), "fixes", file) : [],
    newFiles: fields.has("new_files") ? newFilePaths(value("new_files"), file) : [],
    body: afterOpening.slice(closing.index + closing[0].length),
    file, raw, statusStart: fields.get("status")!.start,
  };
}

export function createTicket(file: string, fields: {
  id: string; title: string; type: string; priority: string; source: string;
  dependencies: string[]; fixes: string[]; newFiles: string[]; body: string;
}): Ticket {
  for (const key of ["title", "type", "priority", "source"] as const) {
    if (/\r|\n/.test(fields[key])) invalid(file, `${key} must be a single line`);
  }
  for (const id of [...fields.dependencies, ...fields.fixes]) {
    if (!TICKET_ID.test(id)) invalid(file, `invalid ticket reference ${JSON.stringify(id)}`);
  }
  return parseTicket([
    "---", `id: ${fields.id}`, `title: ${fields.title}`, "status: ready", `type: ${fields.type}`,
    `priority: ${fields.priority}`, `depends_on: [${fields.dependencies.join(", ")}]`, `source: ${fields.source}`,
    ...(fields.fixes.length ? [`fixes: [${fields.fixes.join(", ")}]`] : []),
    ...(fields.newFiles.length ? [`new_files: ${JSON.stringify(fields.newFiles)}`] : []),
    "---", "", "## Request", "", fields.body.trim() || fields.title, "",
  ].join("\n"), file);
}

export function replaceTicketStatus(ticket: Ticket, status: Status): string {
  return ticket.raw.slice(0, ticket.statusStart) + status + ticket.raw.slice(ticket.statusStart + ticket.status.length);
}

export function validateDependencies(tickets: Map<string, Ticket>): void {
  const visited = new Set<string>();
  const active = new Set<string>();
  const chain: string[] = [];
  function visit(id: string): void {
    if (visited.has(id)) return;
    chain.push(id);
    const ticket = tickets.get(id);
    if (!ticket) throw new TicketError(`missing dependency: ${chain.join(" -> ")}`);
    if (active.has(id)) throw new TicketError(`cyclic dependency: ${chain.join(" -> ")}`);
    active.add(id);
    for (const dependency of ticket.depends_on) visit(dependency);
    active.delete(id);
    chain.pop();
    visited.add(id);
  }
  for (const id of tickets.keys()) visit(id);
}

export function pathWarnings(ticket: Ticket, tracked: Set<string>): string[] {
  const references = new Set<string>();
  const codeSpans = /(?<!`)`([^`\r\n]+)`(?!`)/g;
  const looksLikeFile = /(?:^|\/)[^/]+\.[\w-]+$/;
  const extensions = new Set([...tracked].map((path) => extname(path)));
  const add = (literal: string) => {
    const path = relativePath(literal);
    if (path) references.add(path);
  };
  for (const match of ticket.body.matchAll(codeSpans)) {
    const literal = match[1];
    if (literal.startsWith("./") || /^[^\s/]+\//.test(literal) || /^[^\s]+\.[\w-]+$/.test(literal)) add(literal);
  }
  for (const match of ticket.body.replace(codeSpans, " ").matchAll(/(?:^|[\s(\["'])(\.?\/?[\w.-]+(?:\/[\w.-]+)*)/g)) {
    const literal = match[1].replace(/\.+$/, "");
    if (literal.startsWith("./") || (looksLikeFile.test(literal) &&
      (literal.includes("/") || extensions.has(extname(literal))))) add(literal);
  }
  return [...references].filter((path) => !tracked.has(path) && !ticket.newFiles.includes(path) &&
    ![...tracked].some((entry) => entry.startsWith(`${path}/`)))
    .map((path) => `${ticket.id}: ${path} is not tracked (declare it with --new-file if intended)`);
}
