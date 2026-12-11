import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import { tableExists } from "@/lib/snapshots";

/**
 * T5：补偿工作流状态机。
 *
 *   pending → running → succeeded
 *                     → failed（重试耗尽，保留现场，可人工重试/放弃）
 *                     → unknown（外部副作用结果未知：不盲目自动重试）
 *
 * 失败、取消与重规划触发的产物补偿走同一账本；幂等键唯一，
 * 重试有上限与退避；进程在补偿执行中崩溃时由恢复扫描标记 unknown。
 */
export type CompensationStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "unknown"
  | "skipped";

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
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  leaseUntil: string | null;
  unknownReason: string | null;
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
  attempts: number | null;
  max_attempts: number | null;
  next_attempt_at: string | null;
  lease_until: string | null;
  unknown_reason: string | null;
  created_at: string;
  updated_at: string;
}

/** 补偿执行器明确报告“外部副作用结果未知”时使用；不得自动重试。 */
export class CompensationUnknownError extends Error {
  readonly code = "compensation_unknown";

  constructor(message: string) {
    super(message);
    this.name = "CompensationUnknownError";
  }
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
    attempts: row.attempts ?? 0,
    maxAttempts: row.max_attempts && row.max_attempts > 0 ? row.max_attempts : 3,
    nextAttemptAt: row.next_attempt_at,
    leaseUntil: row.lease_until,
    unknownReason: row.unknown_reason,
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

export function getCompensation(db: DB, compensationId: string): CompensationAction | null {
  if (!tableExists(db, "compensation_action")) return null;
  const row = db
    .prepare("SELECT * FROM compensation_action WHERE id = ?")
    .get(compensationId) as CompensationRow | undefined;
  return row ? toAction(row) : null;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const COMPENSATION_LEASE_MS = 60_000;

function defaultMaxAttempts(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.ATOMS_COMPENSATION_MAX_ATTEMPTS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 10) : DEFAULT_MAX_ATTEMPTS;
}

export function compensationBackoffMs(attempts: number): number {
  const base = 250 * Math.pow(2, Math.max(0, attempts - 1));
  return Math.round(Math.min(4_000, base));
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
    maxAttempts?: number;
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
        (id, run_id, task_id, attempt_id, kind, status, idempotency_key, payload_json,
         attempts, max_attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.taskId ?? null,
      input.attemptId ?? null,
      input.kind,
      input.idempotencyKey,
      JSON.stringify(input.payload ?? {}),
      input.maxAttempts ?? defaultMaxAttempts(),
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
  throw new CompensationUnknownError(`不支持的补偿类型：${action.kind}`);
};

export interface RunCompensationsResult {
  executed: number;
  failed: number;
  skipped: number;
  unknown: number;
  retried: number;
  actions: CompensationAction[];
}

export interface RunCompensationsOptions {
  executor?: CompensationExecutor;
  now?: Date;
}

function isUnknownResult(result: Record<string, unknown> | null | undefined): boolean {
  return Boolean(result && result.unknown === true);
}

/**
 * 执行待处理补偿。可重试失败会按退避重新排队；达到上限后保留 failed；
 * 外部结果未知保留 unknown，不自动重试。成功与失败都写结构化事件。
 */
export async function runCompensations(
  db: DB,
  runId: string,
  options: RunCompensationsOptions = {},
): Promise<RunCompensationsResult> {
  const executor = options.executor ?? defaultExecutor;
  const now = options.now ?? new Date();
  const actions = listCompensationsForRun(db, runId).filter(
    (action) =>
      action.status === "pending" &&
      (action.nextAttemptAt === null || new Date(action.nextAttemptAt) <= now),
  );
  let executed = 0;
  let failed = 0;
  let unknown = 0;
  let retried = 0;
  const leaseUntil = new Date(now.getTime() + COMPENSATION_LEASE_MS).toISOString();

  for (const action of actions) {
    const claimed = db
      .prepare(
        `UPDATE compensation_action
         SET status = 'running', attempts = attempts + 1, lease_until = ?, updated_at = ?
         WHERE id = ? AND status = 'pending' AND attempts < max_attempts`,
      )
      .run(leaseUntil, nowIso(), action.id);
    if (claimed.changes !== 1) {
      // 已达到重试上限的遗留 pending 动作收敛为 failed，而不是静默停留在待处理。
      const current = getCompensation(db, action.id);
      if (current && current.status === "pending" && current.attempts >= current.maxAttempts) {
        db.prepare(
          `UPDATE compensation_action
           SET status = 'failed', error_message = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        ).run("补偿重试次数已耗尽", nowIso(), action.id);
        appendEvent(db, runId, "compensation.failed", {
          taskId: action.taskId,
          attemptId: action.attemptId,
          payload: {
            compensationId: action.id,
            kind: action.kind,
            message: "补偿重试次数已耗尽",
            attempts: current.attempts,
          },
        });
        failed += 1;
      }
      continue;
    }

    const attempt = action.attempts + 1;
    try {
      const result = await executor(action);
      if (isUnknownResult(result)) {
        const reason =
          typeof result?.reason === "string" ? result.reason : "外部副作用结果未知";
        db.prepare(
          `UPDATE compensation_action
           SET status = 'unknown', unknown_reason = ?, result_json = ?,
               lease_until = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(reason, JSON.stringify(result ?? {}), nowIso(), action.id);
        appendEvent(db, runId, "compensation.unknown", {
          taskId: action.taskId,
          attemptId: action.attemptId,
          payload: {
            compensationId: action.id,
            kind: action.kind,
            reason,
            attempts: attempt,
          },
        });
        unknown += 1;
        continue;
      }
      if (action.kind === "artifact_cleanup" && typeof action.payload.artifactId === "string") {
        db.prepare("UPDATE artifact SET status = 'skipped' WHERE id = ?").run(
          action.payload.artifactId,
        );
      }
      db.prepare(
        `UPDATE compensation_action
         SET status = 'succeeded', result_json = ?, error_message = NULL,
             lease_until = NULL, next_attempt_at = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(JSON.stringify(result ?? {}), nowIso(), action.id);
      appendEvent(db, runId, "compensation.completed", {
        taskId: action.taskId,
        attemptId: action.attemptId,
        payload: {
          compensationId: action.id,
          kind: action.kind,
          result,
          attempts: attempt,
        },
      });
      executed += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isUnknown = error instanceof CompensationUnknownError;
      if (isUnknown) {
        db.prepare(
          `UPDATE compensation_action
           SET status = 'unknown', unknown_reason = ?, error_message = ?,
               lease_until = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(message, message, nowIso(), action.id);
        appendEvent(db, runId, "compensation.unknown", {
          taskId: action.taskId,
          attemptId: action.attemptId,
          payload: {
            compensationId: action.id,
            kind: action.kind,
            reason: message,
            attempts: attempt,
          },
        });
        unknown += 1;
        continue;
      }

      const maxAttempts = action.maxAttempts;
      if (attempt >= maxAttempts) {
        db.prepare(
          `UPDATE compensation_action
           SET status = 'failed', error_message = ?, lease_until = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(message, nowIso(), action.id);
        appendEvent(db, runId, "compensation.failed", {
          taskId: action.taskId,
          attemptId: action.attemptId,
          payload: {
            compensationId: action.id,
            kind: action.kind,
            message,
            attempts: attempt,
            manual_action_required: true,
          },
        });
        failed += 1;
      } else {
        const nextAt = new Date(now.getTime() + compensationBackoffMs(attempt)).toISOString();
        db.prepare(
          `UPDATE compensation_action
           SET status = 'pending', error_message = ?, next_attempt_at = ?,
               lease_until = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(message, nextAt, nowIso(), action.id);
        appendEvent(db, runId, "compensation.retry_scheduled", {
          taskId: action.taskId,
          attemptId: action.attemptId,
          payload: {
            compensationId: action.id,
            kind: action.kind,
            message,
            attempts: attempt,
            nextAttemptAt: nextAt,
          },
        });
        retried += 1;
      }
    }
  }

  return {
    executed,
    failed,
    skipped: actions.length - executed - failed - unknown - retried,
    unknown,
    retried,
    actions: listCompensationsForRun(db, runId),
  };
}

/**
 * 恢复扫描：执行中崩溃的补偿无法确认外部结果，标记 unknown 并上报，
 * 不自动重试，等待人工确认。
 */
export function recoverStaleCompensations(
  db: DB,
  options: { now?: Date } = {},
): CompensationAction[] {
  if (!tableExists(db, "compensation_action")) return [];
  const now = options.now ?? new Date();
  const rows = db
    .prepare(
      `SELECT * FROM compensation_action
       WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until <= ?`,
    )
    .all(now.toISOString()) as CompensationRow[];
  const recovered: CompensationAction[] = [];
  for (const row of rows) {
    db.prepare(
      `UPDATE compensation_action
       SET status = 'unknown', unknown_reason = ?, lease_until = NULL, updated_at = ?
       WHERE id = ? AND status = 'running'`,
    ).run("补偿执行器中断，外部副作用结果未知", nowIso(), row.id);
    appendEvent(db, row.run_id, "compensation.unknown", {
      taskId: row.task_id,
      attemptId: row.attempt_id,
      payload: {
        compensationId: row.id,
        kind: row.kind,
        reason: "executor_lost",
      },
    });
    const updated = getCompensation(db, row.id);
    if (updated) recovered.push(updated);
  }
  return recovered;
}

/** 人工重试：把 failed/unknown 动作重新排队，重置重试预算。 */
export function retryCompensation(
  db: DB,
  compensationId: string,
  options: { note?: string | null } = {},
): CompensationAction | null {
  const action = getCompensation(db, compensationId);
  if (!action) return null;
  if (action.status !== "failed" && action.status !== "unknown") return action;
  db.prepare(
    `UPDATE compensation_action
     SET status = 'pending', attempts = 0, next_attempt_at = NULL, lease_until = NULL,
         unknown_reason = NULL, error_message = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(nowIso(), compensationId);
  appendEvent(db, action.runId, "compensation.retry_requested", {
    taskId: action.taskId,
    attemptId: action.attemptId,
    payload: {
      compensationId,
      kind: action.kind,
      note: options.note ?? null,
    },
  });
  return getCompensation(db, compensationId);
}

/** 人工放弃：保留现场与原因，不再自动重试。 */
export function abandonCompensation(
  db: DB,
  compensationId: string,
  options: { note?: string | null } = {},
): CompensationAction | null {
  const action = getCompensation(db, compensationId);
  if (!action) return null;
  if (action.status === "succeeded" || action.status === "skipped") return action;
  const note = options.note?.trim() || "人工放弃补偿";
  db.prepare(
    `UPDATE compensation_action
     SET status = 'failed', error_message = ?, lease_until = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(note, nowIso(), compensationId);
  appendEvent(db, action.runId, "compensation.abandoned", {
    taskId: action.taskId,
    attemptId: action.attemptId,
    payload: { compensationId, kind: action.kind, note },
  });
  return getCompensation(db, compensationId);
}

/** 为失败任务已写入的产物登记补偿（幂等）。 */
export function enqueueArtifactCompensations(
  db: DB,
  input: { runId: string; taskId: string; attemptId?: string | null; reason?: string },
): CompensationAction[] {
  if (!tableExists(db, "artifact") || !tableExists(db, "compensation_action")) return [];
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
      payload: {
        artifactId: artifact.id,
        reason: input.reason ?? "task_failed",
      },
    }),
  );
}

/**
 * 失败、取消与重规划的统一补偿入口：为给定任务（默认全部已跳过/失败任务）
 * 登记产物补偿。调用方随后可执行 runCompensations。
 */
export function enqueueRunCompensations(
  db: DB,
  input: {
    runId: string;
    taskIds?: string[];
    reason: "task_failed" | "task_cancelled" | "plan_replaced";
  },
): CompensationAction[] {
  const taskIds =
    input.taskIds ??
    (
      db
        .prepare(
          "SELECT id FROM task WHERE run_id = ? AND status IN ('failed', 'skipped')",
        )
        .all(input.runId) as { id: string }[]
    ).map((row) => row.id);
  const queued: CompensationAction[] = [];
  for (const taskId of taskIds) {
    queued.push(
      ...enqueueArtifactCompensations(db, {
        runId: input.runId,
        taskId,
        reason: input.reason,
      }),
    );
  }
  return queued;
}
