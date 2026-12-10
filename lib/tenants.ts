import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

/**
 * 阶段 4：租户、配额与成本记账（最小实现）。
 * - Run 创建时解析 tenant_id（项目所属租户，缺省 default）并检查并发配额与月度预算；
 * - Run 终态时一次性记录 tasks/tokens/估算成本，避免重复记账；
 * - 成本来自正文字符估算（约 4 字符/token），单价由 ATOMS_COST_PER_1K_TOKENS 配置；
 *   真实计费应在模型适配器读取供应商 usage 后替换 estimateRunCost。
 */
export const DEFAULT_TENANT_ID = "default";

export interface Tenant {
  id: string;
  name: string;
  monthlyBudgetUsd: number;
  maxConcurrentRuns: number;
  maxPlanTasks: number;
  createdAt: string;
  updatedAt: string;
}

export interface TenantUsage {
  tenantId: string;
  period: string;
  runs: number;
  tasks: number;
  tokens: number;
  costUsd: number;
  updatedAt: string;
}

interface TenantRow {
  id: string;
  name: string;
  monthly_budget_usd: number;
  max_concurrent_runs: number;
  max_plan_tasks: number;
  created_at: string;
  updated_at: string;
}

interface UsageRow {
  tenant_id: string;
  period: string;
  runs: number;
  tasks: number;
  tokens: number;
  cost_usd: number;
  updated_at: string;
}

