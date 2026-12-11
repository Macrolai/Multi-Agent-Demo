import { afterEach, describe, expect, it } from "vitest";
import {
  beginTaskAttempt,
  claimTaskAttempt,
  completeTaskAttempt,
  failTaskAttempt,
  listAttemptsForRun,
} from "@/lib/attempts";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { deadLetterMessagesForTask, sendAgentMessage } from "@/lib/mailbox";
import {
  ALERT_THRESHOLDS,
  collectMetrics,
  evaluateAlerts,
  traceIdForRun,
  type OrchestrationMetrics,
} from "@/lib/observability";
import { createRun } from "@/lib/runs";
import { appendEvent } from "@/lib/run-events";
import { cleanupTempRoots } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
});

function setup(db: ReturnType<typeof createDatabase>) {
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const run = createRun(db, conversation.conversation.id, "指标测试");
  const insert = db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, goal_md, instructions_md,
       acceptance_md, depends_on, purpose, expected_artifacts,
       failure_takeover_key, timeout_ms, sort_order)
     VALUES (?, ?, ?, 'mark', 'todo', '目标', '说明', '["完成"]', '[]', '需求',
             '["需求"]', 'macro', 600000, ?)`,
  );
  const taskIds = ["a", "b", "c"].map((suffix) => {
    const id = `task_${run.id}_${suffix}`;
    insert.run(id, run.id, `任务 ${suffix}`, suffix.charCodeAt(0));
    return id;
  });
  return { conversation: conversation.conversation, run, taskIds };
}

describe("orchestration metrics", () => {
  it("aggregates run, task, attempt, mailbox and event state from persisted rows", () => {
    const db = createDatabase(":memory:");
    const { run, taskIds } = setup(db);
    db.prepare("UPDATE run SET status = 'running', started_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      run.id,
    );
    appendEvent(db, run.id, "run.started", { payload: {} });

    const succeeded = claimTaskAttempt(db, { runId: run.id, taskId: taskIds[0], workerId: "w" })!;
    beginTaskAttempt(db, succeeded.id);
    completeTaskAttempt(db, {
      attemptId: succeeded.id,
      fencingToken: succeeded.fencingToken,
      outputMd: "完成",
    });
    const failed = claimTaskAttempt(db, { runId: run.id, taskId: taskIds[1], workerId: "w" })!;
    beginTaskAttempt(db, failed.id);
    failTaskAttempt(db, {
      attemptId: failed.id,
      fencingToken: failed.fencingToken,
      errorClass: "transient",
      errorCode: "timeout",
      errorMessage: "超时",
    });

    sendAgentMessage(db, {
      runId: run.id,
      toAgent: "mark",
      toTaskId: taskIds[2],
      kind: "handoff",
      correlationId: `${run.id}:dead`,
      payload: {
        fromTaskId: taskIds[0],
        title: "上游",
        agentKey: "mark",
        excerpt: "上游摘要",
        outputDigest: "digest",
        artifact: null,
        upstreamArtifacts: ["需求"],
        owner: "mark",
        acceptanceCriteria: ["完成"],
        failureTakeover: "macro",
      },
    });
    deadLetterMessagesForTask(db, taskIds[2], "上游失败");

    const metrics = collectMetrics(db);
    expect(metrics.runs.total).toBe(1);
    expect(metrics.runs.running).toBe(1);
    expect(metrics.runs.resumable).toBe(1);
    expect(metrics.tasks.total).toBe(3);
    expect(metrics.tasks.todo).toBe(1);
    expect(metrics.tasks.done).toBe(1);
    expect(metrics.tasks.failed).toBe(1);
    expect(metrics.tasks.readyBacklog).toBe(1);
    expect(metrics.attempts.total).toBe(2);
    expect(metrics.attempts.succeeded).toBe(1);
    expect(metrics.attempts.failed).toBe(1);
    expect(metrics.attempts.successRate).toBe(0.5);
    expect(metrics.attempts.failureRate).toBe(0.5);
    expect(metrics.attempts.avgDurationMs).not.toBeNull();
    expect(metrics.mailbox.deadLetter).toBe(1);
    expect(metrics.events.live).toBeGreaterThan(0);
    expect(metrics.alerts.some((alert) => alert.code === "mailbox_dead_letter")).toBe(true);
    expect(traceIdForRun(run.id)).toBe(run.id);
  });

  it("evaluates stable alert codes and thresholds", () => {
    const base: OrchestrationMetrics = {
      generatedAt: new Date().toISOString(),
      runs: {
        total: 2,
        queued: 0,
        running: 1,
        waitingInput: 0,
        done: 1,
        failed: 0,
        cancelled: 0,
        resumable: 0,
        oldestRunningAgeMs: ALERT_THRESHOLDS.stalledRunMs + 1,
      },
      tasks: { total: 0, todo: 0, running: 0, done: 0, failed: 0, skipped: 0, readyBacklog: 0 },
      attempts: {
        total: 20,
        active: 0,
        succeeded: 10,
        failed: 2,
        lost: 3,
        cancelled: 0,
        successRate: 10 / 15,
        failureRate: 2 / 15,
        leaseLossRate: 3 / 15,
        avgDurationMs: 100,
      },
      mailbox: { total: 0, pending: 0, consumed: 0, acknowledged: 0, deadLetter: 0 },
      governance: {
        risk: { low: 0, medium: 0, high: 0, critical: 0 },
        runsAtRisk: 0,
        escalations: { open: 0, waitingInput: 0, resolved: 0, terminal: 0 },
        approvals: { pending: 0, approved: 0, rejected: 0, expired: 0, escalated: 0 },
        compensations: { pending: 0, running: 0, succeeded: 0, failed: 0, unknown: 0, skipped: 0 },
      },
      events: { live: ALERT_THRESHOLDS.liveEvents + 1, archived: 0 },
      alerts: [],
    };
    const codes = evaluateAlerts(base).map((alert) => alert.code);
    expect(codes).toContain("lease_loss_rate_high");
    expect(codes).toContain("run_stalled");
    expect(codes).toContain("event_archive_backlog");
    expect(
      evaluateAlerts({
        ...base,
        attempts: { ...base.attempts, lost: 0, leaseLossRate: 0 },
      }).map((alert) => alert.code),
    ).not.toContain("lease_loss_rate_high");
  });
});
