import { countArchivedEvents } from "@/lib/archive";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { tableExists } from "@/lib/snapshots";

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
