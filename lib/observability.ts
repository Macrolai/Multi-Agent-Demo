import { countArchivedEvents } from "@/lib/archive";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { columnExists, tableExists } from "@/lib/snapshots";

/**
 * 阶段 3：最小可观测性。
 * trace 约定：trace_id = run_id，事件上的 run_id + task_id + attempt_id + correlation_id
 * 足以从一次失败定位到 Attempt、消息与副作用；指标与告警都从持久化状态派生，
 * 不依赖进程内计数器。
 */
export type AlertSeverity = "info" | "warning" | "critical";

export interface OrchestrationAlert {
  code: string;
  severity: AlertSeverity;
  message: string;
  value: number;
  threshold: number;
}

export interface OrchestrationMetrics {
  generatedAt: string;
  runs: {
    total: number;
    queued: number;
    running: number;
    waitingInput: number;
    done: number;
    failed: number;
    cancelled: number;
    resumable: number;
    oldestRunningAgeMs: number | null;
  };
  tasks: {
    total: number;
    todo: number;
    running: number;
    done: number;
    failed: number;
    skipped: number;
    readyBacklog: number;
  };
  attempts: {
    total: number;
    active: number;
    succeeded: number;
    failed: number;
    lost: number;
    cancelled: number;
    successRate: number;
    failureRate: number;
    leaseLossRate: number;
    avgDurationMs: number | null;
  };
  mailbox: {
    total: number;
    pending: number;
    consumed: number;
    acknowledged: number;
    deadLetter: number;
  };
  /** T5：风险、升级、审批与补偿维度。 */
  governance: {
    risk: { low: number; medium: number; high: number; critical: number };
    runsAtRisk: number;
    escalations: {
      open: number;
      waitingInput: number;
      resolved: number;
      terminal: number;
    };
    approvals: {
      pending: number;
      approved: number;
      rejected: number;
      expired: number;
      escalated: number;
    };
    compensations: {
      pending: number;
      running: number;
      succeeded: number;
      failed: number;
      unknown: number;
      skipped: number;
    };
  };
  events: { live: number; archived: number };
  alerts: OrchestrationAlert[];
}

export const ALERT_THRESHOLDS = {
  leaseLossRate: 0.05,
  attemptFailureRate: 0.2,
  deadLetterCount: 1,
  mailboxPending: 100,
  stalledRunMs: 30 * 60_000,
  liveEvents: 200_000,
  highRiskTasks: 1,
  escalationWaiting: 1,
  escalationTerminal: 1,
  compensationUnknown: 1,
  compensationFailed: 1,
  approvalTimeout: 1,
} as const;

function countBy(db: DB, table: string, column: string): Record<string, number> {
  const rows = db
    .prepare(`SELECT ${column} AS key, COUNT(*) AS value FROM ${table} GROUP BY ${column}`)
    .all() as { key: string | null; value: number }[];
  const result: Record<string, number> = {};
  for (const row of rows) {
    result[row.key ?? "null"] = row.value;
  }
  return result;
}

function scalar(db: DB, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as { value: number | null } | undefined;
  return row?.value ?? 0;
}

