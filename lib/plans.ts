import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { insertPlanTasks, planTasksSnapshot, validatePlanTasks } from "@/lib/plan-tasks";
import type { PlanOutcome } from "@/lib/planning";
import { TaskEnvelopeError, type EnvelopeIssue } from "@/lib/task-envelope";
import { appendEvent } from "@/lib/run-events";
import { tableExists } from "@/lib/snapshots";

/**
 * 阶段 4：计划版本与有界重规划。
 * - 每次计划替换产生新的 run_plan 版本，旧版本保留审计；
 * - 未开始的 todo 任务被清理/跳过，已完成 Attempt 与产物保持不可变；
 * - 版本数受 ATOMS_MAX_PLAN_VERSIONS 限制，超过上限拒绝重规划。
 */
export interface RunPlanVersion {
  id: string;
  runId: string;
  version: number;
  status: string;
  source: string;
  title: string;
  rationale: string | null;
  replacesVersion: number | null;
  tasks: ReturnType<typeof planTasksSnapshot>;
  createdAt: string;
}

interface PlanRow {
  id: string;
  run_id: string;
  version: number;
  status: string;
  source: string;
  title: string;
  rationale: string | null;
  replaces_version: number | null;
  tasks_json: string;
  created_at: string;
}

function toPlan(row: PlanRow): RunPlanVersion {
  return {
    id: row.id,
    runId: row.run_id,
    version: row.version,
    status: row.status,
    source: row.source,
    title: row.title,
    rationale: row.rationale,
    replacesVersion: row.replaces_version,
    tasks: JSON.parse(row.tasks_json) as RunPlanVersion["tasks"],
    createdAt: row.created_at,
  };
}

export function listPlanVersions(db: DB, runId: string): RunPlanVersion[] {
  if (!tableExists(db, "run_plan")) return [];
  const rows = db
    .prepare("SELECT * FROM run_plan WHERE run_id = ? ORDER BY version ASC")
    .all(runId) as PlanRow[];
  return rows.map(toPlan);
}

export function currentPlanVersion(db: DB, runId: string): number {
  const row = db
    .prepare("SELECT MAX(version) AS value FROM run_plan WHERE run_id = ?")
    .get(runId) as { value: number | null } | undefined;
  if (row?.value) return row.value;
  const run = db.prepare("SELECT plan_version FROM run WHERE id = ?").get(runId) as
    | { plan_version: number }
    | undefined;
  return run?.plan_version ?? 1;
}

export function maxPlanVersions(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = Number.parseInt(env.ATOMS_MAX_PLAN_VERSIONS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 10) : 3;
}

