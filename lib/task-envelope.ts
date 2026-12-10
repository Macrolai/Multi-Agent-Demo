import { WORKER_ORDER, type AgentKey } from "@/lib/agents";
import type { DB } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";

/**
 * T3：强制任务信封（Task Envelope）与 Handoff 契约。
 *
 * 信封是任务进入执行队列前必须完整的事实：负责人、输入、预期产物、依赖、
 * 验收条件、失败接管人、预算/超时、审批要求。任何一个必填项缺失，
 * 任务都不得被创建或领取；拒绝原因以结构化 issue 列表落库并写入事件。
 */

export type FailureTakeoverKey = Exclude<AgentKey, "macro"> | "macro";
export type WorkerKey = Exclude<AgentKey, "macro">;

export const DEFAULT_TASK_TIMEOUT_MS = 10 * 60_000;
export const MIN_TASK_TIMEOUT_MS = 1;
export const MAX_TASK_TIMEOUT_MS = 24 * 60 * 60_000;
export const MAX_TASK_ATTEMPTS = 10;

export interface TaskBudget {
  /** 单次 Attempt 的执行预算（毫秒）。 */
  timeoutMs: number;
  /** 任务级最大 Attempt 数。 */
  maxAttempts: number;
}

export interface TaskEnvelope {
  owner: WorkerKey;
  /** 输入：任务目标与执行说明，两者都不能为空。 */
  goal: string;
  instructions: string;
  expectedArtifacts: string[];
  acceptanceCriteria: string[];
  dependsOn: string[];
  failureTakeover: FailureTakeoverKey;
  budget: TaskBudget;
  requiresApproval: boolean;
}

/** 原始候选字段；来自计划、数据库行或外部调用方，允许缺省后再校验。 */
export interface TaskEnvelopeCandidate {
  owner?: string | null;
  goal?: string | null;
  instructions?: string | null;
  expectedArtifacts?: unknown;
  acceptanceCriteria?: unknown;
  dependsOn?: unknown;
  failureTakeover?: string | null;
  timeoutMs?: number | null;
  maxAttempts?: number | null;
  requiresApproval?: unknown;
}

export type EnvelopeIssueCode =
  | "owner_missing"
  | "owner_unknown"
  | "inputs_missing"
  | "expected_artifacts_missing"
  | "expected_artifacts_invalid"
  | "acceptance_criteria_missing"
  | "acceptance_criteria_invalid"
  | "failure_takeover_missing"
  | "failure_takeover_unknown"
  | "depends_on_invalid"
  | "budget_invalid"
  | "approval_invalid";

export interface EnvelopeIssue {
  path: string;
  code: EnvelopeIssueCode;
  message: string;
}

export class TaskEnvelopeError extends Error {
  readonly code = "task_envelope_invalid";
  readonly issues: EnvelopeIssue[];

  constructor(issues: EnvelopeIssue[], message?: string) {
    super(message ?? issues[0]?.message ?? "任务信封缺少必填字段");
    this.name = "TaskEnvelopeError";
    this.issues = issues;
  }

  toJSON(): { error: string; message: string; issues: EnvelopeIssue[] } {
    return { error: this.code, message: this.message, issues: this.issues };
  }
}

function isWorkerKey(value: string): value is WorkerKey {
  return (WORKER_ORDER as string[]).includes(value);
}

function isTakeoverKey(value: string): value is FailureTakeoverKey {
  return value === "macro" || isWorkerKey(value);
}

function stringList(
  value: unknown,
  path: string,
  missingCode: EnvelopeIssueCode,
  invalidCode: EnvelopeIssueCode,
  issues: EnvelopeIssue[],
): string[] {
  if (value === undefined || value === null) {
    issues.push({ path, code: missingCode, message: `缺少 ${path}` });
    return [];
  }
  if (!Array.isArray(value) || value.length === 0) {
    issues.push({ path, code: missingCode, message: `${path} 不能为空` });
    return [];
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      issues.push({
        path,
        code: invalidCode,
        message: `${path} 必须是非空字符串数组`,
      });
      return [];
    }
    result.push(item.trim());
  }
  return result;
}

