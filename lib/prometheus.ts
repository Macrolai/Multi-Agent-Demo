import type { OrchestrationMetrics } from "@/lib/observability";

/**
 * 阶段 4：Prometheus 文本暴露（最小实现）。
 * 由 /api/runtime/metrics?format=prometheus 输出，Collector 直接抓取；
 * 不引入 prom-client 依赖。
 */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function labels(values: Record<string, string>): string {
  return `{${Object.entries(values)
    .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
    .join(",")}}`;
}

function family(
  lines: string[],
  name: string,
  help: string,
  type: "gauge" | "counter",
  samples: Array<{ labels?: Record<string, string>; value: number }>,
): void {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  for (const sample of samples) {
    const suffix = sample.labels ? labels(sample.labels) : "";
    lines.push(`${name}${suffix} ${Number.isFinite(sample.value) ? sample.value : 0}`);
  }
}

export function metricsToPrometheus(metrics: OrchestrationMetrics): string {
  const lines: string[] = [];
  family(lines, "atoms_runs_total", "Runs by status", "counter", [
    { labels: { status: "queued" }, value: metrics.runs.queued },
    { labels: { status: "running" }, value: metrics.runs.running },
    { labels: { status: "waiting_input" }, value: metrics.runs.waitingInput },
    { labels: { status: "done" }, value: metrics.runs.done },
    { labels: { status: "failed" }, value: metrics.runs.failed },
    { labels: { status: "cancelled" }, value: metrics.runs.cancelled },
  ]);
  family(lines, "atoms_tasks_total", "Tasks by status", "counter", [
    { labels: { status: "todo" }, value: metrics.tasks.todo },
    { labels: { status: "running" }, value: metrics.tasks.running },
    { labels: { status: "done" }, value: metrics.tasks.done },
    { labels: { status: "failed" }, value: metrics.tasks.failed },
    { labels: { status: "skipped" }, value: metrics.tasks.skipped },
  ]);
  family(lines, "atoms_attempts_total", "Attempts by status", "counter", [
    { labels: { status: "succeeded" }, value: metrics.attempts.succeeded },
    { labels: { status: "failed" }, value: metrics.attempts.failed },
    { labels: { status: "lost" }, value: metrics.attempts.lost },
    { labels: { status: "cancelled" }, value: metrics.attempts.cancelled },
    { labels: { status: "active" }, value: metrics.attempts.active },
  ]);
  family(lines, "atoms_attempt_success_rate", "Attempt success rate", "gauge", [
    { value: metrics.attempts.successRate },
  ]);
  family(lines, "atoms_attempt_failure_rate", "Attempt failure rate", "gauge", [
    { value: metrics.attempts.failureRate },
  ]);
  family(lines, "atoms_attempt_lease_loss_rate", "Attempt lease loss rate", "gauge", [
    { value: metrics.attempts.leaseLossRate },
  ]);
  family(lines, "atoms_ready_backlog", "Ready todo tasks", "gauge", [
    { value: metrics.tasks.readyBacklog },
  ]);
  family(lines, "atoms_runs_resumable", "Runs awaiting lease recovery", "gauge", [
    { value: metrics.runs.resumable },
  ]);
  family(
    lines,
    "atoms_run_oldest_running_seconds",
    "Age of the oldest running run",
    "gauge",
    [{ value: (metrics.runs.oldestRunningAgeMs ?? 0) / 1000 }],
  );
  family(lines, "atoms_mailbox_messages", "Mailbox messages by state", "gauge", [
    { labels: { state: "pending" }, value: metrics.mailbox.pending },
    { labels: { state: "consumed" }, value: metrics.mailbox.consumed },
    { labels: { state: "acknowledged" }, value: metrics.mailbox.acknowledged },
    { labels: { state: "dead_letter" }, value: metrics.mailbox.deadLetter },
  ]);
  family(lines, "atoms_events_live", "Live run events", "gauge", [
    { value: metrics.events.live },
  ]);
  family(lines, "atoms_events_archived", "Archived run events", "gauge", [
    { value: metrics.events.archived },
  ]);
  family(lines, "atoms_tasks_risk", "Tasks by risk level", "gauge", [
    { labels: { level: "low" }, value: metrics.governance.risk.low },
    { labels: { level: "medium" }, value: metrics.governance.risk.medium },
    { labels: { level: "high" }, value: metrics.governance.risk.high },
    { labels: { level: "critical" }, value: metrics.governance.risk.critical },
  ]);
  family(lines, "atoms_runs_at_risk", "Runs at high or critical risk", "gauge", [
    { value: metrics.governance.runsAtRisk },
  ]);
  family(lines, "atoms_escalations", "Escalations by status", "gauge", [
    { labels: { status: "open" }, value: metrics.governance.escalations.open },
    { labels: { status: "waiting_input" }, value: metrics.governance.escalations.waitingInput },
    { labels: { status: "resolved" }, value: metrics.governance.escalations.resolved },
    { labels: { status: "terminal" }, value: metrics.governance.escalations.terminal },
  ]);
  family(lines, "atoms_approvals", "Decisions by state-machine status", "gauge", [
    { labels: { status: "pending" }, value: metrics.governance.approvals.pending },
    { labels: { status: "approved" }, value: metrics.governance.approvals.approved },
    { labels: { status: "rejected" }, value: metrics.governance.approvals.rejected },
    { labels: { status: "expired" }, value: metrics.governance.approvals.expired },
    { labels: { status: "escalated" }, value: metrics.governance.approvals.escalated },
  ]);
  family(lines, "atoms_compensations", "Compensation actions by status", "gauge", [
    { labels: { status: "pending" }, value: metrics.governance.compensations.pending },
    { labels: { status: "running" }, value: metrics.governance.compensations.running },
    { labels: { status: "succeeded" }, value: metrics.governance.compensations.succeeded },
    { labels: { status: "failed" }, value: metrics.governance.compensations.failed },
    { labels: { status: "unknown" }, value: metrics.governance.compensations.unknown },
    { labels: { status: "skipped" }, value: metrics.governance.compensations.skipped },
  ]);
  lines.push(
    "# HELP atoms_orchestration_alerts Active orchestration alerts",
    "# TYPE atoms_orchestration_alerts gauge",
  );
  for (const alert of metrics.alerts) {
    lines.push(
      `atoms_orchestration_alerts${labels({ code: alert.code, severity: alert.severity })} 1`,
    );
  }
  return `${lines.join("\n")}\n`;
}
