import { WORKER_ORDER, type AgentKey } from "@/lib/agents";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import { columnExists } from "@/lib/snapshots";

/**
 * T5：确定性风险分级。
 *
 * 风险只由持久化事实推导：审批要求、外部副作用、敏感数据、token 预算、
 * 失败接管人是否已知、跨租户、关键产物声明与执行预算。同一份事实每次
 * 评估得到相同等级与原因，不依赖提示词或进程内状态。
 *
 * 高风险（high/critical）在执行前必须满足审批要求；该约束不读取任何
 * “跳过审批”的环境变量，因此无法被配置旁路。
 */
export const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const RISK_LEVEL_RANK: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export type RiskReasonCode =
  | "requires_approval"
  | "external_side_effects"
  | "sensitive_data"
  | "high_token_budget"
  | "critical_token_budget"
  | "unknown_takeover"
  | "cross_tenant_data"
  | "missing_expected_artifacts"
  | "long_running_budget";

export interface RiskReason {
  code: RiskReasonCode;
  level: RiskLevel;
  weight: number;
  message: string;
  detail?: Record<string, unknown>;
}

export interface TaskRiskInput {
  taskId: string;
  requiresApproval: boolean;
  externalSideEffects: boolean;
  sensitiveData: boolean;
  tokenBudget: number;
  failureTakeover: string | null;
  expectedArtifacts: string[];
  timeoutMs: number;
  runTenantId: string;
  projectTenantId: string | null;
}

export interface TaskRiskAssessment {
  taskId: string;
  level: RiskLevel;
  score: number;
  reasons: RiskReason[];
  requiresApproval: boolean;
  evaluatedAt: string;
}

export interface RunRiskAssessment {
  runId: string;
  level: RiskLevel;
  score: number;
  reasons: RiskReason[];
  taskLevels: Record<string, RiskLevel>;
  evaluatedAt: string;
}

/** token 预算阈值（确定性常量，不随环境变化）。 */
export const TOKEN_BUDGET_HIGH = 50_000;
export const TOKEN_BUDGET_CRITICAL = 200_000;
/** 超过 30 分钟的单次执行预算视为长任务。 */
export const LONG_RUNNING_TIMEOUT_MS = 30 * 60_000;

const KNOWN_TAKEOVER: ReadonlySet<string> = new Set<string>(["macro", ...WORKER_ORDER]);

function levelForScore(score: number): RiskLevel {
  if (score >= 6) return "critical";
  if (score >= 4) return "high";
  if (score >= 2) return "medium";
  return "low";
}

