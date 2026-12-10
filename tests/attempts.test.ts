import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import {
  beginTaskAttempt,
  claimTaskAttempt,
  completeTaskAttempt,
  getAttempt,
  getActiveAttemptForTask,
  listAttemptsForTask,
  listCheckpointsForRun,
  recoverOrphanedAttempts,
  releaseTaskAttemptForRetry,
} from "@/lib/attempts";
import { createRun } from "@/lib/runs";
import { classifyError, classifyErrorMessage, shouldRetry, DEFAULT_RETRY_POLICY } from "@/lib/run-errors";
import { LlmRequestError } from "@/lib/llm";
import { cleanupTempRoots } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
});

function setup(db: ReturnType<typeof createDatabase>) {
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const run = createRun(db, conversation.conversation.id, "阶段 1 测试");
  const taskId = `task_${randomUUID()}`;
  db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, goal_md, instructions_md,
       acceptance_md, depends_on, purpose, expected_artifacts,
       failure_takeover_key, timeout_ms, sort_order)
     VALUES (?, ?, ?, 'mark', 'todo', '目标', '说明', '["完成"]', '[]', '需求',
             '["需求"]', 'macro', 600000, 1)`,
  ).run(taskId, run.id, "梳理需求");
  return { run, taskId };
}

describe("attempt claim and lease", () => {
  it("allows only one active attempt per task and fingerprints it idempotently", () => {
    const db = createDatabase(":memory:");
    const { run, taskId } = setup(db);

    const first = claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_a" });
    expect(first).not.toBeNull();
    expect(first?.attemptNo).toBe(1);
    expect(first?.idempotencyKey).toBe(`${run.id}:${taskId}:1`);
    expect(first?.status).toBe("leased");

    expect(claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_b" })).toBeNull();
    expect(getActiveAttemptForTask(db, taskId)?.workerId).toBe("worker_a");

    const running = beginTaskAttempt(db, first!.id);
    expect(running?.status).toBe("running");
    expect(completeTaskAttempt(db, {
      attemptId: first!.id,
      fencingToken: first!.fencingToken,
      outputMd: "需求说明",
      purpose: "需求",
    })).toBe(true);

    expect(db.prepare("SELECT status FROM task WHERE id = ?").get(taskId)).toMatchObject({
      status: "done",
    });
    expect(
      listCheckpointsForRun(db, run.id).some((checkpoint) => checkpoint.kind === "task_completed"),
    ).toBe(true);
    // 任务已完成后不能再领取新的 Attempt。
    expect(claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_c" })).toBeNull();
  });

  it("rejects stale fencing tokens and reopens the task for a new attempt after retry release", () => {
    const db = createDatabase(":memory:");
    const { run, taskId } = setup(db);

    const first = claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_a" })!;
    beginTaskAttempt(db, first.id);
    expect(
      completeTaskAttempt(db, {
        attemptId: first.id,
        fencingToken: first.fencingToken + 1,
        outputMd: "不应写入",
      }),
    ).toBe(false);
    expect(getAttempt(db, first.id)?.status).toBe("running");

    expect(
      releaseTaskAttemptForRetry(db, {
        attemptId: first.id,
        fencingToken: first.fencingToken,
        errorClass: "transient",
        errorCode: "rate_limited",
        errorMessage: "模型服务请求过于频繁",
      }),
    ).toBe(true);
    expect(getAttempt(db, first.id)?.status).toBe("failed");
    expect(db.prepare("SELECT status FROM task WHERE id = ?").get(taskId)).toMatchObject({
      status: "todo",
    });

    const second = claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_a" })!;
    expect(second.attemptNo).toBe(2);
    expect(second.idempotencyKey).toBe(`${run.id}:${taskId}:2`);
    expect(listAttemptsForTask(db, taskId).map((attempt) => attempt.status)).toEqual([
      "failed",
      "leased",
    ]);
  });

  it("recovers an orphaned running attempt as lost and returns the task to todo", () => {
    const db = createDatabase(":memory:");
    const { run, taskId } = setup(db);

    const first = claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_a" })!;
    beginTaskAttempt(db, first.id);

    const recovered = recoverOrphanedAttempts(db, run.id, {
      errorClass: "transient",
      errorCode: "lease_expired",
      errorMessage: "执行租约过期",
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0].retry).toBe(true);
    expect(getAttempt(db, first.id)?.status).toBe("lost");
    expect(db.prepare("SELECT status FROM task WHERE id = ?").get(taskId)).toMatchObject({
      status: "todo",
    });
    expect(claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_b" })?.attemptNo).toBe(2);
  });
});

describe("error classification", () => {
  it("maps provider failures to stable classes and retry decisions", () => {
    expect(classifyError(new LlmRequestError("rate", { status: 429 }))).toMatchObject({
      errorClass: "transient",
      code: "rate_limited",
      retryable: true,
    });
    expect(classifyErrorMessage("模型服务响应超时")).toMatchObject({
      errorClass: "transient",
      code: "timeout",
    });
    expect(classifyError(new LlmRequestError("auth", { status: 401 }))).toMatchObject({
      errorClass: "policy",
      retryable: false,
    });
    expect(classifyErrorMessage("LLM 返回内容为空")).toMatchObject({
      errorClass: "validation",
      retryable: true,
    });
    expect(classifyErrorMessage("agent 不存在")).toMatchObject({
      errorClass: "permanent",
      retryable: false,
    });
  });

  it("stops retrying at the policy attempt ceiling", () => {
    const transient = { errorClass: "transient" as const, code: "timeout", message: "", retryable: true };
    expect(shouldRetry(DEFAULT_RETRY_POLICY, transient, 1)).toBe(true);
    expect(shouldRetry(DEFAULT_RETRY_POLICY, transient, DEFAULT_RETRY_POLICY.maxAttempts)).toBe(false);
  });
});
