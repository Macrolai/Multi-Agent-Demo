import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

/**
 * 阶段 3：Run 物化快照。
 * 页面/审计优先读快照，避免每次请求重放整个 Run 的事件；
 * 快照是派生数据，可随时重建，删除后不影响执行主链路。
 */
export interface RunSnapshot {
  runId: string;
  version: number;
  status: string;
  tasks: Array<{
    id: string;
    status: string;
    errorClass: string | null;
    attemptCount: number;
  }>;
  attempts: Array<{
    id: string;
    taskId: string;
    attemptNo: number;
    status: string;
    errorClass: string | null;
  }>;
  messages: Record<string, number>;
  metrics: Record<string, number>;
  createdAt: string;
  updatedAt: string;
}

interface SnapshotRow {
  run_id: string;
  version: number;
  status: string;
  tasks_json: string;
  attempts_json: string;
  messages_json: string;
  metrics_json: string;
  created_at: string;
  updated_at: string;
}

export function tableExists(db: DB, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined;
  return Boolean(row);
}

/** 回滚演练/旧库兼容：读取前确认列存在，缺失时走确定性默认值。 */
export function columnExists(db: DB, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return rows.some((row) => row.name === column);
  } catch {
    return false;
  }
}

function toSnapshot(row: SnapshotRow): RunSnapshot {
  return {
    runId: row.run_id,
    version: row.version,
    status: row.status,
    tasks: JSON.parse(row.tasks_json) as RunSnapshot["tasks"],
    attempts: JSON.parse(row.attempts_json) as RunSnapshot["attempts"],
    messages: JSON.parse(row.messages_json) as Record<string, number>,
    metrics: JSON.parse(row.metrics_json) as Record<string, number>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getRunSnapshot(db: DB, runId: string): RunSnapshot | null {
  if (!tableExists(db, "run_snapshot")) return null;
  const row = db.prepare("SELECT * FROM run_snapshot WHERE run_id = ?").get(runId) as
    | SnapshotRow
    | undefined;
  return row ? toSnapshot(row) : null;
}

/** 从当前 Run/Task/Attempt 状态重建快照；状态未终结也可调用（用于观测）。 */
export function writeRunSnapshotFromDb(db: DB, runId: string): RunSnapshot | null {
  if (!tableExists(db, "run_snapshot")) return null;
  const run = db.prepare("SELECT id, status FROM run WHERE id = ?").get(runId) as
    | { id: string; status: string }
    | undefined;
  if (!run) return null;
  const taskRows = db
    .prepare(
      `SELECT t.id, t.status, t.error_class,
              (SELECT COUNT(*) FROM task_attempt a WHERE a.task_id = t.id) AS attempt_count
       FROM task t WHERE t.run_id = ? ORDER BY t.sort_order ASC`,
    )
    .all(runId) as { id: string; status: string; error_class: string | null; attempt_count: number }[];
  const attemptRows = db
    .prepare(
      `SELECT id, task_id, attempt_no, status, error_class
       FROM task_attempt WHERE run_id = ? ORDER BY created_at ASC`,
    )
    .all(runId) as {
    id: string;
    task_id: string;
    attempt_no: number;
    status: string;
    error_class: string | null;
  }[];
  const messageRows = db
    .prepare("SELECT state, COUNT(*) AS value FROM agent_message WHERE run_id = ? GROUP BY state")
    .all(runId) as { state: string; value: number }[];
  const messages = Object.fromEntries(messageRows.map((row) => [row.state, row.value]));
  const metrics = {
    tasks: taskRows.length,
    tasksDone: taskRows.filter((task) => task.status === "done").length,
    attempts: attemptRows.length,
    attemptsFailed: attemptRows.filter((attempt) => attempt.status === "failed").length,
    attemptsLost: attemptRows.filter((attempt) => attempt.status === "lost").length,
  };

  const existing = db
    .prepare("SELECT version, created_at FROM run_snapshot WHERE run_id = ?")
    .get(runId) as { version: number; created_at: string } | undefined;
  const version = (existing?.version ?? 0) + 1;
  const createdAt = existing?.created_at ?? nowIso();
  const updatedAt = nowIso();
  db.prepare(
    `INSERT INTO run_snapshot
      (run_id, version, status, tasks_json, attempts_json, messages_json, metrics_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id) DO UPDATE SET
       version = excluded.version,
       status = excluded.status,
       tasks_json = excluded.tasks_json,
       attempts_json = excluded.attempts_json,
       messages_json = excluded.messages_json,
       metrics_json = excluded.metrics_json,
       updated_at = excluded.updated_at`,
  ).run(
    runId,
    version,
    run.status,
    JSON.stringify(
      taskRows.map((task) => ({
        id: task.id,
        status: task.status,
        errorClass: task.error_class,
        attemptCount: task.attempt_count,
      })),
    ),
    JSON.stringify(
      attemptRows.map((attempt) => ({
        id: attempt.id,
        taskId: attempt.task_id,
        attemptNo: attempt.attempt_no,
        status: attempt.status,
        errorClass: attempt.error_class,
      })),
    ),
    JSON.stringify(messages),
    JSON.stringify(metrics),
    createdAt,
    updatedAt,
  );
  return getRunSnapshot(db, runId);
}
