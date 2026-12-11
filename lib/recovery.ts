import {
  getAttempt,
  listExpiredAttempts,
  listResumableRunIds,
  loseTaskAttempt,
  taskCorrelationId,
  type TaskAttempt,
} from "@/lib/attempts";
import { recoverStaleCompensations } from "@/lib/compensation";
import type { DB } from "@/lib/db";
import { expireDueApprovals } from "@/lib/decisions";
import { expireEscalations, startEscalation } from "@/lib/escalation";
import { deadLetterMessagesForTask } from "@/lib/mailbox";
import { leaseExpiredFailure } from "@/lib/run-errors";
import { appendEvent } from "@/lib/run-events";
import { executeRun } from "@/lib/runs";
import { discardWorkspacesForAttempt } from "@/lib/workspaces";

export interface SweepResult {
  lost: TaskAttempt[];
  resumed: string[];
  expiredApprovals: number;
  expiredEscalations: number;
  unknownCompensations: number;
}

/**
 * 阶段 2 恢复扫描：
 * 1. 回收过期租约（Worker 崩溃/失联），Attempt 记 lost，按预算回到 todo 或失败。
 * 2. 找到没有有效编排租约且仍在 running 的 Run，交给当前进程重新调度。
 * 任务级原子领取与 Run 级租约共同保证多 Worker 下不会重复执行。
 */
export async function sweepOrchestration(
  db: DB,
  options: { now?: Date; resume?: boolean; limit?: number } = {},
): Promise<SweepResult> {
  const now = options.now ?? new Date();
  const failure = leaseExpiredFailure();
  const lost: TaskAttempt[] = [];

  for (const expired of listExpiredAttempts(db, now)) {
    const current = getAttempt(db, expired.id);
    if (!current || (current.status !== "leased" && current.status !== "running")) continue;
    const result = loseTaskAttempt(db, {
      attemptId: current.id,
      errorClass: failure.errorClass,
      errorCode: failure.code,
      errorMessage: failure.message,
    });
    if (!result) continue;
    lost.push(result.attempt);
    // T2：Worker 丢失时清理其未合并的隔离工作区，避免残留 active 工作区。
    discardWorkspacesForAttempt(db, current.id, "attempt_lost");
    appendEvent(db, current.runId, "attempt.lost", {
      taskId: current.taskId,
      attemptId: current.id,
      correlationId: taskCorrelationId(current.runId, current.taskId),
      payload: {
        attemptNo: current.attemptNo,
        errorClass: failure.errorClass,
        retry: result.retry,
      },
    });
    if (!result.retry) {
      const deadLettered = deadLetterMessagesForTask(db, current.taskId, failure.message);
      // T5：租约丢失导致重试耗尽也进入同一升级链，不静默丢弃。
      const escalation = startEscalation(db, {
        runId: current.runId,
        taskId: current.taskId,
        attemptId: current.id,
        reason: failure.message,
        errorClass: failure.errorClass,
        errorCode: failure.code,
        now,
      });
      if (!escalation.requiresHuman) {
        appendEvent(db, current.runId, "task.failed", {
          taskId: current.taskId,
          attemptId: current.id,
          correlationId: taskCorrelationId(current.runId, current.taskId),
          payload: {
            code: failure.code,
            message: failure.message,
            error_class: failure.errorClass,
          },
        });
      }
      if (deadLettered > 0) {
        appendEvent(db, current.runId, "message.dead_letter", {
          taskId: current.taskId,
          correlationId: taskCorrelationId(current.runId, current.taskId),
          payload: { count: deadLettered, reason: failure.message },
        });
      }
    }
  }

  // T5：审批/升级超时与中断补偿在同一恢复扫描中收敛，重启后不会无限等待。
  const expiredApprovals = expireDueApprovals(db, { now }).length;
  const expiredEscalations = expireEscalations(db, { now }).length;
  const unknownCompensations = recoverStaleCompensations(db, { now }).length;

  const resumed: string[] = [];
  if (options.resume !== false) {
    for (const runId of listResumableRunIds(db, now, options.limit ?? 5)) {
      resumed.push(runId);
      void executeRun(db, runId).catch((error) => {
        console.error("run recovery failed", runId, error);
      });
    }
  }
  return { lost, resumed, expiredApprovals, expiredEscalations, unknownCompensations };
}
