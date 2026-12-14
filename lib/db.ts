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
  // 存储边界：项目产出落本地目录；普通会话产出没有项目，仅由服务端持久化。
  ensureCloudArtifactTable(db);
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
  // 归档：只隐藏列表入口，数据与项目文件夹保持不变。
  ensureColumn(db, "project", "archived_at", "TEXT");
  ensureColumn(db, "conversation", "archived_at", "TEXT");
  ensureColumn(db, "task", "plan_version", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "task", "requires_approval", "INTEGER NOT NULL DEFAULT 0");
  // T3：任务信封（预期产物、失败接管人、单次执行超时）。
  ensureColumn(db, "task", "expected_artifacts", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "task", "failure_takeover_key", "TEXT");
  ensureColumn(db, "task", "timeout_ms", "INTEGER NOT NULL DEFAULT 600000");
  // T4：统一证据账本与完成门禁（additive）；历史 Run 保持 pending，不批量回填。
  ensureColumn(db, "run", "acceptance_status", "TEXT NOT NULL DEFAULT 'pending'");
  ensureColumn(db, "task", "acceptance_status", "TEXT NOT NULL DEFAULT 'pending'");
  // T5：风险分级、审批状态机与补偿重试（additive，旧库自动升级）。
  ensureColumn(db, "run", "risk_level", "TEXT NOT NULL DEFAULT 'low'");
  ensureColumn(db, "run", "risk_reasons_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "run", "risk_scored_at", "TEXT");
  ensureColumn(db, "task", "external_side_effects", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task", "sensitive_data", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task", "token_budget", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task", "risk_level", "TEXT NOT NULL DEFAULT 'low'");
  ensureColumn(db, "task", "risk_reasons_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "task", "risk_scored_at", "TEXT");
  ensureColumn(db, "run_decision", "risk_level", "TEXT");
  ensureColumn(db, "run_decision", "deadline_at", "TEXT");
  ensureColumn(db, "run_decision", "decided_basis", "TEXT");
  ensureColumn(db, "run_decision", "escalation_id", "TEXT");
  ensureColumn(db, "compensation_action", "attempts", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "compensation_action", "max_attempts", "INTEGER NOT NULL DEFAULT 3");
  ensureColumn(db, "compensation_action", "next_attempt_at", "TEXT");
  ensureColumn(db, "compensation_action", "lease_until", "TEXT");
  ensureColumn(db, "compensation_action", "unknown_reason", "TEXT");
  // T7：任务能力声明与真实测试命令（argv 数组）；历史任务默认为空。
  ensureColumn(db, "task", "required_capabilities", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "task", "test_command", "TEXT");
  ensureColumn(db, "task", "test_args_json", "TEXT NOT NULL DEFAULT '[]'");
  backfillTaskEnvelopes(db);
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

/**
 * 旧库的 artifact.project_id 为 NOT NULL，普通会话无法持久化产出。
 * SQLite 不能直接放宽约束，按 12 步迁移重建表；关闭外键以保留 file_write_log 关联。
 */
function ensureCloudArtifactTable(db: DB): void {
  const columns = db.prepare("PRAGMA table_info(artifact)").all() as {
    name: string;
    notnull: number;
  }[];
  const projectId = columns.find((column) => column.name === "project_id");
  if (!projectId || projectId.notnull === 0) return;

  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE artifact_cloud_migration (
          id TEXT PRIMARY KEY,
          project_id TEXT REFERENCES project(id) ON DELETE CASCADE,
          conversation_id TEXT REFERENCES conversation(id) ON DELETE SET NULL,
          run_id TEXT REFERENCES run(id) ON DELETE SET NULL,
          task_id TEXT REFERENCES task(id) ON DELETE SET NULL,
          agent_key TEXT NOT NULL,
          seq INTEGER NOT NULL,
          file_name TEXT NOT NULL,
          relative_path TEXT NOT NULL,
          content_md TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          size INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error_code TEXT,
          last_error_message TEXT,
          written_at TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO artifact_cloud_migration
          (id, project_id, conversation_id, run_id, task_id, agent_key, seq, file_name,
           relative_path, content_md, content_hash, size, status, attempts,
           last_error_code, last_error_message, written_at, created_at)
        SELECT id, project_id, conversation_id, run_id, task_id, agent_key, seq, file_name,
               relative_path, content_md, content_hash, size, status, attempts,
               last_error_code, last_error_message, written_at, created_at
        FROM artifact;
        DROP TABLE artifact;
        ALTER TABLE artifact_cloud_migration RENAME TO artifact;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_path ON artifact(project_id, relative_path);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_artifact_cloud_path
          ON artifact(relative_path) WHERE project_id IS NULL;
      `);
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

function parseStringArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * T3 迁移：历史任务在信封字段引入前创建，升级时补齐确定性默认值，
 * 保证旧 Run 仍可恢复；只补缺失项，不覆盖已有值。
 */
function backfillTaskEnvelopes(db: DB): void {
  const rows = db
    .prepare(
      `SELECT id, title, goal_md, instructions_md, acceptance_md, purpose,
              expected_artifacts, failure_takeover_key, timeout_ms
       FROM task`,
    )
    .all() as {
    id: string;
    title: string;
    goal_md: string | null;
    instructions_md: string | null;
    acceptance_md: string | null;
    purpose: string | null;
    expected_artifacts: string | null;
    failure_takeover_key: string | null;
    timeout_ms: number | null;
  }[];
  if (rows.length === 0) return;
  const update = db.prepare(
    `UPDATE task
     SET goal_md = ?, instructions_md = ?, acceptance_md = ?,
         expected_artifacts = ?, failure_takeover_key = ?, timeout_ms = ?
     WHERE id = ?`,
  );
  const backfill = db.transaction(() => {
    for (const row of rows) {
      const goal = row.goal_md?.trim() ? row.goal_md : row.title;
      const instructions = row.instructions_md?.trim()
        ? row.instructions_md
        : goal;
      const acceptance = parseStringArray(row.acceptance_md);
      const expected = parseStringArray(row.expected_artifacts);
      update.run(
        goal,
        instructions,
        acceptance.length > 0
          ? row.acceptance_md
          : JSON.stringify(["产出完整、可读，并覆盖目标中的明确要求"]),
        expected.length > 0
          ? row.expected_artifacts
          : JSON.stringify([row.purpose?.trim() || row.title]),
        row.failure_takeover_key?.trim() || "macro",
        row.timeout_ms && row.timeout_ms > 0 ? row.timeout_ms : 600000,
        row.id,
      );
    }
  });
  backfill();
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
