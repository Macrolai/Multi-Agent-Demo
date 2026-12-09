import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { AGENT_PROFILES, SCHEMA_SQL } from "@/lib/schema";

export type DB = Database.Database;

let singleton: DB | null = null;

export function defaultDbPath(): string {
  return process.env.ATOMS_DB_PATH ?? path.join(process.cwd(), "data", "atoms.db");
}

export function createDatabase(file: string = defaultDbPath()): DB {
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA_SQL);
  ensureColumn(db, "schedule", "at_time", "TEXT");
  seedAgentProfiles(db);
  return db;
}

export function getDb(): DB {
  if (!singleton) singleton = createDatabase();
  return singleton;
}

/** Test helper: drop the process-wide connection so the next getDb() reopens. */
export function resetDbForTests(): void {
  singleton?.close();
  singleton = null;
}

function ensureColumn(db: DB, table: string, column: string, type: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

function seedAgentProfiles(db: DB): void {
  const insert = db.prepare(
    `INSERT INTO agent_profile (key, name, role, color, system_prompt, sort_order)
     VALUES (@key, @name, @role, @color, '', @sortOrder)
     ON CONFLICT(key) DO NOTHING`,
  );
  const seed = db.transaction(() => {
    for (const profile of AGENT_PROFILES) insert.run(profile);
  });
  seed();
}

export function nowIso(): string {
  return new Date().toISOString();
}
