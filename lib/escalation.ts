import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { recordEvidence } from "@/lib/evidence";
import { appendEvent } from "@/lib/run-events";
import { evaluateTaskRisk, loadTaskRiskInput, parseRiskReasons, type RiskLevel } from "@/lib/risk";
import { tableExists } from "@/lib/snapshots";

/**
 * T5：超时升级链。
 *
 * 重试耗尽（或租约丢失导致预算耗尽）后：
 *   1. 记录 retry_exhausted；
 *   2. 记录失败接管人 takeover；
 *   3. 高风险任务进入人工决策 waiting_input（低风险默认直接到终态）；
 *   4. 超过决策超时后进入明确终态，而不是无限等待。
 *
 * 每一步都落库并写 run_event（含 task/attempt/correlation），恢复扫描后
 * 仍能还原升级状态。
 */
export const ESCALATION_STAGES = [
  "retry_exhausted",
  "takeover",
  "human_decision",
  "terminal",
] as const;
export type EscalationStage = (typeof ESCALATION_STAGES)[number];

export const ESCALATION_STATUSES = ["open", "waiting_input", "resolved", "terminal"] as const;
export type EscalationStatus = (typeof ESCALATION_STATUSES)[number];

export interface RunEscalation {
  id: string;
  runId: string;
  taskId: string | null;
  attemptId: string | null;
  stage: EscalationStage;
  status: EscalationStatus;
  level: number;
  reason: string;
  errorClass: string | null;
  errorCode: string | null;
  takeoverKey: string | null;
  decisionId: string | null;
  detail: Record<string, unknown>;
  deadlineAt: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface EscalationRow {
  id: string;
  run_id: string;
  task_id: string | null;
  attempt_id: string | null;
  stage: EscalationStage;
  status: EscalationStatus;
  level: number;
  reason: string;
  error_class: string | null;
  error_code: string | null;
  takeover_key: string | null;
  decision_id: string | null;
  detail_json: string;
  deadline_at: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  created_at: string;
  updated_at: string;
}

function toEscalation(row: EscalationRow): RunEscalation {
  let detail: Record<string, unknown> = {};
  try {
    detail = JSON.parse(row.detail_json) as Record<string, unknown>;
  } catch {
    detail = {};
  }
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    stage: row.stage,
    status: row.status,
    level: row.level,
    reason: row.reason,
    errorClass: row.error_class,
    errorCode: row.error_code,
    takeoverKey: row.takeover_key,
    decisionId: row.decision_id,
    detail,
    deadlineAt: row.deadline_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listEscalationsForRun(db: DB, runId: string): RunEscalation[] {
  if (!tableExists(db, "run_escalation")) return [];
  const rows = db
    .prepare("SELECT * FROM run_escalation WHERE run_id = ? ORDER BY created_at ASC")
    .all(runId) as EscalationRow[];
  return rows.map(toEscalation);
}

export function getEscalation(db: DB, escalationId: string): RunEscalation | null {
  if (!tableExists(db, "run_escalation")) return null;
  const row = db
    .prepare("SELECT * FROM run_escalation WHERE id = ?")
    .get(escalationId) as EscalationRow | undefined;
  return row ? toEscalation(row) : null;
}

export function getPendingEscalationForTask(db: DB, taskId: string): RunEscalation | null {
  if (!tableExists(db, "run_escalation")) return null;
  const row = db
    .prepare(
      `SELECT * FROM run_escalation
       WHERE task_id = ? AND status IN ('open', 'waiting_input')
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(taskId) as EscalationRow | undefined;
  return row ? toEscalation(row) : null;
}

export function hasPendingEscalation(db: DB, runId: string): boolean {
  if (!tableExists(db, "run_escalation")) return false;
  const row = db
    .prepare(
      "SELECT id FROM run_escalation WHERE run_id = ? AND status = 'waiting_input' LIMIT 1",
    )
    .get(runId) as { id: string } | undefined;
  return Boolean(row);
}

export function escalationDecisionTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = Number.parseInt(env.ATOMS_ESCALATION_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 24 * 60 * 60_000) : 30 * 60_000;
}

function humanDecisionEnabled(
  level: RiskLevel,
  env: Record<string, string | undefined>,
): boolean {
  if (level === "high" || level === "critical") return true;
  const flag = (env.ATOMS_ESCALATION_HUMAN_DECISION ?? "").toLowerCase();
  return flag === "1" || flag === "true" || flag === "always";
}

function taskRiskLevel(db: DB, taskId: string): RiskLevel {
  const row = db.prepare("SELECT risk_level FROM task WHERE id = ?").get(taskId) as
    | { risk_level: string | null }
    | undefined;
  const persisted = row?.risk_level;
  if (
    persisted === "low" ||
    persisted === "medium" ||
    persisted === "high" ||
    persisted === "critical"
  ) {
    return persisted;
  }
  const input = loadTaskRiskInput(db, taskId);
  return input ? evaluateTaskRisk(input).level : "low";
}

function taskRiskReasons(db: DB, taskId: string) {
  const row = db.prepare("SELECT risk_reasons_json FROM task WHERE id = ?").get(taskId) as
    | { risk_reasons_json: string | null }
    | undefined;
  return parseRiskReasons(row?.risk_reasons_json);
}

export interface StartEscalationInput {
  runId: string;
  taskId: string;
  attemptId?: string | null;
  reason: string;
  errorClass?: string | null;
  errorCode?: string | null;
  now?: Date;
  env?: Record<string, string | undefined>;
}

export interface StartEscalationResult {
  escalation: RunEscalation;
  requiresHuman: boolean;
}

/**
 * 幂等：同一任务已有未结升级时直接返回，不重复生成决策。
 * 返回 requiresHuman=true 时 Run 已切到 waiting_input，任务回到 todo 等待决策。
 */
export function startEscalation(
  db: DB,
  input: StartEscalationInput,
): StartEscalationResult {
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  const timestamp = now.toISOString();

  const existing = getPendingEscalationForTask(db, input.taskId);
  if (existing) {
    return { escalation: existing, requiresHuman: existing.status === "waiting_input" };
  }

  const task = db
    .prepare(
      "SELECT failure_takeover_key, error_class FROM task WHERE id = ?",
    )
    .get(input.taskId) as
    | {
        failure_takeover_key: string | null;
        error_class: string | null;
      }
    | undefined;
  const riskLevel = taskRiskLevel(db, input.taskId);
  const reasons = taskRiskReasons(db, input.taskId);
  const escalationId = `escalation_${randomUUID()}`;
  const takeoverKey = task?.failure_takeover_key ?? null;

  const create = db.transaction((): StartEscalationResult => {
    db.prepare(
      `INSERT INTO run_escalation
        (id, run_id, task_id, attempt_id, stage, status, level, reason,
         error_class, error_code, takeover_key, detail_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'retry_exhausted', 'open', 1, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      escalationId,
      input.runId,
      input.taskId,
      input.attemptId ?? null,
      input.reason,
      input.errorClass ?? task?.error_class ?? null,
      input.errorCode ?? null,
      takeoverKey,
      JSON.stringify({ riskLevel, reasons }),
      timestamp,
      timestamp,
    );
    appendEvent(db, input.runId, "escalation.created", {
      taskId: input.taskId,
      attemptId: input.attemptId ?? null,
      correlationId: `${input.runId}:${input.taskId}`,
      payload: {
        escalationId,
        stage: "retry_exhausted",
        reason: input.reason,
        errorClass: input.errorClass ?? null,
        errorCode: input.errorCode ?? null,
        riskLevel,
      },
    });

    db.prepare(
      `UPDATE run_escalation
       SET stage = 'takeover', takeover_key = ?, updated_at = ?
       WHERE id = ?`,
    ).run(takeoverKey, timestamp, escalationId);
    appendEvent(db, input.runId, "escalation.takeover", {
      taskId: input.taskId,
      attemptId: input.attemptId ?? null,
      correlationId: `${input.runId}:${input.taskId}`,
      payload: { escalationId, stage: "takeover", takeoverKey },
    });

    if (!humanDecisionEnabled(riskLevel, env)) {
      db.prepare(
        `UPDATE run_escalation
         SET stage = 'terminal', status = 'terminal', resolved_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(timestamp, timestamp, escalationId);
      appendEvent(db, input.runId, "escalation.terminal", {
        taskId: input.taskId,
        attemptId: input.attemptId ?? null,
        correlationId: `${input.runId}:${input.taskId}`,
        payload: {
          escalationId,
          stage: "terminal",
          reason: "auto_terminal",
          riskLevel,
        },
      });
      return {
        escalation: getEscalation(db, escalationId)!,
        requiresHuman: false,
      };
    }

    const decisionId = `decision_${randomUUID()}`;
    const deadlineAt = new Date(
      now.getTime() + escalationDecisionTimeoutMs(env),
    ).toISOString();
    const question = `任务「${input.taskId}」重试耗尽，是否允许接管人 ${takeoverKey ?? "未知"} 继续处理？`;
    db.prepare(
      `INSERT INTO run_decision
        (id, run_id, task_id, kind, status, question, risk, options_json,
         payload_json, requested_at, risk_level, deadline_at, escalation_id)
       VALUES (?, ?, ?, 'escalation', 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      decisionId,
      input.runId,
      input.taskId,
      question,
      input.reason,
      JSON.stringify(["approve", "reject"]),
      JSON.stringify({
        escalationId,
        riskLevel,
        reasons,
        takeoverKey,
        reason: input.reason,
        errorClass: input.errorClass ?? null,
        errorCode: input.errorCode ?? null,
      }),
      timestamp,
      riskLevel,
      deadlineAt,
      escalationId,
    );
    db.prepare(
      `UPDATE run_escalation
       SET stage = 'human_decision', status = 'waiting_input', decision_id = ?,
           deadline_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(decisionId, deadlineAt, timestamp, escalationId);
    db.prepare(
      `UPDATE task
       SET status = 'todo', error_class = NULL, error_message = NULL, version = version + 1
       WHERE id = ? AND status IN ('failed', 'running', 'todo')`,
    ).run(input.taskId);
    db.prepare(
      `UPDATE run
       SET status = 'waiting_input', error_message = NULL, finished_at = NULL
       WHERE id = ? AND status IN ('queued', 'running', 'waiting_input')`,
    ).run(input.runId);
    appendEvent(db, input.runId, "escalation.waiting_input", {
      taskId: input.taskId,
      attemptId: input.attemptId ?? null,
      correlationId: `${input.runId}:${input.taskId}`,
      payload: {
        escalationId,
        stage: "human_decision",
        decisionId,
        deadlineAt,
        riskLevel,
        takeoverKey,
      },
    });
    appendEvent(db, input.runId, "approval.requested", {
      taskId: input.taskId,
      attemptId: input.attemptId ?? null,
      correlationId: `${input.runId}:${input.taskId}`,
      payload: {
        decisionId,
        question,
        risk: input.reason,
        riskLevel,
        kind: "escalation",
        deadlineAt,
      },
    });
    return {
      escalation: getEscalation(db, escalationId)!,
      requiresHuman: true,
    };
  });

  return create.immediate();
}

export interface ResolveEscalationInput {
  escalationId: string;
  approved: boolean;
  decidedBy?: string | null;
  note?: string | null;
  now?: Date;
}

/** 人工决策结果落到升级记录：批准回到 todo 续跑，拒绝进入终态失败。 */
export function resolveEscalationFromDecision(
  db: DB,
  input: ResolveEscalationInput,
): RunEscalation | null {
  const escalation = getEscalation(db, input.escalationId);
  if (!escalation) return null;
  const timestamp = (input.now ?? new Date()).toISOString();
  const resolve = db.transaction(() => {
    db.prepare(
      `UPDATE run_escalation
       SET status = ?, stage = ?, resolved_at = ?, resolved_by = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      input.approved ? "resolved" : "terminal",
      input.approved ? "human_decision" : "terminal",
      timestamp,
      input.decidedBy ?? "human",
      timestamp,
      input.escalationId,
    );
    if (escalation.taskId) {
      if (input.approved) {
        // 批准续跑时为新一次 Attempt 留出预算（重试耗尽后 attempt_no 已达上限）。
        db.prepare(
          `UPDATE task
           SET status = 'todo', error_class = NULL, error_message = NULL,
               max_attempts = MAX(max_attempts,
                 (SELECT COALESCE(MAX(attempt_no), 0) + 1 FROM task_attempt WHERE task_id = ?)),
               version = version + 1
           WHERE id = ? AND status IN ('failed', 'todo')`,
        ).run(escalation.taskId, escalation.taskId);
      } else {
        db.prepare(
          `UPDATE task
           SET status = 'failed', error_class = 'policy', error_message = ?, version = version + 1
           WHERE id = ? AND status IN ('todo', 'failed', 'running')`,
        ).run(input.note?.trim() || "升级后被人工拒绝", escalation.taskId);
        appendEvent(db, escalation.runId, "task.failed", {
          taskId: escalation.taskId,
          attemptId: escalation.attemptId,
          correlationId: `${escalation.runId}:${escalation.taskId}`,
          payload: {
            code: "escalation_rejected",
            message: input.note?.trim() || "升级后被人工拒绝",
            error_class: "policy",
          },
        });
      }
    }
    appendEvent(
      db,
      escalation.runId,
      input.approved ? "escalation.resolved" : "escalation.terminal",
      {
        taskId: escalation.taskId,
        attemptId: escalation.attemptId,
        correlationId: escalation.taskId
          ? `${escalation.runId}:${escalation.taskId}`
          : escalation.runId,
        payload: {
          escalationId: escalation.id,
          approved: input.approved,
          decidedBy: input.decidedBy ?? "human",
          note: input.note ?? null,
        },
      },
    );
    return getEscalation(db, input.escalationId);
  });
  return resolve.immediate();
}

export interface ExpiredEscalationResult {
  escalation: RunEscalation;
}

/**
 * 扫描超过决策时限的升级：写入明确终态，任务以 policy 失败，Run 终态失败。
 * 由调度恢复扫描调用，因此进程重启后仍会收敛。
 */
export function expireEscalations(
  db: DB,
  options: { now?: Date } = {},
): ExpiredEscalationResult[] {
  if (!tableExists(db, "run_escalation")) return [];
  const now = options.now ?? new Date();
  const rows = db
    .prepare(
      `SELECT * FROM run_escalation
       WHERE status = 'waiting_input' AND deadline_at IS NOT NULL AND deadline_at <= ?`,
    )
    .all(now.toISOString()) as EscalationRow[];

  const expired: ExpiredEscalationResult[] = [];
  for (const row of rows) {
    const escalation = toEscalation(row);
    const timestamp = now.toISOString();
    const note = "升级决策超时";
    const finish = db.transaction(() => {
      db.prepare(
        `UPDATE run_escalation
         SET stage = 'terminal', status = 'terminal', resolved_at = ?, resolved_by = 'system',
             detail_json = ?, updated_at = ?
         WHERE id = ? AND status = 'waiting_input'`,
      ).run(
        timestamp,
        JSON.stringify({ ...escalation.detail, expired: true, note }),
        timestamp,
        escalation.id,
      );
      if (escalation.taskId) {
        db.prepare(
          `UPDATE task
           SET status = 'failed', error_class = 'policy', error_message = ?, version = version + 1
           WHERE id = ? AND status IN ('todo', 'running', 'failed')`,
        ).run(note, escalation.taskId);
        appendEvent(db, escalation.runId, "task.failed", {
          taskId: escalation.taskId,
          attemptId: escalation.attemptId,
          correlationId: `${escalation.runId}:${escalation.taskId}`,
          payload: {
            code: "escalation_timeout",
            message: note,
            error_class: "policy",
          },
        });
      }
      if (escalation.decisionId) {
        db.prepare(
          `UPDATE run_decision
           SET status = 'expired', decided_at = ?, decided_by = 'system',
               note = COALESCE(note, ?), decided_basis = ?
           WHERE id = ? AND status = 'pending'`,
        ).run(timestamp, note, note, escalation.decisionId);
        try {
          recordEvidence(db, {
            runId: escalation.runId,
            taskId: escalation.taskId,
            attemptId: escalation.attemptId,
            kind: "approval",
            sourceLevel: "platform_fact",
            result: "failed",
            collector: "system:escalation_timeout",
            summary: note,
            content: JSON.stringify({
              decisionId: escalation.decisionId,
              status: "expired",
              reason: "escalation_timeout",
            }),
            uri: `decision:${escalation.decisionId}`,
            evidenceKey: `decision:${escalation.decisionId}`,
            metadata: { kind: "escalation", expiredAt: timestamp },
          });
        } catch (error) {
          console.error("escalation expiry evidence failed", escalation.id, error);
        }
      }
      const runUpdate = db
        .prepare(
          `UPDATE run SET status = 'failed', error_message = ?, finished_at = ?
           WHERE id = ? AND status NOT IN ('done', 'failed', 'cancelled')`,
        )
        .run(note, timestamp, escalation.runId);
      if (runUpdate.changes === 1) {
        appendEvent(db, escalation.runId, "run.failed", {
          payload: {
            error_code: "escalation_timeout",
            error_class: "policy",
            escalationId: escalation.id,
            message: note,
          },
        });
      }
      appendEvent(db, escalation.runId, "escalation.terminal", {
        taskId: escalation.taskId,
        attemptId: escalation.attemptId,
        correlationId: escalation.taskId
          ? `${escalation.runId}:${escalation.taskId}`
          : escalation.runId,
        payload: {
          escalationId: escalation.id,
          stage: "terminal",
          reason: "escalation_timeout",
          decisionId: escalation.decisionId,
        },
      });
    });
    finish.immediate();
    expired.push({ escalation: getEscalation(db, escalation.id)! });
  }
  return expired;
}