function toTenant(row: TenantRow): Tenant {
  return {
    id: row.id,
    name: row.name,
    monthlyBudgetUsd: row.monthly_budget_usd,
    maxConcurrentRuns: row.max_concurrent_runs,
    maxPlanTasks: row.max_plan_tasks,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toUsage(row: UsageRow): TenantUsage {
  return {
    tenantId: row.tenant_id,
    period: row.period,
    runs: row.runs,
    tasks: row.tasks,
    tokens: row.tokens,
    costUsd: row.cost_usd,
    updatedAt: row.updated_at,
  };
}

export function currentPeriod(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function getTenant(db: DB, tenantId: string): Tenant | null {
  const row = db.prepare("SELECT * FROM tenant WHERE id = ?").get(tenantId) as
    | TenantRow
    | undefined;
  return row ? toTenant(row) : null;
}

export function listTenants(db: DB): Tenant[] {
  const rows = db.prepare("SELECT * FROM tenant ORDER BY id ASC").all() as TenantRow[];
  return rows.map(toTenant);
}

export function upsertTenant(
  db: DB,
  input: {
    id: string;
    name: string;
    monthlyBudgetUsd?: number;
    maxConcurrentRuns?: number;
    maxPlanTasks?: number;
  },
): Tenant {
  const timestamp = nowIso();
  db.prepare(
    `INSERT INTO tenant (id, name, monthly_budget_usd, max_concurrent_runs, max_plan_tasks, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       monthly_budget_usd = excluded.monthly_budget_usd,
       max_concurrent_runs = excluded.max_concurrent_runs,
       max_plan_tasks = excluded.max_plan_tasks,
       updated_at = excluded.updated_at`,
  ).run(
    input.id,
    input.name,
    input.monthlyBudgetUsd ?? 10,
    input.maxConcurrentRuns ?? 4,
    input.maxPlanTasks ?? 8,
    timestamp,
    timestamp,
  );
  return getTenant(db, input.id)!;
}

/** 会话 → 项目 → 租户；无项目聊天归入 default。 */
export function resolveTenantId(db: DB, conversationId: string): string {
  const row = db
    .prepare(
      `SELECT p.tenant_id AS tenant_id
       FROM conversation c LEFT JOIN project p ON p.id = c.project_id
       WHERE c.id = ?`,
    )
    .get(conversationId) as { tenant_id: string | null } | undefined;
  return row?.tenant_id ?? DEFAULT_TENANT_ID;
}

export function getTenantUsage(
  db: DB,
  tenantId: string,
  period = currentPeriod(),
): TenantUsage {
  const row = db
    .prepare("SELECT * FROM tenant_usage WHERE tenant_id = ? AND period = ?")
    .get(tenantId, period) as UsageRow | undefined;
  return (
    (row && toUsage(row)) ?? {
      tenantId,
      period,
      runs: 0,
      tasks: 0,
      tokens: 0,
      costUsd: 0,
      updatedAt: nowIso(),
    }
  );
}

function concurrentRunCount(db: DB, tenantId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS value FROM run
       WHERE tenant_id = ? AND status IN ('running', 'waiting_input')`,
    )
    .get(tenantId) as { value: number };
  return row.value;
}

export type QuotaCheck =
  | { ok: true }
  | { ok: false; code: "quota_concurrent" | "budget_exceeded"; message: string };

/**
 * T2：统一的 Run 创建配额错误。所有创建 Run 的入口（正常发送、重试、定时任务）
 * 在配额/预算耗尽时抛出同一类型，调用方据此返回 429 或记录失败，避免旁路。
 */
export class RunQuotaExceededError extends Error {
  readonly code: "quota_concurrent" | "budget_exceeded";
  readonly status = 429;

  constructor(code: "quota_concurrent" | "budget_exceeded", message: string) {
    super(message);
    this.name = "RunQuotaExceededError";
    this.code = code;
  }
}


/** Run 创建前的配额检查：并发 Run 数与当月预算。 */
export function checkTenantQuota(
  db: DB,
  tenantId: string,
  now: Date = new Date(),
): QuotaCheck {
  const tenant = getTenant(db, tenantId);
  if (!tenant) return { ok: true };
  const concurrent = concurrentRunCount(db, tenantId);
  if (concurrent >= tenant.maxConcurrentRuns) {
    return {
      ok: false,
      code: "quota_concurrent",
      message: `租户并发执行已达上限（${tenant.maxConcurrentRuns}），请等待现有任务结束`,
    };
  }
  const usage = getTenantUsage(db, tenantId, currentPeriod(now));
  if (tenant.monthlyBudgetUsd > 0 && usage.costUsd >= tenant.monthlyBudgetUsd) {
    return {
      ok: false,
      code: "budget_exceeded",
      message: `租户本月预算已用尽（$${usage.costUsd.toFixed(2)} / $${tenant.monthlyBudgetUsd}）`,
    };
  }
  return { ok: true };
}

export function estimateTokens(text: string): number {
  return Math.ceil(Array.from(text).length / 4);
}

export function costPer1kTokens(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseFloat(env.ATOMS_COST_PER_1K_TOKENS ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function estimateCost(
  tokens: number,
  env: Record<string, string | undefined> = process.env,
): number {
  return Number(((tokens / 1000) * costPer1kTokens(env)).toFixed(6));
}

/** Run 创建成功后计入当期 runs，供并发/成本报表使用。 */
export function recordRunStarted(db: DB, runId: string, now: Date = new Date()): void {
  const run = db.prepare("SELECT tenant_id FROM run WHERE id = ?").get(runId) as
    | { tenant_id: string }
    | undefined;
  if (!run) return;
  const period = currentPeriod(now);
  db.prepare(
    `INSERT INTO tenant_usage (tenant_id, period, runs, tasks, tokens, cost_usd, updated_at)
     VALUES (?, ?, 1, 0, 0, 0, ?)
     ON CONFLICT(tenant_id, period) DO UPDATE SET
       runs = runs + 1, updated_at = excluded.updated_at`,
  ).run(run.tenant_id, period, nowIso());
}

export interface RecordedUsage {
  tenantId: string;
  period: string;
  name: string;
  tasks: number;
  tokens: number;
  costUsd: number;
  usage: TenantUsage;
  tenant: Tenant | null;
}

/**
 * Run 终态时一次性记账：tasks + tokens + 估算成本。
 * usage_recorded 标记保证重复调用不会重复累计。
 */
export function recordRunUsageOnce(
  db: DB,
  runId: string,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): RecordedUsage | null {
  const record = db.transaction((): RecordedUsage | null => {
    const run = db
      .prepare("SELECT tenant_id, usage_recorded, user_input FROM run WHERE id = ?")
      .get(runId) as
      | { tenant_id: string; usage_recorded: number; user_input: string }
      | undefined;
    if (!run || run.usage_recorded === 1) return null;

    const taskRows = db
      .prepare("SELECT output_md FROM task WHERE run_id = ?")
      .all(runId) as { output_md: string | null }[];
    const messageRows = db
      .prepare("SELECT content_md FROM message WHERE run_id = ?")
      .all(runId) as { content_md: string }[];
    const chars =
      taskRows.reduce((sum, row) => sum + Array.from(row.output_md ?? "").length, 0) +
      messageRows.reduce((sum, row) => sum + Array.from(row.content_md ?? "").length, 0);
    const tokens = Math.ceil(chars / 4);
    const costUsd = estimateCost(tokens, env);
    const tasks = taskRows.length;
    const period = currentPeriod(now);
    db.prepare(
      `INSERT INTO tenant_usage (tenant_id, period, runs, tasks, tokens, cost_usd, updated_at)
       VALUES (?, ?, 0, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, period) DO UPDATE SET
         tasks = tasks + excluded.tasks,
         tokens = tokens + excluded.tokens,
         cost_usd = cost_usd + excluded.cost_usd,
         updated_at = excluded.updated_at`,
    ).run(run.tenant_id, period, tasks, tokens, costUsd, nowIso());
    db.prepare("UPDATE run SET usage_recorded = 1 WHERE id = ?").run(runId);
    const tenant = getTenant(db, run.tenant_id);
    return {
      tenantId: run.tenant_id,
      period,
      name: tenant?.name ?? run.tenant_id,
      tasks,
      tokens,
      costUsd,
      usage: getTenantUsage(db, run.tenant_id, period),
      tenant,
    };
  });
  return record.immediate();
}

export function usagePercent(usage: TenantUsage, tenant: Tenant | null): number {
  if (!tenant || tenant.monthlyBudgetUsd <= 0) return 0;
  return Math.min(100, Math.round((usage.costUsd / tenant.monthlyBudgetUsd) * 100));
}