export function collectTaskEnvelopeIssues(
  candidate: TaskEnvelopeCandidate,
): EnvelopeIssue[] {
  const issues: EnvelopeIssue[] = [];

  const owner = typeof candidate.owner === "string" ? candidate.owner.trim() : "";
  if (!owner) {
    issues.push({ path: "owner", code: "owner_missing", message: "缺少任务负责人" });
  } else if (!isWorkerKey(owner)) {
    issues.push({
      path: "owner",
      code: "owner_unknown",
      message: `未知负责人「${owner}」，可用：${WORKER_ORDER.join("、")}`,
    });
  }

  const goal = typeof candidate.goal === "string" ? candidate.goal.trim() : "";
  const instructions =
    typeof candidate.instructions === "string" ? candidate.instructions.trim() : "";
  if (!goal || !instructions) {
    issues.push({
      path: "inputs",
      code: "inputs_missing",
      message: "缺少任务输入（goal 与 instructions 都必须非空）",
    });
  }

  stringList(
    candidate.expectedArtifacts,
    "expectedArtifacts",
    "expected_artifacts_missing",
    "expected_artifacts_invalid",
    issues,
  );
  stringList(
    candidate.acceptanceCriteria,
    "acceptanceCriteria",
    "acceptance_criteria_missing",
    "acceptance_criteria_invalid",
    issues,
  );

  const takeover =
    typeof candidate.failureTakeover === "string"
      ? candidate.failureTakeover.trim()
      : "";
  if (!takeover) {
    issues.push({
      path: "failureTakeover",
      code: "failure_takeover_missing",
      message: "缺少失败接管人",
    });
  } else if (!isTakeoverKey(takeover)) {
    issues.push({
      path: "failureTakeover",
      code: "failure_takeover_unknown",
      message: `未知失败接管人「${takeover}」，可用：macro、${WORKER_ORDER.join("、")}`,
    });
  }

  if (candidate.dependsOn !== undefined) {
    if (
      !Array.isArray(candidate.dependsOn) ||
      candidate.dependsOn.some((item) => typeof item !== "string" || !item.trim())
    ) {
      issues.push({
        path: "dependsOn",
        code: "depends_on_invalid",
        message: "dependsOn 必须是非空字符串数组",
      });
    }
  }

  const timeoutMs = candidate.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_TASK_TIMEOUT_MS ||
    timeoutMs > MAX_TASK_TIMEOUT_MS
  ) {
    issues.push({
      path: "budget.timeoutMs",
      code: "budget_invalid",
      message: `timeoutMs 必须是 ${MIN_TASK_TIMEOUT_MS}–${MAX_TASK_TIMEOUT_MS} 之间的整数`,
    });
  }
  const maxAttempts = candidate.maxAttempts;
  if (
    typeof maxAttempts !== "number" ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > MAX_TASK_ATTEMPTS
  ) {
    issues.push({
      path: "budget.maxAttempts",
      code: "budget_invalid",
      message: `maxAttempts 必须是 1–${MAX_TASK_ATTEMPTS} 之间的整数`,
    });
  }

  if (typeof candidate.requiresApproval !== "boolean") {
    issues.push({
      path: "requiresApproval",
      code: "approval_invalid",
      message: "requiresApproval 必须是布尔值",
    });
  }

  return issues;
}

/** 校验并返回完整信封；任何必填项缺失都会抛出结构化错误。 */
export function validateTaskEnvelope(candidate: TaskEnvelopeCandidate): TaskEnvelope {
  const issues = collectTaskEnvelopeIssues(candidate);
  if (issues.length > 0) throw new TaskEnvelopeError(issues);
  return {
    owner: candidate.owner as WorkerKey,
    goal: (candidate.goal as string).trim(),
    instructions: (candidate.instructions as string).trim(),
    expectedArtifacts: (candidate.expectedArtifacts as string[]).map((item) => item.trim()),
    acceptanceCriteria: (candidate.acceptanceCriteria as string[]).map((item) =>
      item.trim(),
    ),
    dependsOn: (candidate.dependsOn as string[] | undefined) ?? [],
    failureTakeover: candidate.failureTakeover as FailureTakeoverKey,
    budget: {
      timeoutMs: candidate.timeoutMs as number,
      maxAttempts: candidate.maxAttempts as number,
    },
    requiresApproval: candidate.requiresApproval as boolean,
  };
}

export interface TaskEnvelopeRow {
  id: string;
  run_id: string;
  title: string;
  assignee_key: string | null;
  status: string;
  version: number;
  goal_md: string | null;
  instructions_md: string | null;
  acceptance_md: string | null;
  depends_on: string | null;
  expected_artifacts: string | null;
  failure_takeover_key: string | null;
  timeout_ms: number | null;
  max_attempts: number | null;
  requires_approval: number | null;
}

function parseJsonArray(value: string | null): string[] {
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

export function issuesForPersistedTask(row: TaskEnvelopeRow): EnvelopeIssue[] {
  return collectTaskEnvelopeIssues({
    owner: row.assignee_key,
    goal: row.goal_md,
    instructions: row.instructions_md,
    expectedArtifacts: parseJsonArray(row.expected_artifacts),
    acceptanceCriteria: parseJsonArray(row.acceptance_md),
    dependsOn: parseJsonArray(row.depends_on),
    failureTakeover: row.failure_takeover_key,
    timeoutMs: row.timeout_ms,
    maxAttempts: row.max_attempts,
    requiresApproval: row.requires_approval === 1,
  });
}

/**
 * 在创建/领取/恢复入口拒绝不合规任务：任务标记为 failed（validation），
 * 写入 task.contract_rejected 事件，保留结构化 issues 供审计。
 */
export function rejectTaskContract(
  db: DB,
  input: {
    runId: string;
    taskId: string;
    title: string;
    agentKey: string | null;
    issues: EnvelopeIssue[];
  },
): void {
  const first = input.issues[0];
  const message = `任务信封不完整：${first?.message ?? "缺少必填字段"}`;
  db.prepare(
    `UPDATE task
     SET status = 'failed', error_class = 'validation', error_message = ?,
         version = version + 1
     WHERE id = ? AND status IN ('todo', 'ready')`,
  ).run(message, input.taskId);
  appendEvent(db, input.runId, "task.contract_rejected", {
    agentKey: input.agentKey,
    taskId: input.taskId,
    payload: {
      code: "task_envelope_invalid",
      title: input.title,
      issues: input.issues,
    },
  });
}

/**
 * 恢复/调度入口：扫描未开始任务并在执行前校验信封。
 * 返回被拒绝的任务 id；这些任务已标记 failed，不会再进入执行队列。
 */
export function enforceRunTaskEnvelopes(db: DB, runId: string): string[] {
  const rows = db
    .prepare(
      `SELECT * FROM task
       WHERE run_id = ? AND status IN ('todo', 'ready')
       ORDER BY sort_order ASC`,
    )
    .all(runId) as TaskEnvelopeRow[];
  const rejected: string[] = [];
  for (const row of rows) {
    const issues = issuesForPersistedTask(row);
    if (issues.length === 0) continue;
    rejectTaskContract(db, {
      runId,
      taskId: row.id,
      title: row.title,
      agentKey: row.assignee_key,
      issues,
    });
    rejected.push(row.id);
  }
  return rejected;
}