export function evaluateAlerts(
  metrics: OrchestrationMetrics,
  thresholds = ALERT_THRESHOLDS,
): OrchestrationAlert[] {
  const alerts: OrchestrationAlert[] = [];
  const terminalAttempts =
    metrics.attempts.succeeded + metrics.attempts.failed + metrics.attempts.lost;
  if (terminalAttempts >= 10 && metrics.attempts.leaseLossRate > thresholds.leaseLossRate) {
    alerts.push({
      code: "lease_loss_rate_high",
      severity: "critical",
      message: "Attempt 租约丢失率过高，检查 Worker 存活与心跳",
      value: metrics.attempts.leaseLossRate,
      threshold: thresholds.leaseLossRate,
    });
  }
  if (terminalAttempts >= 10 && metrics.attempts.failureRate > thresholds.attemptFailureRate) {
    alerts.push({
      code: "attempt_failure_rate_high",
      severity: "warning",
      message: "Attempt 失败率过高，检查模型/工具稳定性",
      value: metrics.attempts.failureRate,
      threshold: thresholds.attemptFailureRate,
    });
  }
  if (metrics.mailbox.deadLetter >= thresholds.deadLetterCount) {
    alerts.push({
      code: "mailbox_dead_letter",
      severity: "warning",
      message: "存在未确认的交接消息（死信），需要人工处理",
      value: metrics.mailbox.deadLetter,
      threshold: thresholds.deadLetterCount,
    });
  }
  if (metrics.mailbox.pending > thresholds.mailboxPending) {
    alerts.push({
      code: "mailbox_backlog",
      severity: "warning",
      message: "Mailbox 待消费消息积压",
      value: metrics.mailbox.pending,
      threshold: thresholds.mailboxPending,
    });
  }
  if (
    metrics.runs.oldestRunningAgeMs !== null &&
    metrics.runs.oldestRunningAgeMs > thresholds.stalledRunMs
  ) {
    alerts.push({
      code: "run_stalled",
      severity: "critical",
      message: "存在长时间未结束的 Run，检查编排租约与恢复扫描",
      value: metrics.runs.oldestRunningAgeMs,
      threshold: thresholds.stalledRunMs,
    });
  }
  if (metrics.runs.resumable > 0) {
    alerts.push({
      code: "run_resumable",
      severity: "info",
      message: "存在租约已过期、等待接管恢复的 Run",
      value: metrics.runs.resumable,
      threshold: 0,
    });
  }
  if (metrics.events.live > thresholds.liveEvents) {
    alerts.push({
      code: "event_archive_backlog",
      severity: "warning",
      message: "在线事件表过大，建议开启事件归档",
      value: metrics.events.live,
      threshold: thresholds.liveEvents,
    });
  }
  const highRisk =
    metrics.governance.risk.high + metrics.governance.risk.critical;
  if (highRisk >= thresholds.highRiskTasks) {
    alerts.push({
      code: "high_risk_tasks",
      severity: "warning",
      message: "存在高风险任务，检查审批与独立验证证据",
      value: highRisk,
      threshold: thresholds.highRiskTasks,
    });
  }
  if (metrics.governance.escalations.waitingInput >= thresholds.escalationWaiting) {
    alerts.push({
      code: "escalation_waiting_input",
      severity: "warning",
      message: "存在等待人工决策的升级，检查审批时限",
      value: metrics.governance.escalations.waitingInput,
      threshold: thresholds.escalationWaiting,
    });
  }
  if (metrics.governance.escalations.terminal >= thresholds.escalationTerminal) {
    alerts.push({
      code: "escalation_terminal",
      severity: "warning",
      message: "存在进入终态的升级，需要复盘失败接管与超时原因",
      value: metrics.governance.escalations.terminal,
      threshold: thresholds.escalationTerminal,
    });
  }
  if (metrics.governance.compensations.unknown >= thresholds.compensationUnknown) {
    alerts.push({
      code: "compensation_unknown",
      severity: "critical",
      message: "存在结果未知的补偿动作，外部副作用需人工确认",
      value: metrics.governance.compensations.unknown,
      threshold: thresholds.compensationUnknown,
    });
  }
  if (metrics.governance.compensations.failed >= thresholds.compensationFailed) {
    alerts.push({
      code: "compensation_failed",
      severity: "warning",
      message: "补偿动作失败并保留现场，可人工重试或放弃",
      value: metrics.governance.compensations.failed,
      threshold: thresholds.compensationFailed,
    });
  }
  const approvalTimeout =
    metrics.governance.approvals.expired + metrics.governance.approvals.escalated;
  if (approvalTimeout >= thresholds.approvalTimeout) {
    alerts.push({
      code: "approval_timeout",
      severity: "warning",
      message: "存在审批超时自动拒绝或升级的决策",
      value: approvalTimeout,
      threshold: thresholds.approvalTimeout,
    });
  }
  return alerts;
}

