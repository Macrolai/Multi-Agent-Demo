import type { DB } from "@/lib/db";
import type { RunEventView } from "@/lib/run-events";
import { tableExists } from "@/lib/snapshots";

/**
 * 阶段 3：事件归档。
 * 把超过保留期的 run_event 原子迁移到 run_event_archive：
 * - 在线事件表保持小体积，SSE/页面读取不受历史膨胀影响；
 * - 归档表保留完整审计字段（含 attempt_id / correlation_id）；
 * - 默认关闭，通过 ATOMS_EVENT_RETENTION_DAYS 开启。
 */
export const DEFAULT_ARCHIVE_BATCH = 5_000;

interface ArchiveRow {
  seq: number;
  run_id: string;
  type: string;
  agent_key: string | null;
  task_id: string | null;
  attempt_id: string | null;
  correlation_id: string | null;
  payload_json: string | null;
  created_at: string;
}

export function archiveEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const days = Number.parseInt(env.ATOMS_EVENT_RETENTION_DAYS ?? "", 10);
  return Number.isFinite(days) && days > 0;
}

export function archiveCutoff(
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): string | null {
  const days = Number.parseInt(env.ATOMS_EVENT_RETENTION_DAYS ?? "", 10);
  if (!Number.isFinite(days) || days <= 0) return null;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

/** 把 before 之前的在线事件归档；runId 可选，用于单 Run 手动归档。 */
export function archiveRunEvents(
  db: DB,
  input: { before: string; runId?: string; limit?: number; now?: Date },
): number {
  if (!tableExists(db, "run_event_archive")) return 0;
  const limit = input.limit ?? DEFAULT_ARCHIVE_BATCH;
  const archivedAt = (input.now ?? new Date()).toISOString();
  const archive = db.transaction(() => {
    const rows = (
      input.runId
        ? db
            .prepare(
              `SELECT * FROM run_event
               WHERE run_id = ? AND created_at < ?
               ORDER BY seq ASC LIMIT ?`,
            )
            .all(input.runId, input.before, limit)
        : db
            .prepare(
              `SELECT * FROM run_event
               WHERE created_at < ?
               ORDER BY seq ASC LIMIT ?`,
            )
            .all(input.before, limit)
    ) as ArchiveRow[];
    if (rows.length === 0) return 0;
    const insert = db.prepare(
      `INSERT OR IGNORE INTO run_event_archive
        (seq, run_id, type, agent_key, task_id, attempt_id, correlation_id,
         payload_json, created_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const remove = db.prepare("DELETE FROM run_event WHERE seq = ?");
    for (const row of rows) {
      insert.run(
        row.seq,
        row.run_id,
        row.type,
        row.agent_key,
        row.task_id,
        row.attempt_id,
        row.correlation_id,
        row.payload_json,
        row.created_at,
        archivedAt,
      );
      remove.run(row.seq);
    }
    return rows.length;
  });
  return archive.immediate();
}

/** 按环境变量保留期归档；未开启或未到阈值时返回 0。 */
export function archiveOldEvents(
  db: DB,
  options: { now?: Date; env?: Record<string, string | undefined>; limit?: number } = {},
): number {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const before = archiveCutoff(env, now);
  if (!before) return 0;
  return archiveRunEvents(db, { before, limit: options.limit, now });
}

export function listArchivedRunEvents(
  db: DB,
  runId: string,
  limit = 5_000,
): RunEventView[] {
  if (!tableExists(db, "run_event_archive")) return [];
  const rows = db
    .prepare(
      `SELECT * FROM run_event_archive WHERE run_id = ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(runId, limit) as ArchiveRow[];
  return rows.map((row) => ({
    seq: row.seq,
    runId: row.run_id,
    type: row.type,
    agentKey: row.agent_key,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    correlationId: row.correlation_id,
    payload: row.payload_json ? (JSON.parse(row.payload_json) as Record<string, unknown>) : {},
    createdAt: row.created_at,
  }));
}

/** 在线 + 归档合并，供审计读取；SSE 仍然只读在线表。 */
export function listAllRunEvents(db: DB, runId: string): RunEventView[] {
  const live = db
    .prepare("SELECT * FROM run_event WHERE run_id = ? ORDER BY seq ASC")
    .all(runId) as ArchiveRow[];
  const toView = (row: ArchiveRow): RunEventView => ({
    seq: row.seq,
    runId: row.run_id,
    type: row.type,
    agentKey: row.agent_key,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    correlationId: row.correlation_id,
    payload: row.payload_json ? (JSON.parse(row.payload_json) as Record<string, unknown>) : {},
    createdAt: row.created_at,
  });
  return [...live.map(toView), ...listArchivedRunEvents(db, runId)].sort((a, b) => a.seq - b.seq);
}

export function countArchivedEvents(db: DB): number {
  if (!tableExists(db, "run_event_archive")) return 0;
  const row = db.prepare("SELECT COUNT(*) AS value FROM run_event_archive").get() as {
    value: number;
  };
  return row.value;
}
