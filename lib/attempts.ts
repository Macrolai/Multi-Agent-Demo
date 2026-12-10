import { createHash, randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import type { ErrorClass } from "@/lib/run-errors";
import {
  issuesForPersistedTask,
  rejectTaskContract,
  type TaskEnvelopeRow,
} from "@/lib/task-envelope";

export type AttemptStatus =
  | "leased"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "lost";

export interface TaskAttempt {
  id: string;
  runId: string;
  taskId: string;
  attemptNo: number;
  workerId: string;
  status: AttemptStatus;
  errorClass: ErrorClass | null;
  errorCode: string | null;
  errorMessage: string | null;
  idempotencyKey: string;
  fencingToken: number;
  leaseUntil: string | null;
  heartbeatAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

interface AttemptRow {
  id: string;
  run_id: string;
  task_id: string;
  attempt_no: number;
  worker_id: string;
  status: AttemptStatus;
  error_class: ErrorClass | null;
  error_code: string | null;
  error_message: string | null;
  idempotency_key: string;
  fencing_token: number;
  lease_until: string | null;
  heartbeat_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface TaskCheckpoint {
  id: string;
  runId: string;
  taskId: string | null;
  attemptId: string | null;
  kind: string;
  digest: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface SideEffectRecord {
  id: string;
  runId: string;
  taskId: string | null;
  attemptId: string | null;
  kind: string;
  idempotencyKey: string;
  target: string | null;
  status: string;
  detail: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_LEASE_MS = 60_000;
export const DEFAULT_HEARTBEAT_MS = 10_000;

let cachedWorkerId: string | null = null;

/** 单进程 Worker 的稳定标识；写入 Attempt 以区分执行者。 */
export function getWorkerId(): string {
  if (!cachedWorkerId) {
    cachedWorkerId = `worker_${process.pid}_${randomUUID().slice(0, 8)}`;
  }
  return cachedWorkerId;
}

export function attemptIdempotencyKey(runId: string, taskId: string, attemptNo: number): string {
  return `${runId}:${taskId}:${attemptNo}`;
}

export function taskCorrelationId(runId: string, taskId: string): string {
  return `${runId}:${taskId}`;
}

export function digestText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function parseDependencyIds(value: string | null): string[] {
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

function toAttempt(row: AttemptRow): TaskAttempt {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    attemptNo: row.attempt_no,
    workerId: row.worker_id,
    status: row.status,
    errorClass: row.error_class,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    idempotencyKey: row.idempotency_key,
    fencingToken: row.fencing_token,
    leaseUntil: row.lease_until,
    heartbeatAt: row.heartbeat_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

export function getAttempt(db: DB, attemptId: string): TaskAttempt | null {
  const row = db.prepare("SELECT * FROM task_attempt WHERE id = ?").get(attemptId) as
    | AttemptRow
    | undefined;
  return row ? toAttempt(row) : null;
}

export function listAttemptsForRun(db: DB, runId: string): TaskAttempt[] {
  const rows = db
    .prepare(
      "SELECT * FROM task_attempt WHERE run_id = ? ORDER BY created_at ASC, attempt_no ASC",
    )
    .all(runId) as AttemptRow[];
  return rows.map(toAttempt);
}

export function listAttemptsForTask(db: DB, taskId: string): TaskAttempt[] {
  const rows = db
    .prepare("SELECT * FROM task_attempt WHERE task_id = ? ORDER BY attempt_no ASC")
    .all(taskId) as AttemptRow[];
  return rows.map(toAttempt);
}

export function getActiveAttemptForTask(db: DB, taskId: string): TaskAttempt | null {
  const row = db
    .prepare(
      "SELECT * FROM task_attempt WHERE task_id = ? AND status IN ('leased', 'running') ORDER BY attempt_no DESC LIMIT 1",
    )
    .get(taskId) as AttemptRow | undefined;
  return row ? toAttempt(row) : null;
}

export interface ClaimAttemptInput {
  runId: string;
  taskId: string;
  workerId: string;
  leaseMs?: number;
  now?: Date;
}

/**
 * 原子领取一次 Attempt：校验任务版本与状态、确认无有效 Attempt，
 * 再写入 attempt_no 唯一的领取记录。返回 null 表示被占用或不可领取。
 */
export function claimTaskAttempt(db: DB, input: ClaimAttemptInput): TaskAttempt | null {
  const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
  const now = input.now ?? new Date();
  const attemptId = `attempt_${randomUUID()}`;
  const claim = db.transaction(() => {
    const task = db
      .prepare("SELECT * FROM task WHERE id = ? AND run_id = ?")
      .get(input.taskId, input.runId) as TaskEnvelopeRow | undefined;
    if (!task || (task.status !== "todo" && task.status !== "ready")) return null;
    // T3：领取前校验任务信封；不合规任务直接失败，不产生 Attempt。
    const envelopeIssues = issuesForPersistedTask(task);
    if (envelopeIssues.length > 0) {
      rejectTaskContract(db, {
        runId: input.runId,
        taskId: input.taskId,
        title: task.title,
        agentKey: task.assignee_key,
        issues: envelopeIssues,
      });
      return null;
    }
    // DAG 约束在领取事务内校验：前置任务未全部成功时不可领取。
    for (const dependency of parseDependencyIds(task.depends_on)) {
      const row = db
        .prepare("SELECT status FROM task WHERE id = ? AND run_id = ?")
        .get(dependency, input.runId) as { status: string } | undefined;
      if (!row || row.status !== "done") return null;
    }
    const active = db
      .prepare(
        "SELECT id FROM task_attempt WHERE task_id = ? AND status IN ('leased', 'running')",
      )
      .get(input.taskId) as { id: string } | undefined;
    if (active) return null;

    const last = db
      .prepare("SELECT COALESCE(MAX(attempt_no), 0) AS value FROM task_attempt WHERE task_id = ?")
      .get(input.taskId) as { value: number };
    const attemptNo = last.value + 1;
    if (attemptNo > (task.max_attempts ?? 3)) return null;

    const taken = db
      .prepare(
        `UPDATE task SET status = 'running', version = version + 1
         WHERE id = ? AND run_id = ? AND version = ? AND status IN ('todo', 'ready')`,
      )
      .run(input.taskId, input.runId, task.version);
    if (taken.changes !== 1) return null;

    const timestamp = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseMs).toISOString();
    db.prepare(
      `INSERT INTO task_attempt
        (id, run_id, task_id, attempt_no, worker_id, status, idempotency_key,
         fencing_token, lease_until, heartbeat_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'leased', ?, ?, ?, ?, ?)`,
    ).run(
      attemptId,
      input.runId,
      input.taskId,
      attemptNo,
      input.workerId,
      attemptIdempotencyKey(input.runId, input.taskId, attemptNo),
      attemptNo,
      leaseUntil,
      timestamp,
      timestamp,
    );
    return getAttempt(db, attemptId);
  });
  return claim.immediate();
}

export function beginTaskAttempt(
  db: DB,
  attemptId: string,
  options: { leaseMs?: number; now?: Date } = {},
): TaskAttempt | null {
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  db.prepare(
    `UPDATE task_attempt
     SET status = 'running', started_at = ?, heartbeat_at = ?, lease_until = ?
     WHERE id = ? AND status = 'leased'`,
  ).run(now.toISOString(), now.toISOString(), new Date(now.getTime() + leaseMs).toISOString(), attemptId);
  return getAttempt(db, attemptId);
}

export function heartbeatTaskAttempt(
  db: DB,
  input: { attemptId: string; fencingToken: number; leaseMs?: number; now?: Date },
): boolean {
  const now = input.now ?? new Date();
  const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
  const result = db
    .prepare(
      `UPDATE task_attempt
       SET heartbeat_at = ?, lease_until = ?
       WHERE id = ? AND fencing_token = ? AND status IN ('leased', 'running')`,
    )
    .run(
      now.toISOString(),
      new Date(now.getTime() + leaseMs).toISOString(),
      input.attemptId,
      input.fencingToken,
    );
  return result.changes === 1;
}

export interface CompleteAttemptInput {
  attemptId: string;
  fencingToken: number;
  outputMd: string;
  purpose?: string | null;
}

/** 成功完成：Attempt 与 Task 在同一事务中落库，并写入任务边界 checkpoint。 */
export function completeTaskAttempt(db: DB, input: CompleteAttemptInput): boolean {
  const complete = db.transaction(() => {
    const attempt = getAttempt(db, input.attemptId);
    if (!attempt) return false;
    const result = db
      .prepare(
        `UPDATE task_attempt
         SET status = 'succeeded', finished_at = ?, error_class = NULL,
             error_code = NULL, error_message = NULL
         WHERE id = ? AND fencing_token = ? AND status IN ('leased', 'running')`,
      )
      .run(nowIso(), input.attemptId, input.fencingToken);
    if (result.changes !== 1) return false;
    const task = db
      .prepare(
        `UPDATE task
         SET status = 'done', output_md = ?, error_class = NULL, error_message = NULL,
             version = version + 1
         WHERE id = ?`,
      )
      .run(input.outputMd, attempt.taskId);
    if (task.changes !== 1) throw new Error("task completion lost its row");
    recordCheckpoint(db, {
      runId: attempt.runId,
      taskId: attempt.taskId,
      attemptId: attempt.id,
      kind: "task_completed",
      digest: digestText(input.outputMd),
      payload: {
        attemptNo: attempt.attemptNo,
        idempotencyKey: attempt.idempotencyKey,
        purpose: input.purpose ?? null,
      },
    });
    return true;
  });
  return complete.immediate();
}

export interface FailAttemptInput {
  attemptId: string;
  fencingToken: number;
  status?: "failed" | "timed_out";
  errorClass: ErrorClass;
  errorCode: string;
  errorMessage: string;
}

/** 终态失败：Attempt 失败并终止 Task，保留错误类别供页面和后续重试判断。 */
export function failTaskAttempt(db: DB, input: FailAttemptInput): boolean {
  const fail = db.transaction(() => {
    const attempt = getAttempt(db, input.attemptId);
    if (!attempt) return false;
    const result = db
      .prepare(
        `UPDATE task_attempt
         SET status = ?, finished_at = ?, error_class = ?, error_code = ?, error_message = ?
         WHERE id = ? AND fencing_token = ? AND status IN ('leased', 'running')`,
      )
      .run(
        input.status ?? "failed",
        nowIso(),
        input.errorClass,
        input.errorCode,
        input.errorMessage,
        input.attemptId,
        input.fencingToken,
      );
    if (result.changes !== 1) return false;
    const task = db
      .prepare(
        `UPDATE task
         SET status = 'failed', error_class = ?, error_message = ?, version = version + 1
         WHERE id = ?`,
      )
      .run(input.errorClass, input.errorMessage, attempt.taskId);
    if (task.changes !== 1) throw new Error("task failure lost its row");
    return true;
  });
  return fail.immediate();
}

/** 可重试失败：Attempt 记为失败，Task 回到 todo 等待下一次领取。 */
export function releaseTaskAttemptForRetry(db: DB, input: FailAttemptInput): boolean {
  const release = db.transaction(() => {
    const attempt = getAttempt(db, input.attemptId);
    if (!attempt) return false;
    const result = db
      .prepare(
        `UPDATE task_attempt
         SET status = 'failed', finished_at = ?, error_class = ?, error_code = ?, error_message = ?
         WHERE id = ? AND fencing_token = ? AND status IN ('leased', 'running')`,
      )
      .run(
        nowIso(),
        input.errorClass,
        input.errorCode,
        input.errorMessage,
        input.attemptId,
        input.fencingToken,
      );
    if (result.changes !== 1) return false;
    const task = db
      .prepare(
        `UPDATE task
         SET status = 'todo', error_class = ?, error_message = ?, version = version + 1
         WHERE id = ?`,
      )
      .run(input.errorClass, input.errorMessage, attempt.taskId);
    if (task.changes !== 1) throw new Error("task retry lost its row");
    return true;
  });
  return release.immediate();
}

/** 取消：Attempt 记为 cancelled，Task 记为 skipped。 */
export function cancelTaskAttempt(
  db: DB,
  input: { attemptId: string; fencingToken: number; reason: string },
): boolean {
  const cancel = db.transaction(() => {
    const attempt = getAttempt(db, input.attemptId);
    if (!attempt) return false;
    const result = db
      .prepare(
        `UPDATE task_attempt
         SET status = 'cancelled', finished_at = ?, error_message = ?
         WHERE id = ? AND fencing_token = ? AND status IN ('leased', 'running')`,
      )
      .run(nowIso(), input.reason, input.attemptId, input.fencingToken);
    if (result.changes !== 1) return false;
    db.prepare(
      "UPDATE task SET status = 'skipped', version = version + 1 WHERE id = ?",
    ).run(attempt.taskId);
    return true;
  });
  return cancel.immediate();
}

/** 租约过期：Attempt 记为 lost；有剩余预算时 Task 回到 todo，否则失败。 */
export function loseTaskAttempt(
  db: DB,
  input: { attemptId: string; errorClass: ErrorClass; errorCode: string; errorMessage: string },
): { attempt: TaskAttempt; retry: boolean } | null {
  const lose = db.transaction(() => {
    const attempt = getAttempt(db, input.attemptId);
    if (!attempt) return null;
    const result = db
      .prepare(
        `UPDATE task_attempt
         SET status = 'lost', finished_at = ?, error_class = ?, error_code = ?, error_message = ?
         WHERE id = ? AND status IN ('leased', 'running')`,
      )
      .run(nowIso(), input.errorClass, input.errorCode, input.errorMessage, input.attemptId);
    if (result.changes !== 1) return null;
    const task = db
      .prepare("SELECT max_attempts FROM task WHERE id = ?")
      .get(attempt.taskId) as { max_attempts: number } | undefined;
    if (!task) throw new Error("lost attempt has no task");
    const retry = attempt.attemptNo < task.max_attempts;
    db.prepare(
      retry
        ? `UPDATE task SET status = 'todo', error_class = ?, error_message = ?, version = version + 1 WHERE id = ?`
        : `UPDATE task SET status = 'failed', error_class = ?, error_message = ?, version = version + 1 WHERE id = ?`,
    ).run(input.errorClass, input.errorMessage, attempt.taskId);
    return { attempt: getAttempt(db, input.attemptId)!, retry };
  });
  return lose.immediate();
}

export interface RecoveredAttempt {
  attempt: TaskAttempt;
  retry: boolean;
}

/**
 * 恢复扫描：进程重启后，仍在 running 的 Task 若挂着有效 Attempt，
 * 说明原 Worker 已丢失，将其标记为 lost 并按重试预算决定回 todo 或失败。
 */
export function recoverOrphanedAttempts(
  db: DB,
  runId: string,
  error: { errorClass: ErrorClass; errorCode: string; errorMessage: string },
  options: { workerId?: string; now?: Date } = {},
): RecoveredAttempt[] {
  const now = options.now ?? new Date();
  const tasks = db
    .prepare("SELECT id FROM task WHERE run_id = ? AND status = 'running'")
    .all(runId) as { id: string }[];
  const recovered: RecoveredAttempt[] = [];
  for (const task of tasks) {
    const active = getActiveAttemptForTask(db, task.id);
    if (!active) {
      db.prepare(
        "UPDATE task SET status = 'todo', version = version + 1 WHERE id = ?",
      ).run(task.id);
      continue;
    }
    const leaseActive =
      active.leaseUntil !== null && new Date(active.leaseUntil).getTime() > now.getTime();
    // 同一 Worker 且租约仍有效：说明本进程内还有执行者持有，不能抢占。
    if (options.workerId === active.workerId && leaseActive) continue;
    const lost = loseTaskAttempt(db, {
      attemptId: active.id,
      errorClass: error.errorClass,
      errorCode: error.errorCode,
      errorMessage: error.errorMessage,
    });
    if (lost) recovered.push(lost);
  }
  return recovered;
}

export function recordCheckpoint(
  db: DB,
  input: {
    runId: string;
    taskId?: string | null;
    attemptId?: string | null;
    kind: string;
    digest?: string | null;
    payload?: Record<string, unknown>;
  },
): TaskCheckpoint {
  const id = `checkpoint_${randomUUID()}`;
  const createdAt = nowIso();
  const payload = input.payload ?? {};
  db.prepare(
    `INSERT INTO task_checkpoint (id, run_id, task_id, attempt_id, kind, digest, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.runId,
    input.taskId ?? null,
    input.attemptId ?? null,
    input.kind,
    input.digest ?? null,
    JSON.stringify(payload),
    createdAt,
  );
  return {
    id,
    runId: input.runId,
    taskId: input.taskId ?? null,
    attemptId: input.attemptId ?? null,
    kind: input.kind,
    digest: input.digest ?? null,
    payload,
    createdAt,
  };
}

export function listCheckpointsForRun(db: DB, runId: string): TaskCheckpoint[] {
  const rows = db
    .prepare("SELECT * FROM task_checkpoint WHERE run_id = ? ORDER BY created_at ASC")
    .all(runId) as {
    id: string;
    run_id: string;
    task_id: string | null;
    attempt_id: string | null;
    kind: string;
    digest: string | null;
    payload_json: string | null;
    created_at: string;
  }[];
  return rows.map((row) => ({
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    kind: row.kind,
    digest: row.digest,
    payload: row.payload_json
      ? (JSON.parse(row.payload_json) as Record<string, unknown>)
      : {},
    createdAt: row.created_at,
  }));
}

/** 副作用账本：记录副作用是否已发起/成功，重放时可据此跳过。 */
export function beginSideEffect(
  db: DB,
  input: {
    runId: string;
    taskId?: string | null;
    attemptId?: string | null;
    kind: string;
    idempotencyKey: string;
    target?: string | null;
    detail?: Record<string, unknown>;
  },
): SideEffectRecord {
  const existing = db
    .prepare("SELECT * FROM side_effect_log WHERE idempotency_key = ?")
    .get(input.idempotencyKey) as
    | {
        id: string;
        run_id: string;
        task_id: string | null;
        attempt_id: string | null;
        kind: string;
        idempotency_key: string;
        target: string | null;
        status: string;
        detail_json: string | null;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (existing) {
    return {
      id: existing.id,
      runId: existing.run_id,
      taskId: existing.task_id,
      attemptId: existing.attempt_id,
      kind: existing.kind,
      idempotencyKey: existing.idempotency_key,
      target: existing.target,
      status: existing.status,
      detail: existing.detail_json
        ? (JSON.parse(existing.detail_json) as Record<string, unknown>)
        : {},
      createdAt: existing.created_at,
      updatedAt: existing.updated_at,
    };
  }
  const id = `effect_${randomUUID()}`;
  const timestamp = nowIso();
  db.prepare(
    `INSERT INTO side_effect_log
      (id, run_id, task_id, attempt_id, kind, idempotency_key, target, status,
       detail_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'started', ?, ?, ?)`,
  ).run(
    id,
    input.runId,
    input.taskId ?? null,
    input.attemptId ?? null,
    input.kind,
    input.idempotencyKey,
    input.target ?? null,
    JSON.stringify(input.detail ?? {}),
    timestamp,
    timestamp,
  );
  return {
    id,
    runId: input.runId,
    taskId: input.taskId ?? null,
    attemptId: input.attemptId ?? null,
    kind: input.kind,
    idempotencyKey: input.idempotencyKey,
    target: input.target ?? null,
    status: "started",
    detail: input.detail ?? {},
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function finishSideEffect(
  db: DB,
  input: {
    id: string;
    status: "succeeded" | "failed" | "unknown";
    detail?: Record<string, unknown>;
  },
): void {
  db.prepare(
    "UPDATE side_effect_log SET status = ?, detail_json = ?, updated_at = ? WHERE id = ?",
  ).run(
    input.status,
    JSON.stringify(input.detail ?? {}),
    nowIso(),
    input.id,
  );
}

export type RunLeaseResult = "acquired" | "busy" | "terminal";

export const DEFAULT_RUN_LEASE_MS = 90_000;

/**
 * Run 级编排租约：同一 Run 跨 Worker 只有一个编排者负责规划与调度。
 * 任务级原子领取仍是最终的正确性边界；Run 租约避免两个 Worker 同时规划出重复任务。
 */
export function acquireRunLease(
  db: DB,
  input: { runId: string; workerId: string; leaseMs?: number; now?: Date },
): RunLeaseResult {
  const now = input.now ?? new Date();
  const leaseMs = input.leaseMs ?? DEFAULT_RUN_LEASE_MS;
  const acquire = db.transaction(() => {
    const run = db
      .prepare(
        "SELECT status, orchestrator_id, orchestrator_lease_until FROM run WHERE id = ?",
      )
      .get(input.runId) as
      | { status: string; orchestrator_id: string | null; orchestrator_lease_until: string | null }
      | undefined;
    if (!run) return "terminal" as const;
    if (["done", "failed", "cancelled"].includes(run.status)) return "terminal" as const;
    const leaseActive =
      run.orchestrator_lease_until !== null &&
      new Date(run.orchestrator_lease_until).getTime() > now.getTime();
    if (
      run.orchestrator_id &&
      run.orchestrator_id !== input.workerId &&
      leaseActive
    ) {
      return "busy" as const;
    }
    db.prepare(
      `UPDATE run SET orchestrator_id = ?, orchestrator_lease_until = ?
       WHERE id = ?`,
    ).run(
      input.workerId,
      new Date(now.getTime() + leaseMs).toISOString(),
      input.runId,
    );
    return "acquired" as const;
  });
  return acquire.immediate();
}

export function renewRunLease(
  db: DB,
  input: { runId: string; workerId: string; leaseMs?: number; now?: Date },
): boolean {
  const now = input.now ?? new Date();
  const leaseMs = input.leaseMs ?? DEFAULT_RUN_LEASE_MS;
  const result = db
    .prepare(
      `UPDATE run SET orchestrator_lease_until = ?
       WHERE id = ? AND orchestrator_id = ? AND status = 'running'`,
    )
    .run(new Date(now.getTime() + leaseMs).toISOString(), input.runId, input.workerId);
  return result.changes === 1;
}

export function releaseRunLease(db: DB, runId: string, workerId: string): void {
  db.prepare(
    `UPDATE run SET orchestrator_id = NULL, orchestrator_lease_until = NULL
     WHERE id = ? AND orchestrator_id = ?`,
  ).run(runId, workerId);
}

export function listExpiredAttempts(db: DB, now: Date = new Date()): TaskAttempt[] {
  const rows = db
    .prepare(
      `SELECT * FROM task_attempt
       WHERE status IN ('leased', 'running')
         AND lease_until IS NOT NULL AND lease_until <= ?
       ORDER BY lease_until ASC`,
    )
    .all(now.toISOString()) as AttemptRow[];
  return rows.map(toAttempt);
}

export function listResumableRunIds(db: DB, now: Date = new Date(), limit = 10): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM run
       WHERE status = 'running'
         AND (orchestrator_id IS NULL
              OR orchestrator_lease_until IS NULL
              OR orchestrator_lease_until <= ?)
       ORDER BY rowid ASC
       LIMIT ?`,
    )
    .all(now.toISOString(), limit) as { id: string }[];
  return rows.map((row) => row.id);
}
