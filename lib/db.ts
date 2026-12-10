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
  ensureColumn(db, "message", "thinking_md", "TEXT");
  ensureColumn(db, "message", "reply_to_message_id", "TEXT");
  ensureColumn(db, "run", "trigger_message_id", "TEXT");
  ensureColumn(db, "run", "plan_source", "TEXT");
  ensureColumn(db, "run_context", "source", "TEXT");
  ensureColumn(db, "run", "plan_error", "TEXT");
  ensureColumn(db, "task", "goal_md", "TEXT");
  ensureColumn(db, "task", "rationale", "TEXT");
  ensureColumn(db, "task", "instructions_md", "TEXT");
  ensureColumn(db, "task", "acceptance_md", "TEXT");
  ensureColumn(db, "task", "depends_on", "TEXT");
  // 阶段 1（可恢复串行执行）：Attempt、租约、checkpoint 与事件关联字段。
  ensureColumn(db, "task", "purpose", "TEXT");
  ensureColumn(db, "task", "version", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task", "max_attempts", "INTEGER NOT NULL DEFAULT 3");
  ensureColumn(db, "task", "error_class", "TEXT");
  ensureColumn(db, "task", "error_message", "TEXT");
  ensureColumn(db, "run_event", "attempt_id", "TEXT");
  ensureColumn(db, "run_event", "correlation_id", "TEXT");
  // 阶段 2（DAG 并发与多 Worker）：Run 级编排租约，保证同一 Run 只有一个编排者。
  ensureColumn(db, "run", "orchestrator_id", "TEXT");
  ensureColumn(db, "run", "orchestrator_lease_until", "TEXT");
  // 阶段 4：租户、计划版本、trace 与用量记账。
  ensureColumn(db, "run", "tenant_id", "TEXT NOT NULL DEFAULT 'default'");
  ensureColumn(db, "run", "plan_version", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "run", "trace_id", "TEXT");
  ensureColumn(db, "run", "usage_recorded", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "project", "tenant_id", "TEXT NOT NULL DEFAULT 'default'");
  ensureColumn(db, "task", "plan_version", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "task", "requires_approval", "INTEGER NOT NULL DEFAULT 0");
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_run_event_attempt ON run_event(attempt_id)",
  );
  seedDefaultTenant(db);
  seedAgentProfiles(db);
  return db;
}

function seedDefaultTenant(db: DB): void {
  db.prepare(
    `INSERT INTO tenant (id, name, monthly_budget_usd, max_concurrent_runs, max_plan_tasks, created_at, updated_at)
     VALUES ('default', '默认租户', 10, 4, 8, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(nowIso(), nowIso());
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
