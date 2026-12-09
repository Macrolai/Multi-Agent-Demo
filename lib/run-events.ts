import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

export interface RunEventView {
  seq: number;
  runId: string;
  type: string;
  agentKey: string | null;
  taskId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface EventRow {
  seq: number;
  run_id: string;
  type: string;
  agent_key: string | null;
  task_id: string | null;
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
    payload?: Record<string, unknown>;
  } = {},
): RunEventView {
  const createdAt = nowIso();
  const result = db
    .prepare(
      `INSERT INTO run_event (run_id, type, agent_key, task_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      type,
      data.agentKey ?? null,
      data.taskId ?? null,
      JSON.stringify(data.payload ?? {}),
      createdAt,
    );
  return {
    seq: Number(result.lastInsertRowid),
    runId,
    type,
    agentKey: data.agentKey ?? null,
    taskId: data.taskId ?? null,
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
    payload: row.payload_json ? (JSON.parse(row.payload_json) as Record<string, unknown>) : {},
    createdAt: row.created_at,
  }));
}
