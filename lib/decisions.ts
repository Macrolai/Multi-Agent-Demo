import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { recordEvidence } from "@/lib/evidence";
import { appendEvent } from "@/lib/run-events";
import { tableExists } from "@/lib/snapshots";

/**
 * 阶段 4：waiting_input 审批 / 策略门禁。
 * 需要审批的任务在创建 Attempt 前生成一条 pending decision，Run 进入 waiting_input；
 * 批准后恢复执行，拒绝后任务以 policy 错误失败并由执行器补汇总。
 */
export type DecisionStatus = "pending" | "approved" | "rejected" | "expired";

export interface RunDecision {
  id: string;
  runId: string;
  taskId: string | null;
  kind: "approval" | "policy";
  status: DecisionStatus;
  question: string;
  risk: string | null;
  options: string[];
  payload: Record<string, unknown>;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  note: string | null;
}

interface DecisionRow {
  id: string;
  run_id: string;
  task_id: string | null;
  kind: "approval" | "policy";
  status: DecisionStatus;
  question: string;
  risk: string | null;
  options_json: string;
  payload_json: string;
  requested_at: string;
  decided_at: string | null;
  decided_by: string | null;
  note: string | null;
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
}

/** 幂等：同一任务只保留一条 pending 审批。 */
export function requestApproval(db: DB, input: RequestApprovalInput): RunDecision {
  const request = db.transaction((): RunDecision => {
    const existing = getPendingApproval(db, input.runId, input.taskId);
    if (existing) return existing;
    const id = `decision_${randomUUID()}`;
    const requestedAt = nowIso();
    db.prepare(
      `INSERT INTO run_decision
        (id, run_id, task_id, kind, status, question, risk, options_json,
         payload_json, requested_at)
       VALUES (?, ?, ?, 'approval', 'pending', ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.taskId,
      `是否批准 ${input.agentKey} 执行「${input.title}」？`,
      input.reason,
      JSON.stringify(["approve", "reject"]),
      JSON.stringify(input.payload ?? {}),
      requestedAt,
    );
    appendEvent(db, input.runId, "approval.requested", {
      agentKey: input.agentKey,
      taskId: input.taskId,
      payload: {
        decisionId: id,
        question: `是否批准 ${input.agentKey} 执行「${input.title}」？`,
        risk: input.reason,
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
       SET status = ?, decided_at = ?, decided_by = ?, note = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(input.status, decidedAt, input.decidedBy ?? "human", input.note ?? null, decisionId);

    if (input.status === "rejected" && decision.taskId) {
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
      },
    });
    return { ok: true, decision: getDecision(db, decisionId)! };
  });
  const result = decide.immediate();
  if (result.ok) {
    // T4：审批是证据账本中的事实；原始决策行保持不可变。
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
        }),
        uri: `decision:${decision.id}`,
        evidenceKey: `decision:${decision.id}`,
        metadata: { kind: decision.kind, decidedAt: decision.decidedAt },
      });
    } catch (error) {
      // 审批已落库；证据写入失败只会让门禁保持 blocked，不改变决策结果。
      console.error("approval evidence recording failed", decision.id, error);
    }
  }
  return result;
}