function recordPlanRow(
  db: DB,
  input: {
    runId: string;
    version: number;
    source: string;
    title: string;
    rationale?: string | null;
    replacesVersion?: number | null;
    status?: "active" | "superseded";
    planTasks: PlanOutcome["tasks"];
  },
): void {
  db.prepare(
    `INSERT INTO run_plan
      (id, run_id, version, status, source, title, rationale, replaces_version, tasks_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `plan_${randomUUID()}`,
    input.runId,
    input.version,
    input.status ?? "active",
    input.source,
    input.title,
    input.rationale ?? null,
    input.replacesVersion ?? null,
    JSON.stringify(planTasksSnapshot(input.planTasks)),
    nowIso(),
  );
}

/** 初始计划（v1）落账；重复调用不会覆盖已有版本。 */
export function initializePlan(
  db: DB,
  runId: string,
  plan: PlanOutcome,
  version = 1,
): void {
  const existing = db
    .prepare("SELECT id FROM run_plan WHERE run_id = ? AND version = ?")
    .get(runId, version) as { id: string } | undefined;
  if (existing) return;
  recordPlanRow(db, {
    runId,
    version,
    source: plan.source,
    title: plan.title,
    rationale: plan.error ?? null,
    planTasks: plan.tasks,
  });
}

export type ReplacePlanResult =
  | { ok: true; version: number; taskIds: string[]; removed: number; kept: number }
  | { ok: false; code: string; message: string; issues?: EnvelopeIssue[] };

export interface ReplacePlanInput {
  runId: string;
  plan: PlanOutcome;
  reason: string;
  maxVersions?: number;
  env?: Record<string, string | undefined>;
}

/**
 * 原子替换计划：旧版本保留，未开始任务清理，新任务写入下一版本。
 * 调用方负责在成功后重新读取任务并触发执行。
 */
export function replacePlan(db: DB, input: ReplacePlanInput): ReplacePlanResult {
  // T3：在修改任何任务之前校验整份计划信封，避免部分写入后才发现不合规。
  try {
    validatePlanTasks(input.plan.tasks);
  } catch (error) {
    if (error instanceof TaskEnvelopeError) {
      return { ok: false, code: error.code, message: error.message, issues: error.issues };
    }
    throw error;
  }
  const replace = db.transaction((): ReplacePlanResult => {
    const run = db
      .prepare("SELECT status, cancel_requested FROM run WHERE id = ?")
      .get(input.runId) as
      | { status: string; cancel_requested: number }
      | undefined;
    if (!run) return { ok: false, code: "run_not_found", message: "执行不存在" };
    if (!["running", "failed", "waiting_input"].includes(run.status)) {
      return {
        ok: false,
        code: "run_not_replannable",
        message: `Run 状态 ${run.status} 不允许重规划`,
      };
    }
    if (run.cancel_requested === 1) {
      return { ok: false, code: "run_cancelled", message: "执行已被用户停止" };
    }
    const current = currentPlanVersion(db, input.runId);
    const limit = input.maxVersions ?? maxPlanVersions(input.env);
    if (current >= limit) {
      return {
        ok: false,
        code: "plan_version_limit",
        message: `已达到计划版本上限（${limit}），不再自动重规划`,
      };
    }

    const existing = db
      .prepare(
        `SELECT t.id, t.status, t.sort_order,
                (SELECT COUNT(*) FROM task_attempt a WHERE a.task_id = t.id) AS attempts
         FROM task t WHERE t.run_id = ? ORDER BY t.sort_order ASC`,
      )
      .all(input.runId) as {
      id: string;
      status: string;
      sort_order: number;
      attempts: number;
    }[];
    let removed = 0;
    let kept = 0;
    let startSortOrder = 0;
    for (const task of existing) {
      startSortOrder = Math.max(startSortOrder, task.sort_order);
      if (!["todo", "skipped", "failed"].includes(task.status)) continue;
      if (task.attempts === 0) {
        db.prepare("DELETE FROM task WHERE id = ?").run(task.id);
        db.prepare(
          `UPDATE agent_message SET state = 'dead_letter', dead_lettered_at = ?, error_message = '计划已替换'
           WHERE to_task_id = ? AND state IN ('pending', 'consumed')`,
        ).run(nowIso(), task.id);
        removed += 1;
      } else {
        db.prepare(
          "UPDATE task SET status = 'skipped', version = version + 1 WHERE id = ?",
        ).run(task.id);
        appendEvent(db, input.runId, "task.skipped", {
          taskId: task.id,
          payload: { reason: "计划已替换", planVersion: current + 1 },
        });
        // 保留失败任务的错误审计，但不再阻塞新计划的执行。
        if (task.status === "failed") {
          db.prepare(
            "UPDATE task SET error_message = COALESCE(error_message, '计划已替换') WHERE id = ?",
          ).run(task.id);
        }
        kept += 1;
      }
    }

    // 旧计划的待审批决策随计划替换失效。
    db.prepare(
      "UPDATE run_decision SET status = 'expired', decided_at = ? WHERE run_id = ? AND status = 'pending'",
    ).run(nowIso(), input.runId);

    const version = current + 1;
    const taskIds = insertPlanTasks(db, {
      runId: input.runId,
      tasks: input.plan.tasks,
      planVersion: version,
      startSortOrder,
    });
    db.prepare(
      "UPDATE run_plan SET status = 'superseded' WHERE run_id = ? AND status = 'active'",
    ).run(input.runId);
    recordPlanRow(db, {
      runId: input.runId,
      version,
      source: input.plan.source,
      title: input.plan.title,
      rationale: input.reason,
      replacesVersion: current,
      planTasks: input.plan.tasks,
    });
    db.prepare(
      `UPDATE run
       SET status = 'running', plan_version = ?, plan_source = ?, plan_error = ?,
           error_message = NULL, finished_at = NULL, cancel_requested = 0
       WHERE id = ?`,
    ).run(version, input.plan.source, input.plan.error ?? null, input.runId);
    appendEvent(db, input.runId, "plan.replaced", {
      payload: {
        fromVersion: current,
        toVersion: version,
        reason: input.reason,
        removedTasks: removed,
        keptTasks: kept,
        taskIds,
      },
    });
    return { ok: true, version, taskIds, removed, kept };
  });
  return replace.immediate();
}
