import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

export interface RunEventView {
  seq: number;
  runId: string;
  type: string;
  agentKey: string | null;
  taskId: string | null;
  /** 阶段 1：事件可关联到具体 Attempt 与业务 correlation。 */
  attemptId: string | null;
  correlationId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface EventRow {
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

export function appendEvent(
  db: DB,
  runId: string,
  type: string,
  data: {
    agentKey?: string | null;
    taskId?: string | null;
    attemptId?: string | null;
    correlationId?: string | null;
    payload?: Record<string, unknown>;
  } = {},
): RunEventView {
  const createdAt = nowIso();
  const result = db
    .prepare(
      `INSERT INTO run_event
        (run_id, type, agent_key, task_id, attempt_id, correlation_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      type,
      data.agentKey ?? null,
      data.taskId ?? null,
      data.attemptId ?? null,
      data.correlationId ?? null,
      JSON.stringify(data.payload ?? {}),
      createdAt,
    );
  return {
    seq: Number(result.lastInsertRowid),
    runId,
    type,
    agentKey: data.agentKey ?? null,
    taskId: data.taskId ?? null,
    attemptId: data.attemptId ?? null,
    correlationId: data.correlationId ?? null,
    payload: data.payload ?? {},
    createdAt,
  };
}

export function listRunEvents(db: DB, runId: string, afterSeq = 0, limit = 500): RunEventView[] {
  const rows = db
    .prepare(
      "SELECT * FROM run_event WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
    )
    .all(runId, afterSeq, limit) as EventRow[];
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
