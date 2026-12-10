import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import { tableExists } from "@/lib/snapshots";

/**
 * 阶段 4：补偿工作流（最小实现）。
 * 失败任务已写入的产物不静默保留：登记补偿动作并标记产物为 skipped，
 * 保留文件与审计记录，避免误删用户数据。外部系统的补偿通过 executor 注入。
 */
export type CompensationStatus = "pending" | "succeeded" | "failed" | "skipped";

export interface CompensationAction {
  id: string;
  runId: string;
  taskId: string | null;
  attemptId: string | null;
  kind: string;
  status: CompensationStatus;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

interface CompensationRow {
  id: string;
  run_id: string;
  task_id: string | null;
  attempt_id: string | null;
  kind: string;
  status: CompensationStatus;
  idempotency_key: string;
  payload_json: string;
  result_json: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

function toAction(row: CompensationRow): CompensationAction {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    kind: row.kind,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: row.result_json
      ? (JSON.parse(row.result_json) as Record<string, unknown>)
      : null,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listCompensationsForRun(db: DB, runId: string): CompensationAction[] {
  if (!tableExists(db, "compensation_action")) return [];
  const rows = db
    .prepare("SELECT * FROM compensation_action WHERE run_id = ? ORDER BY created_at ASC")
    .all(runId) as CompensationRow[];
  return rows.map(toAction);
}

export function enqueueCompensation(
  db: DB,
  input: {
    runId: string;
    taskId?: string | null;
    attemptId?: string | null;
    kind: string;
    idempotencyKey: string;
    payload?: Record<string, unknown>;
  },
): CompensationAction {
  const enqueue = db.transaction((): CompensationAction => {
    const existing = db
      .prepare("SELECT * FROM compensation_action WHERE idempotency_key = ?")
      .get(input.idempotencyKey) as CompensationRow | undefined;
    if (existing) return toAction(existing);
    const id = `compensation_${randomUUID()}`;
    const timestamp = nowIso();
    db.prepare(
      `INSERT INTO compensation_action
        (id, run_id, task_id, attempt_id, kind, status, idempotency_key, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.taskId ?? null,
      input.attemptId ?? null,
      input.kind,
      input.idempotencyKey,
      JSON.stringify(input.payload ?? {}),
      timestamp,
      timestamp,
    );
    appendEvent(db, input.runId, "compensation.queued", {
      taskId: input.taskId ?? null,
      attemptId: input.attemptId ?? null,
      payload: { compensationId: id, kind: input.kind },
    });
    return toAction(
      db.prepare("SELECT * FROM compensation_action WHERE id = ?").get(id) as CompensationRow,
    );
  });
  return enqueue.immediate();
}

export type CompensationExecutor = (
  action: CompensationAction,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

const defaultExecutor: CompensationExecutor = (action) => {
  if (action.kind === "artifact_cleanup") {
    const artifactId = action.payload.artifactId;
    if (typeof artifactId !== "string") {
      throw new Error("artifact_cleanup 缺少 artifactId");
    }
    return { artifactId, action: "marked_skipped" };
  }
  throw new Error(`不支持的补偿类型：${action.kind}`);
};

export interface RunCompensationsResult {
  executed: number;
  failed: number;
  skipped: number;
  actions: CompensationAction[];
}

/**
 * 执行待处理补偿。默认只处理已知的 artifact 补偿；
 * 未知类型标记失败并保留现场，等待人工/自定义 executor。
 */
export async function runCompensations(
  db: DB,
  runId: string,
  options: { executor?: CompensationExecutor } = {},
): Promise<RunCompensationsResult> {
  const executor = options.executor ?? defaultExecutor;
  const actions = listCompensationsForRun(db, runId).filter(
    (action) => action.status === "pending",
  );
  let executed = 0;
  let failed = 0;
  for (const action of actions) {
    try {
      const result = await executor(action);
      if (action.kind === "artifact_cleanup" && typeof action.payload.artifactId === "string") {
        db.prepare("UPDATE artifact SET status = 'skipped' WHERE id = ?").run(
          action.payload.artifactId,
        );
      }
      db.prepare(
        `UPDATE compensation_action
         SET status = 'succeeded', result_json = ?, error_message = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(JSON.stringify(result ?? {}), nowIso(), action.id);
      appendEvent(db, runId, "compensation.completed", {
        taskId: action.taskId,
        attemptId: action.attemptId,
        payload: { compensationId: action.id, kind: action.kind, result },
      });
      executed += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.prepare(
        `UPDATE compensation_action
         SET status = 'failed', error_message = ?, updated_at = ?
         WHERE id = ?`,
      ).run(message, nowIso(), action.id);
      appendEvent(db, runId, "compensation.failed", {
        taskId: action.taskId,
        attemptId: action.attemptId,
        payload: { compensationId: action.id, kind: action.kind, message },
      });
      failed += 1;
    }
  }
  return {
    executed,
    failed,
    skipped: actions.length - executed - failed,
    actions: listCompensationsForRun(db, runId),
  };
}

/** 为失败任务已写入的产物登记补偿（幂等）。 */
export function enqueueArtifactCompensations(
  db: DB,
  input: { runId: string; taskId: string; attemptId?: string | null },
): CompensationAction[] {
  const artifacts = db
    .prepare(
      `SELECT id FROM artifact
       WHERE run_id = ? AND task_id = ? AND status IN ('written', 'failed')`,
    )
    .all(input.runId, input.taskId) as { id: string }[];
  return artifacts.map((artifact) =>
    enqueueCompensation(db, {
      runId: input.runId,
      taskId: input.taskId,
      attemptId: input.attemptId ?? null,
      kind: "artifact_cleanup",
      idempotencyKey: `compensate:${input.runId}:${input.taskId}:${artifact.id}`,
      payload: { artifactId: artifact.id },
    }),
  );
}
