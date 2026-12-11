import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import {
  resolveEscalationFromDecision,
  startEscalation,
} from "@/lib/escalation";
import { recordEvidence } from "@/lib/evidence";
import { appendEvent } from "@/lib/run-events";
import { tableExists } from "@/lib/snapshots";

/**
 * 阶段 4 / T5：waiting_input 审批状态机。
 * 需要审批的任务在创建 Attempt 前生成一条 pending decision，Run 进入 waiting_input；
 * T5 扩展为可追溯状态机：pending → approved | rejected | expired | escalated，
 * 记录审批人、时间、依据与风险等级；超时按策略自动拒绝或升级。
 */
export type DecisionStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "escalated";

export interface RunDecision {
  id: string;
  runId: string;
  taskId: string | null;
  kind: "approval" | "policy" | "escalation";
  status: DecisionStatus;
  question: string;
  risk: string | null;
  options: string[];
  payload: Record<string, unknown>;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  note: string | null;
  riskLevel: string | null;
  deadlineAt: string | null;
  decidedBasis: string | null;
  escalationId: string | null;
}

interface DecisionRow {
  id: string;
  run_id: string;
  task_id: string | null;
  kind: "approval" | "policy" | "escalation";
  status: DecisionStatus;
  question: string;
  risk: string | null;
  options_json: string;
  payload_json: string;
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
  note: string | null;
  risk_level: string | null;
  deadline_at: string | null;
  decided_basis: string | null;
  escalation_id: string | null;
}

function toDecision(row: DecisionRow): RunDecision {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    kind: row.kind,
    status: row.status,
    question: row.question,
    risk: row.risk,
    options: JSON.parse(row.options_json) as string[],
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    note: row.note,
    riskLevel: row.risk_level ?? null,
    deadlineAt: row.deadline_at ?? null,
    decidedBasis: row.decided_basis ?? null,
    escalationId: row.escalation_id ?? null,
  };
}

export function listDecisionsForRun(db: DB, runId: string): RunDecision[] {
  if (!tableExists(db, "run_decision")) return [];
  const rows = db
    .prepare("SELECT * FROM run_decision WHERE run_id = ? ORDER BY requested_at ASC")
    .all(runId) as DecisionRow[];
  return rows.map(toDecision);
}

export function getDecision(db: DB, decisionId: string): RunDecision | null {
  const row = db
    .prepare("SELECT * FROM run_decision WHERE id = ?")
    .get(decisionId) as DecisionRow | undefined;
  return row ? toDecision(row) : null;
}

export function getPendingApproval(
  db: DB,
  runId: string,
  taskId: string,
): RunDecision | null {
  const row = db
    .prepare(
      `SELECT * FROM run_decision
       WHERE run_id = ? AND task_id = ? AND kind = 'approval' AND status = 'pending'
       LIMIT 1`,
    )
    .get(runId, taskId) as DecisionRow | undefined;
  return row ? toDecision(row) : null;
}

export function hasApprovedDecision(db: DB, runId: string, taskId: string): boolean {
  const row = db
    .prepare(
      `SELECT id FROM run_decision
       WHERE run_id = ? AND task_id = ? AND kind = 'approval' AND status = 'approved'
       LIMIT 1`,
    )
    .get(runId, taskId) as { id: string } | undefined;
  return Boolean(row);
}

export interface RequestApprovalInput {
  runId: string;
  taskId: string;
  title: string;
  agentKey: string;
  reason: string;
  payload?: Record<string, unknown>;
  riskLevel?: string | null;
  now?: Date;
  env?: Record<string, string | undefined>;
}

/** 审批超时（毫秒）；配置为 0 时表示关闭自动超时。 */
export function approvalTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = Number.parseInt(env.ATOMS_APPROVAL_TIMEOUT_MS ?? "", 10);
  if (!Number.isFinite(parsed)) return 30 * 60_000;
  if (parsed <= 0) return 0;
  return Math.min(parsed, 24 * 60 * 60_000);
}