export function collectMetrics(db: DB, now: Date = new Date()): OrchestrationMetrics {
  const runCounts = countBy(db, "run", "status");
  const taskCounts = countBy(db, "task", "status");
  const attemptCounts = countBy(db, "task_attempt", "status");
  const mailboxCounts = tableExists(db, "agent_message")
    ? countBy(db, "agent_message", "state")
    : {};

  const hasTasks = tableExists(db, "task");
  let readyBacklog = 0;
  if (hasTasks) {
    try {
      readyBacklog = scalar(
        db,
        `SELECT COUNT(*) AS value FROM task t
         WHERE t.status = 'todo'
           AND NOT EXISTS (
             SELECT 1 FROM json_each(CASE WHEN t.depends_on IS NULL OR t.depends_on = '' THEN '[]' ELSE t.depends_on END) AS dep
             JOIN task upstream ON upstream.id = dep.value
             WHERE upstream.status != 'done'
           )`,
      );
    } catch {
      // 旧库可能存在非 JSON 的 depends_on；退回 todo 总数，避免指标接口失败。
      readyBacklog = scalar(db, "SELECT COUNT(*) AS value FROM task WHERE status = 'todo'");
    }
  }

  const oldestRunning = db
    .prepare("SELECT MIN(started_at) AS value FROM run WHERE status = 'running'")
    .get() as { value: string | null } | undefined;
  const oldestRunningAgeMs = oldestRunning?.value
    ? Math.max(0, now.getTime() - new Date(oldestRunning.value).getTime())
    : null;

  const resumable = scalar(
    db,
    `SELECT COUNT(*) AS value FROM run
     WHERE status = 'running'
       AND (orchestrator_id IS NULL OR orchestrator_lease_until IS NULL OR orchestrator_lease_until <= ?)`,
    now.toISOString(),
  );

  const succeeded = attemptCounts.succeeded ?? 0;
  const failed = attemptCounts.failed ?? 0;
  const lost = attemptCounts.lost ?? 0;
  const terminal = succeeded + failed + lost;
  const avgDuration = db
    .prepare(
      `SELECT COUNT(*) AS count,
              AVG((julianday(finished_at) - julianday(started_at)) * 86400000) AS value
       FROM task_attempt
       WHERE status = 'succeeded' AND started_at IS NOT NULL AND finished_at IS NOT NULL`,
    )
    .get() as { count: number; value: number | null };
  const liveEvents = scalar(db, "SELECT COUNT(*) AS value FROM run_event");

  const taskRiskCounts = columnExists(db, "task", "risk_level")
    ? countBy(db, "task", "risk_level")
    : {};
  const runRiskCounts = columnExists(db, "run", "risk_level")
    ? countBy(db, "run", "risk_level")
    : {};
  const escalationCounts = tableExists(db, "run_escalation")
    ? countBy(db, "run_escalation", "status")
    : {};
  const decisionCounts = tableExists(db, "run_decision")
    ? countBy(db, "run_decision", "status")
    : {};
  const compensationCounts = tableExists(db, "compensation_action")
    ? countBy(db, "compensation_action", "status")
    : {};

  const metrics: OrchestrationMetrics = {
    generatedAt: nowIso(),
    runs: {
      total: Object.values(runCounts).reduce((sum, value) => sum + value, 0),
      queued: runCounts.queued ?? 0,
      running: runCounts.running ?? 0,
      waitingInput: runCounts.waiting_input ?? 0,
      done: runCounts.done ?? 0,
      failed: runCounts.failed ?? 0,
      cancelled: runCounts.cancelled ?? 0,
      resumable,
      oldestRunningAgeMs,
    },
    tasks: {
      total: Object.values(taskCounts).reduce((sum, value) => sum + value, 0),
      todo: taskCounts.todo ?? 0,
      running: taskCounts.running ?? 0,
      done: taskCounts.done ?? 0,
      failed: taskCounts.failed ?? 0,
      skipped: taskCounts.skipped ?? 0,
      readyBacklog,
    },
    attempts: {
      total: Object.values(attemptCounts).reduce((sum, value) => sum + value, 0),
      active: (attemptCounts.leased ?? 0) + (attemptCounts.running ?? 0),
      succeeded,
      failed,
      lost,
      cancelled: attemptCounts.cancelled ?? 0,
      successRate: terminal === 0 ? 0 : Number((succeeded / terminal).toFixed(4)),
      failureRate: terminal === 0 ? 0 : Number((failed / terminal).toFixed(4)),
      leaseLossRate: terminal === 0 ? 0 : Number((lost / terminal).toFixed(4)),
      avgDurationMs:
        avgDuration.count > 0 ? Math.round(avgDuration.value ?? 0) : null,
    },
    mailbox: {
      total: Object.values(mailboxCounts).reduce((sum, value) => sum + value, 0),
      pending: mailboxCounts.pending ?? 0,
      consumed: mailboxCounts.consumed ?? 0,
      acknowledged: mailboxCounts.acknowledged ?? 0,
      deadLetter: mailboxCounts.dead_letter ?? 0,
    },
    governance: {
      risk: {
        low: taskRiskCounts.low ?? 0,
        medium: taskRiskCounts.medium ?? 0,
        high: taskRiskCounts.high ?? 0,
        critical: taskRiskCounts.critical ?? 0,
      },
      runsAtRisk: (runRiskCounts.high ?? 0) + (runRiskCounts.critical ?? 0),
      escalations: {
        open: escalationCounts.open ?? 0,
        waitingInput: escalationCounts.waiting_input ?? 0,
        resolved: escalationCounts.resolved ?? 0,
        terminal: escalationCounts.terminal ?? 0,
      },
      approvals: {
        pending: decisionCounts.pending ?? 0,
        approved: decisionCounts.approved ?? 0,
        rejected: decisionCounts.rejected ?? 0,
        expired: decisionCounts.expired ?? 0,
        escalated: decisionCounts.escalated ?? 0,
      },
      compensations: {
        pending: compensationCounts.pending ?? 0,
        running: compensationCounts.running ?? 0,
        succeeded: compensationCounts.succeeded ?? 0,
        failed: compensationCounts.failed ?? 0,
        unknown: compensationCounts.unknown ?? 0,
        skipped: compensationCounts.skipped ?? 0,
      },
    },
    events: { live: liveEvents, archived: countArchivedEvents(db) },
    alerts: [],
  };
  metrics.alerts = evaluateAlerts(metrics);
  return metrics;
}

/** trace 约定：一次 Run 的 trace id 就是 run id；日志/调用外部系统时透传。 */
export function traceIdForRun(runId: string): string {
  return runId;
}