function parseStringArray(value: string | null | undefined): string[] {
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

/**
 * 纯计算：按固定顺序输出判定原因，保证同一输入可复现。
 * 任意外部副作用、敏感数据或审批要求都足以把任务提升到 high。
 */
export function evaluateTaskRisk(input: TaskRiskInput): TaskRiskAssessment {
  const reasons: RiskReason[] = [];
  if (input.requiresApproval) {
    reasons.push({
      code: "requires_approval",
      level: "high",
      weight: 4,
      message: "任务被标记为需要人工审批",
    });
  }
  if (input.externalSideEffects) {
    reasons.push({
      code: "external_side_effects",
      level: "high",
      weight: 4,
      message: "任务声明会产生外部副作用",
    });
  }
  if (input.sensitiveData) {
    reasons.push({
      code: "sensitive_data",
      level: "high",
      weight: 4,
      message: "任务涉及敏感数据标记",
    });
  }
  if (input.tokenBudget >= TOKEN_BUDGET_CRITICAL) {
    reasons.push({
      code: "critical_token_budget",
      level: "critical",
      weight: 6,
      message: `token 预算 ${input.tokenBudget} 超过临界阈值 ${TOKEN_BUDGET_CRITICAL}`,
      detail: { tokenBudget: input.tokenBudget, threshold: TOKEN_BUDGET_CRITICAL },
    });
  } else if (input.tokenBudget >= TOKEN_BUDGET_HIGH) {
    reasons.push({
      code: "high_token_budget",
      level: "medium",
      weight: 3,
      message: `token 预算 ${input.tokenBudget} 超过高成本阈值 ${TOKEN_BUDGET_HIGH}`,
      detail: { tokenBudget: input.tokenBudget, threshold: TOKEN_BUDGET_HIGH },
    });
  }
  if (!input.failureTakeover || !KNOWN_TAKEOVER.has(input.failureTakeover)) {
    reasons.push({
      code: "unknown_takeover",
      level: "critical",
      weight: 6,
      message: `失败接管人「${input.failureTakeover ?? "空"}」未知，失败后无人可接管`,
      detail: { failureTakeover: input.failureTakeover },
    });
  }
  if (
    input.projectTenantId !== null &&
    input.projectTenantId !== input.runTenantId
  ) {
    reasons.push({
      code: "cross_tenant_data",
      level: "critical",
      weight: 6,
      message: `Run 租户 ${input.runTenantId} 与项目租户 ${input.projectTenantId} 不一致`,
      detail: {
        runTenantId: input.runTenantId,
        projectTenantId: input.projectTenantId,
      },
    });
  }
  if (input.expectedArtifacts.length === 0) {
    reasons.push({
      code: "missing_expected_artifacts",
      level: "medium",
      weight: 2,
      message: "任务没有声明任何关键产物",
    });
  }
  if (input.timeoutMs > LONG_RUNNING_TIMEOUT_MS) {
    reasons.push({
      code: "long_running_budget",
      level: "medium",
      weight: 2,
      message: `单次执行预算 ${input.timeoutMs}ms 超过 ${LONG_RUNNING_TIMEOUT_MS}ms`,
      detail: { timeoutMs: input.timeoutMs },
    });
  }

  const score = reasons.reduce((sum, reason) => sum + reason.weight, 0);
  const level = levelForScore(score);
  return {
    taskId: input.taskId,
    level,
    score,
    reasons,
    requiresApproval: level === "high" || level === "critical",
    evaluatedAt: nowIso(),
  };
}

interface TaskRiskRow {
  id: string;
  run_id: string;
  assignee_key: string | null;
  requires_approval: number | null;
  external_side_effects?: number | null;
  sensitive_data?: number | null;
  token_budget?: number | null;
  failure_takeover_key: string | null;
  expected_artifacts: string | null;
  timeout_ms: number | null;
  risk_level?: string | null;
  risk_reasons_json?: string | null;
}

interface RunRiskRow {
  id: string;
  tenant_id: string | null;
  risk_level?: string | null;
  risk_reasons_json?: string | null;
}

function projectTenantForRun(db: DB, runId: string): string | null {
  const row = db
    .prepare(
      `SELECT project.tenant_id AS tenant_id
       FROM run
       JOIN conversation ON conversation.id = run.conversation_id
       LEFT JOIN project ON project.id = conversation.project_id
       WHERE run.id = ?`,
    )
    .get(runId) as { tenant_id: string | null } | undefined;
  return row?.tenant_id ?? null;
}

/** 读取任务与 Run/项目事实，计算风险（纯函数入口，测试可直接调用）。 */
export function loadTaskRiskInput(db: DB, taskId: string): TaskRiskInput | null {
  const task = db
    .prepare("SELECT * FROM task WHERE id = ?")
    .get(taskId) as TaskRiskRow | undefined;
  if (!task) return null;
  const run = db
    .prepare("SELECT id, tenant_id FROM run WHERE id = ?")
    .get(task.run_id) as RunRiskRow | undefined;
  return {
    taskId: task.id,
    requiresApproval: task.requires_approval === 1,
    externalSideEffects: (task.external_side_effects ?? 0) === 1,
    sensitiveData: (task.sensitive_data ?? 0) === 1,
    tokenBudget: task.token_budget ?? 0,
    failureTakeover: task.failure_takeover_key,
    expectedArtifacts: parseStringArray(task.expected_artifacts),
    timeoutMs: task.timeout_ms ?? 600_000,
    runTenantId: run?.tenant_id ?? "default",
    projectTenantId: projectTenantForRun(db, task.run_id),
  };
}

export function parseRiskReasons(value: string | null | undefined): RiskReason[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RiskReason =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as RiskReason).code === "string" &&
        typeof (item as RiskReason).message === "string",
    );
  } catch {
    return [];
  }
}

/** 只读查询：不写库、不发事件，用于治理查询与页面展示。 */
export function readTaskRisk(db: DB, taskId: string): TaskRiskAssessment | null {
  const input = loadTaskRiskInput(db, taskId);
  return input ? evaluateTaskRisk(input) : null;
}

/** 持久化任务风险；等级或原因变化时写入审计事件。 */
export function refreshTaskRisk(
  db: DB,
  taskId: string,
  options: { env?: Record<string, string | undefined> } = {},
): TaskRiskAssessment | null {
  void options;
  const input = loadTaskRiskInput(db, taskId);
  if (!input) return null;
  const assessment = evaluateTaskRisk(input);
  const hasRiskColumns =
    columnExists(db, "task", "risk_level") &&
    columnExists(db, "task", "risk_reasons_json");
  if (!hasRiskColumns) return assessment;

  const previous = db
    .prepare("SELECT risk_level, risk_reasons_json FROM task WHERE id = ?")
    .get(taskId) as { risk_level: string | null; risk_reasons_json: string | null } | undefined;
  const nextReasons = JSON.stringify(assessment.reasons);
  const changed =
    previous?.risk_level !== assessment.level ||
    (previous?.risk_reasons_json ?? "[]") !== nextReasons;
  if (changed) {
    db.prepare(
      "UPDATE task SET risk_level = ?, risk_reasons_json = ?, risk_scored_at = ? WHERE id = ?",
    ).run(assessment.level, nextReasons, assessment.evaluatedAt, taskId);
    const runId = taskRowRunId(db, taskId);
    const latestAttempt = db
      .prepare("SELECT id FROM task_attempt WHERE task_id = ? ORDER BY attempt_no DESC LIMIT 1")
      .get(taskId) as { id: string } | undefined;
    if (runId) {
      appendEvent(db, runId, "risk.scored", {
        taskId,
        attemptId: latestAttempt?.id ?? null,
        correlationId: `${runId}:${taskId}`,
        payload: {
          riskLevel: assessment.level,
          score: assessment.score,
          reasons: assessment.reasons,
        },
      });
    }
  }
  return assessment;
}