/** 幂等：同一任务只保留一条 pending 审批。 */
export function requestApproval(db: DB, input: RequestApprovalInput): RunDecision {
  const env = input.env ?? process.env;
  const now = input.now ?? new Date();
  const timeoutMs = approvalTimeoutMs(env);
  const request = db.transaction((): RunDecision => {
    const existing = getPendingApproval(db, input.runId, input.taskId);
    if (existing) return existing;
    const id = `decision_${randomUUID()}`;
    const requestedAt = now.toISOString();
    const deadlineAt =
      timeoutMs > 0 ? new Date(now.getTime() + timeoutMs).toISOString() : null;
    db.prepare(
      `INSERT INTO run_decision
        (id, run_id, task_id, kind, status, question, risk, options_json,
         payload_json, requested_at, risk_level, deadline_at)
       VALUES (?, ?, ?, 'approval', 'pending', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.taskId,
      `是否批准 ${input.agentKey} 执行「${input.title}」？`,
      input.reason,
      JSON.stringify(["approve", "reject"]),
      JSON.stringify(input.payload ?? {}),
      requestedAt,
      input.riskLevel ?? null,
      deadlineAt,
    );
    appendEvent(db, input.runId, "approval.requested", {
      agentKey: input.agentKey,
      taskId: input.taskId,
      payload: {
        decisionId: id,
        question: `是否批准 ${input.agentKey} 执行「${input.title}」？`,
        risk: input.reason,
        riskLevel: input.riskLevel ?? null,
        deadlineAt,
      },
    });
    return getDecision(db, id)!;
  });
  return request.immediate();
}

export type DecideResult =
  | { ok: true; decision: RunDecision }
  | { ok: false; code: string; message: string };

/** 人工决策：批准后 Run 回到 running；拒绝后任务以 policy 失败，等待执行器汇总。 */
export function decideRun(
  db: DB,
  decisionId: string,
  input: { status: "approved" | "rejected"; decidedBy?: string | null; note?: string | null },
): DecideResult {
  const decide = db.transaction((): DecideResult => {
    const decision = getDecision(db, decisionId);
    if (!decision) return { ok: false, code: "decision_not_found", message: "决策不存在" };
    if (decision.status !== "pending") {
      return { ok: false, code: "decision_already_decided", message: "该决策已处理" };
    }
    const decidedAt = nowIso();
    db.prepare(
      `UPDATE run_decision
       SET status = ?, decided_at = ?, decided_by = ?, note = ?, decided_basis = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(
      input.status,
      decidedAt,
      input.decidedBy ?? "human",
      input.note ?? null,
      input.note ?? (input.status === "approved" ? "人工批准" : "人工拒绝"),
      decisionId,
    );

    if (decision.kind === "escalation" && decision.escalationId) {
      // T5：升级决策批准后任务回到 todo 续跑；拒绝后进入终态失败。
      resolveEscalationFromDecision(db, {
        escalationId: decision.escalationId,
        approved: input.status === "approved",
        decidedBy: input.decidedBy ?? "human",
        note: input.note ?? null,
      });
    } else if (input.status === "rejected" && decision.taskId) {
      db.prepare(
        `UPDATE task SET status = 'failed', error_class = 'policy',
                error_message = ?, version = version + 1
         WHERE id = ? AND status IN ('todo', 'running')`,
      ).run(input.note?.trim() || "人工审批拒绝", decision.taskId);
      appendEvent(db, decision.runId, "task.failed", {
        taskId: decision.taskId,
        payload: {
          code: "approval_rejected",
          message: input.note?.trim() || "人工审批拒绝",
          error_class: "policy",
        },
      });
    }
    db.prepare(
      "UPDATE run SET status = 'running', error_message = NULL, finished_at = NULL WHERE id = ? AND status = 'waiting_input'",
    ).run(decision.runId);
    appendEvent(db, decision.runId, "approval.decided", {
      taskId: decision.taskId,
      payload: {
        decisionId,
        status: input.status,
        decidedBy: input.decidedBy ?? "human",
        note: input.note ?? null,
        riskLevel: decision.riskLevel,
        kind: decision.kind,
      },
    });
    return { ok: true, decision: getDecision(db, decisionId)! };
  });
  const result = decide.immediate();
  if (result.ok) {
    // T4/T5：审批是证据账本中的事实；原始决策行保持不可变。
    const decision = result.decision;
    try {
      recordEvidence(db, {
        runId: decision.runId,
        taskId: decision.taskId,
        kind: "approval",
        sourceLevel: "platform_fact",
        result: decision.status === "approved" ? "passed" : "failed",
        collector: `human:${decision.decidedBy ?? "human"}`,
        summary: decision.question,
        content: JSON.stringify({
          decisionId: decision.id,
          status: decision.status,
          decidedBy: decision.decidedBy,
          note: decision.note,
          basis: decision.decidedBasis,
          riskLevel: decision.riskLevel,
          escalationId: decision.escalationId,
        }),
        uri: `decision:${decision.id}`,
        evidenceKey: `decision:${decision.id}`,
        metadata: {
          kind: decision.kind,
          decidedAt: decision.decidedAt,
          riskLevel: decision.riskLevel,
        },
      });
    } catch (error) {
      // 审批已落库；证据写入失败只会让门禁保持 blocked，不改变决策结果。
      console.error("approval evidence recording failed", decision.id, error);
    }
  }
  return result;
}

export interface ExpiredApprovalResult {
  decision: RunDecision;
  action: "reject" | "escalate";
}

/**
 * T5：审批超时策略。默认自动拒绝；ATOMS_APPROVAL_TIMEOUT_ACTION=escalate
 * 时转为升级人工决策。只处理普通审批，升级决策由 expireEscalations 收敛。
 */
export function expireDueApprovals(
  db: DB,
  options: {
    now?: Date;
    env?: Record<string, string | undefined>;
  } = {},
): ExpiredApprovalResult[] {
  if (!tableExists(db, "run_decision")) return [];
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const escalate = (env.ATOMS_APPROVAL_TIMEOUT_ACTION ?? "").toLowerCase() === "escalate";
  const rows = db
    .prepare(
      `SELECT * FROM run_decision
       WHERE status = 'pending' AND kind != 'escalation'
         AND deadline_at IS NOT NULL AND deadline_at <= ?`,
    )
    .all(now.toISOString()) as DecisionRow[];

  const expired: ExpiredApprovalResult[] = [];
  for (const row of rows) {
    const decision = toDecision(row);
    const timestamp = now.toISOString();
    const note = "审批超时";
    const finish = db.transaction(() => {
      if (escalate) {
        db.prepare(
          `UPDATE run_decision
           SET status = 'escalated', decided_at = ?, decided_by = 'system',
               note = ?, decided_basis = ?
           WHERE id = ? AND status = 'pending'`,
        ).run(timestamp, note, "审批超时转升级", decision.id);
        if (decision.taskId) {
          startEscalation(db, {
            runId: decision.runId,
            taskId: decision.taskId,
            reason: `${note}：${decision.question}`,
            errorClass: "policy",
            errorCode: "approval_timeout",
            now,
            env,
          });
        }
        appendEvent(db, decision.runId, "approval.escalated", {
          taskId: decision.taskId,
          payload: {
            decisionId: decision.id,
            status: "escalated",
            deadlineAt: decision.deadlineAt,
            riskLevel: decision.riskLevel,
          },
        });
      } else {
        db.prepare(
          `UPDATE run_decision
           SET status = 'expired', decided_at = ?, decided_by = 'system',
               note = ?, decided_basis = ?
           WHERE id = ? AND status = 'pending'`,
        ).run(timestamp, note, "审批超时自动拒绝", decision.id);
        if (decision.taskId) {
          db.prepare(
            `UPDATE task
             SET status = 'failed', error_class = 'policy', error_message = ?, version = version + 1
             WHERE id = ? AND status IN ('todo', 'running')`,
          ).run(note, decision.taskId);
          appendEvent(db, decision.runId, "task.failed", {
            taskId: decision.taskId,
            payload: {
              code: "approval_expired",
              message: note,
              error_class: "policy",
            },
          });
        }
        const runUpdate = db
          .prepare(
            `UPDATE run SET status = 'failed', error_message = ?, finished_at = ?
             WHERE id = ? AND status IN ('waiting_input', 'running')`,
          )
          .run(note, timestamp, decision.runId);
        if (runUpdate.changes === 1) {
          appendEvent(db, decision.runId, "run.failed", {
            payload: {
              error_code: "approval_expired",
              error_class: "policy",
              decisionId: decision.id,
              message: note,
            },
          });
        }
        appendEvent(db, decision.runId, "approval.expired", {
          taskId: decision.taskId,
          payload: {
            decisionId: decision.id,
            status: "expired",
            deadlineAt: decision.deadlineAt,
            riskLevel: decision.riskLevel,
          },
        });
      }
      try {
        recordEvidence(db, {
          runId: decision.runId,
          taskId: decision.taskId,
          kind: "approval",
          sourceLevel: "platform_fact",
          result: "failed",
          collector: "system:approval_timeout",
          summary: note,
          content: JSON.stringify({
            decisionId: decision.id,
            status: escalate ? "escalated" : "expired",
            reason: "approval_timeout",
          }),
          uri: `decision:${decision.id}`,
          evidenceKey: `decision:${decision.id}`,
          metadata: {
            kind: decision.kind,
            riskLevel: decision.riskLevel,
            expiredAt: timestamp,
          },
        });
      } catch (error) {
        console.error("approval expiry evidence failed", decision.id, error);
      }
    });
    finish.immediate();
    const updated = getDecision(db, decision.id);
    if (updated) expired.push({ decision: updated, action: escalate ? "escalate" : "reject" });
  }
  return expired;
}
