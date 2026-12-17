import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";

export const STATUSES = ["to-read", "reading", "read"] as const;
export type Status = (typeof STATUSES)[number];

export interface Paper {
  id: string;
  title: string;
  authors: string;
  year: number;
  summary: string;
  tags: string[];
  status: Status;
  category: string;
  added_at: string | null;
  read_at: string | null;
}

interface PaperRow {
  id: string;
  title: string;
  authors: string;
  year: number;
  summary: string;
  tags: string;
  status: Status;
  category: string;
  added_at: string | null;
  read_at: string | null;
}

const SEED_PATH = new URL("../data/seed-papers.json", import.meta.url);
const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  migrate(db);
  const { count } = db.prepare("SELECT COUNT(*) AS count FROM papers").get() as { count: number };
  if (count === 0) seed(db);
  return db;
}

/**
 * Applies every migration in `migrations/` that has not run yet, in file name order.
 *
 * Args:
 *   db: The open database.
 *
 * Returns:
 *   The versions (file names) applied by this call.
 */
export function migrate(db: DatabaseSync): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);
  const done = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as { version: string }[]).map((r) => r.version),
  );
  const pending = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql") && !done.has(f))
    .sort();
  const record = db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)");
  for (const version of pending) {
    db.exec("BEGIN");
    try {
      db.exec(readFileSync(new URL(version, MIGRATIONS_DIR), "utf8"));
      record.run(version, new Date().toISOString());
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${version} failed: ${(err as Error).message}`);
    }
  }
  return pending;
}

// Seed dates are stored as days before "now" so a fresh database always
// looks recently used, whenever it is created.
interface SeedPaper extends Pick<Paper, "id" | "title" | "authors" | "year" | "summary" | "tags" | "category"> {
  status?: Status;
  added_days_ago: number;
  read_days_ago?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function seed(db: DatabaseSync): void {
  const papers = JSON.parse(readFileSync(SEED_PATH, "utf8")) as SeedPaper[];
  const insert = db.prepare(
    `INSERT INTO papers (id, title, authors, year, summary, tags, status, category, added_at, read_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = Date.now();
  papers.forEach((p, i) => {
    const status = p.status ?? "to-read";
    // Offset by the file position so papers added on the same day keep a stable order.
    const addedAt = new Date(now - p.added_days_ago * DAY_MS - i * 60_000).toISOString();
    const readAt =
      status === "read" ? new Date(now - (p.read_days_ago ?? p.added_days_ago) * DAY_MS).toISOString() : null;
    insert.run(p.id, p.title, p.authors, p.year, p.summary, JSON.stringify(p.tags), status, p.category, addedAt, readAt);
  });
}

function toPaper(row: PaperRow): Paper {
  return { ...row, tags: JSON.parse(row.tags) as string[] };
}

export function listPapers(db: DatabaseSync): Paper[] {
  const rows = db.prepare("SELECT * FROM papers ORDER BY year DESC, title ASC").all() as unknown as PaperRow[];
  return rows.map(toPaper);
}

export function isStatus(value: unknown): value is Status {
  return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

/**
 * Changes a paper's status and keeps `read_at` in step with it.
 *
 * `read_at` is set when a paper becomes read, kept if it was already read,
 * and cleared for any other status.
 *
 * Args:
 *   db: The open database.
 *   id: The paper's arXiv id.
 *   status: The new status.
 *
 * Returns:
 *   The updated paper, or undefined if no paper has that id.
 */
export function setStatus(db: DatabaseSync, id: string, status: Status): Paper | undefined {
  db.prepare(
    `UPDATE papers
     SET read_at = CASE
           WHEN ? <> 'read' THEN NULL
           WHEN status = 'read' AND read_at IS NOT NULL THEN read_at
           ELSE ?
         END,
         status = ?
     WHERE id = ?`,
  ).run(status, new Date().toISOString(), status, id);
  const row = db.prepare("SELECT * FROM papers WHERE id = ?").get(id) as PaperRow | undefined;
  return row ? toPaper(row) : undefined;
}