function taskRowRunId(db: DB, taskId: string): string {
  const row = db.prepare("SELECT run_id FROM task WHERE id = ?").get(taskId) as
    | { run_id: string }
    | undefined;
  return row?.run_id ?? "";
}

/** 聚合 Run 风险：取任务最高等级，并附加跨租户等 Run 级信号。 */
export function refreshRunRisk(db: DB, runId: string): RunRiskAssessment | null {
  const run = db
    .prepare("SELECT id, tenant_id FROM run WHERE id = ?")
    .get(runId) as RunRiskRow | undefined;
  if (!run) return null;

  const taskRows = db
    .prepare("SELECT id, risk_level, risk_reasons_json FROM task WHERE run_id = ?")
    .all(runId) as {
    id: string;
    risk_level: string | null;
    risk_reasons_json: string | null;
  }[];
  const taskLevels: Record<string, RiskLevel> = {};
  let level: RiskLevel = "low";
  let score = 0;
  const reasonsByCode = new Map<string, RiskReason>();
  for (const row of taskRows) {
    const taskLevel = (row.risk_level ?? "low") as RiskLevel;
    taskLevels[row.id] = taskLevel;
    if (RISK_LEVEL_RANK[taskLevel] > RISK_LEVEL_RANK[level]) level = taskLevel;
    score = Math.max(score, RISK_LEVEL_RANK[taskLevel] * 2);
    for (const reason of parseRiskReasons(row.risk_reasons_json)) {
      if (!reasonsByCode.has(reason.code)) {
        reasonsByCode.set(reason.code, {
          ...reason,
          detail: { ...(reason.detail ?? {}), taskId: row.id },
        });
      }
    }
  }
  const projectTenant = projectTenantForRun(db, runId);
  if (projectTenant !== null && projectTenant !== (run.tenant_id ?? "default")) {
    const reason: RiskReason = {
      code: "cross_tenant_data",
      level: "critical",
      weight: 6,
      message: `Run 租户 ${run.tenant_id ?? "default"} 与项目租户 ${projectTenant} 不一致`,
      detail: { runTenantId: run.tenant_id, projectTenantId: projectTenant },
    };
    reasonsByCode.set(reason.code, reason);
    level = "critical";
    score = Math.max(score, 6);
  }

  const reasons = Array.from(reasonsByCode.values());
  const assessment: RunRiskAssessment = {
    runId,
    level,
    score,
    reasons,
    taskLevels,
    evaluatedAt: nowIso(),
  };
  const hasRiskColumns =
    columnExists(db, "run", "risk_level") &&
    columnExists(db, "run", "risk_reasons_json");
  if (!hasRiskColumns) return assessment;

  const previous = db
    .prepare("SELECT risk_level, risk_reasons_json FROM run WHERE id = ?")
    .get(runId) as { risk_level: string | null; risk_reasons_json: string | null } | undefined;
  const nextReasons = JSON.stringify(reasons);
  if (
    previous?.risk_level !== assessment.level ||
    (previous?.risk_reasons_json ?? "[]") !== nextReasons
  ) {
    db.prepare(
      "UPDATE run SET risk_level = ?, risk_reasons_json = ?, risk_scored_at = ? WHERE id = ?",
    ).run(assessment.level, nextReasons, assessment.evaluatedAt, runId);
    appendEvent(db, runId, "run.risk_scored", {
      payload: {
        riskLevel: assessment.level,
        score: assessment.score,
        reasons,
      },
    });
  }
  return assessment;
}

export function riskRequiresApproval(level: RiskLevel): boolean {
  return level === "high" || level === "critical";
}

/** 风险等级要求的证据来源；critical 默认要求独立验证。 */
export function riskRequiredEvidenceLevel(
  level: RiskLevel,
  env: Record<string, string | undefined> = process.env,
): "platform_fact" | "independently_verified" {
  if (level === "critical") return "independently_verified";
  if (
    level === "high" &&
    (env.ATOMS_RISK_REQUIRE_INDEPENDENT_HIGH === "1" ||
      env.ATOMS_RISK_REQUIRE_INDEPENDENT_HIGH === "true")
  ) {
    return "independently_verified";
  }
  return "platform_fact";
}

export function maxRiskLevel(...levels: RiskLevel[]): RiskLevel {
  return levels.reduce<RiskLevel>(
    (current, level) =>
      RISK_LEVEL_RANK[level] > RISK_LEVEL_RANK[current] ? level : current,
    "low",
  );
}

export function isKnownTakeoverKey(value: string | null | undefined): value is AgentKey {
  return Boolean(value && KNOWN_TAKEOVER.has(value));
}
