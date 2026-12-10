import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginTaskAttempt,
  claimTaskAttempt,
  completeTaskAttempt,
  getAttempt,
  listExpiredAttempts,
  listAttemptsForTask,
  recoverOrphanedAttempts,
} from "@/lib/attempts";
import { resetConcurrencyPoolsForTests } from "@/lib/concurrency";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import type { AgentAdapter, AgentInvocation } from "@/lib/execution";
import type { LlmStreamer } from "@/lib/llm";
import { LlmRequestError } from "@/lib/llm";
import {
  countDeliveries,
  listMessagesForRun,
} from "@/lib/mailbox";
import { sweepOrchestration } from "@/lib/recovery";
import {
  createRun,
  executeRun,
  getRun,
  getRunDetail,
  listRunTasks,
  startRunForConversation,
} from "@/lib/runs";
import { saveLlmSettings } from "@/lib/settings";
import { cleanupTempRoots } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
  resetConcurrencyPoolsForTests();
  vi.unstubAllEnvs();
});

function setup(db: ReturnType<typeof createDatabase>) {
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  return { conversation: conversation.conversation };
}

interface PlanTaskSpec {
  id: string;
  title: string;
  goal: string;
  assignee: string;
  depends?: string[];
}

function planJson(tasks: PlanTaskSpec[]): string {
  return JSON.stringify({
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title,
      goal: task.goal,
      assignee: task.assignee,
      rationale: "编排测试",
      instructions: `执行 ${task.title}`,
      acceptance_criteria: ["完成"],
      depends_on: task.depends ?? [],
    })),
  });
}

function planner(text: string): LlmStreamer {
  return {
    async stream() {
      return { text, thinking: "", cancelled: false };
    },
  };
}

function workerName(system: string): string | null {
  const match = system.match(/团队中的\s*(Mark|Max|Martin|Michael)/);
  return match?.[1] ?? null;
}

function enableLlm(db: ReturnType<typeof createDatabase>) {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

describe("DAG concurrency and worker limits", () => {
  it("runs independent tasks concurrently and releases dependents only after all predecessors succeed", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    enableLlm(db);
    const plan = planJson([
      { id: "t1", title: "需求 A", goal: "目标 A", assignee: "mark" },
      { id: "t2", title: "测试 B", goal: "目标 B", assignee: "max" },
      {
        id: "t3",
        title: "实现 C",
        goal: "目标 C",
        assignee: "martin",
        depends: ["t1", "t2"],
      },
    ]);

    let active = 0;
    let maxActive = 0;
    const workerOrder: string[] = [];
    const streamer: LlmStreamer = {
      async stream(request, hooks) {
        if (request.system.includes("Macro")) {
          return { text: "汇总", thinking: "", cancelled: false };
        }
        const name = workerName(request.system) ?? "unknown";
        workerOrder.push(name);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        hooks.onDelta?.(`${name} 输出`);
        return { text: `${name} 输出`, thinking: "", cancelled: false };
      },
    };

    const started = startRunForConversation(db, conversation.id, "并行推进交付");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planner(plan),
      llmStreamer: streamer,
      concurrency: { global: 4, perRun: 4, perAgent: 2 },
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    expect(detail.tasks.every((task) => task.status === "done")).toBe(true);
    expect(detail.attempts).toHaveLength(3);
    // 两个无依赖任务并发执行。
    expect(maxActive).toBeGreaterThanOrEqual(2);
    // 依赖任务必须等两个前置任务开始后才启动。
    expect(workerOrder.slice(0, 2).sort()).toEqual(["Mark", "Max"]);
    expect(workerOrder[2]).toBe("Martin");
  });

  it("enforces the per-agent concurrency ceiling", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    enableLlm(db);
    const plan = planJson([
      { id: "t1", title: "需求一", goal: "目标一", assignee: "mark" },
      { id: "t2", title: "需求二", goal: "目标二", assignee: "mark" },
    ]);

    let markActive = 0;
    let maxMarkActive = 0;
    const streamer: LlmStreamer = {
      async stream(request) {
        if (request.system.includes("Macro")) {
          return { text: "汇总", thinking: "", cancelled: false };
        }
        markActive += 1;
        maxMarkActive = Math.max(maxMarkActive, markActive);
        await new Promise((resolve) => setTimeout(resolve, 15));
        markActive -= 1;
        return { text: "Mark 输出", thinking: "", cancelled: false };
      },
    };

    const started = startRunForConversation(db, conversation.id, "并行推进交付");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planner(plan),
      llmStreamer: streamer,
      concurrency: { global: 4, perRun: 4, perAgent: 1 },
    });

    expect(getRun(db, started.value.run.id)?.status).toBe("done");
    expect(maxMarkActive).toBe(1);
  });
});

describe("persistent mailbox and explicit handoff", () => {
  it("delivers a handoff to the dependent task and consumes it idempotently", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    enableLlm(db);
    const plan = planJson([
      { id: "t1", title: "需求交接", goal: "目标 A", assignee: "mark" },
      {
        id: "t2",
        title: "测试接续",
        goal: "目标 B",
        assignee: "max",
        depends: ["t1"],
      },
    ]);

    const prompts: string[] = [];
    const streamer: LlmStreamer = {
      async stream(request, hooks) {
        if (request.system.includes("Macro")) {
          return { text: "汇总", thinking: "", cancelled: false };
        }
        prompts.push(request.prompt);
        const name = workerName(request.system);
        const text = name === "Mark"
          ? "HANDOFF_SOURCE_MARKER 需求说明"
          : "MAX_OUTPUT 测试报告";
        hooks.onDelta?.(text);
        return { text, thinking: "", cancelled: false };
      },
    };

    const started = startRunForConversation(db, conversation.id, "并行推进交付");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planner(plan),
      llmStreamer: streamer,
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    const messages = listMessagesForRun(db, detail.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      kind: "handoff",
      fromTaskId: detail.tasks[0].id,
      toTaskId: detail.tasks[1].id,
      state: "acknowledged",
    });
    expect(countDeliveries(db, messages[0].id)).toBe(1);
    // 下游 Worker 的 prompt 中包含上游交接内容。
    expect(prompts.at(-1)).toContain("HANDOFF_SOURCE_MARKER");
    expect(prompts.at(-1)).toContain("需求交接");
    expect(detail.events.some((event) => event.type === "message.handoff")).toBe(true);
    expect(detail.events.some((event) => event.type === "message.consumed")).toBe(true);
    expect(detail.events.some((event) => event.type === "message.acknowledged")).toBe(true);
  });

  it("re-delivers to a new attempt without duplicating the handoff message", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    enableLlm(db);
    const plan = planJson([
      { id: "t1", title: "需求交接", goal: "目标 A", assignee: "mark" },
      {
        id: "t2",
        title: "测试接续",
        goal: "目标 B",
        assignee: "max",
        depends: ["t1"],
      },
    ]);

    let maxCalls = 0;
    const streamer: LlmStreamer = {
      async stream(request) {
        if (request.system.includes("Macro")) {
          return { text: "汇总", thinking: "", cancelled: false };
        }
        if (request.system.includes("Max")) {
          maxCalls += 1;
          if (maxCalls === 1) throw new LlmRequestError("rate", { status: 429 });
          return { text: "MAX_OUTPUT", thinking: "", cancelled: false };
        }
        return { text: "MARK_OUTPUT", thinking: "", cancelled: false };
      },
    };

    const started = startRunForConversation(db, conversation.id, "并行推进交付");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planner(plan),
      llmStreamer: streamer,
      retryPolicy: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0, jitter: false },
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    const secondTask = detail.tasks[1];
    expect(
      listAttemptsForTask(db, secondTask.id).map((attempt) => attempt.status),
    ).toEqual(["failed", "succeeded"]);
    const messages = listMessagesForRun(db, detail.id);
    expect(messages).toHaveLength(1);
    expect(messages[0].state).toBe("acknowledged");
    // 两次 Attempt 各消费一次，但消息本身仍只有一条。
    expect(countDeliveries(db, messages[0].id)).toBe(2);
  });

  it("moves handoffs to dead letter when the target task fails terminally", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    enableLlm(db);
    const plan = planJson([
      { id: "t1", title: "需求交接", goal: "目标 A", assignee: "mark" },
      {
        id: "t2",
        title: "测试接续",
        goal: "目标 B",
        assignee: "max",
        depends: ["t1"],
      },
    ]);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const streamer: LlmStreamer = {
      async stream(request) {
        if (request.system.includes("Macro")) {
          return { text: "汇总", thinking: "", cancelled: false };
        }
        if (request.system.includes("Max")) {
          throw new LlmRequestError("rate", { status: 429 });
        }
        return { text: "MARK_OUTPUT", thinking: "", cancelled: false };
      },
    };

    const started = startRunForConversation(db, conversation.id, "并行推进交付");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planner(plan),
      llmStreamer: streamer,
      retryPolicy: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0, jitter: false },
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("failed");
    const messages = listMessagesForRun(db, detail.id);
    expect(messages).toHaveLength(1);
    expect(messages[0].state).toBe("dead_letter");
    expect(messages[0].errorMessage).toBeTruthy();
    expect(detail.events.some((event) => event.type === "message.dead_letter")).toBe(true);
    errorSpy.mockRestore();
  });
});

describe("lease sweep and multi-worker recovery", () => {
  function taskFixture(db: ReturnType<typeof createDatabase>) {
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    const run = createRun(db, conversation.conversation.id, "租约测试");
    const taskId = `task_${randomUUID()}`;
    db.prepare(
      `INSERT INTO task
        (id, run_id, title, assignee_key, status, goal_md, instructions_md,
         acceptance_md, depends_on, purpose, expected_artifacts,
         failure_takeover_key, timeout_ms, sort_order)
       VALUES (?, ?, ?, 'mark', 'todo', '目标', '说明', '["完成"]', '[]', '需求',
               '["需求"]', 'macro', 600000, 1)`,
    ).run(taskId, run.id, "租约任务");
    return { conversation: conversation.conversation, run, taskId };
  }

  it("expires a dead worker lease, resets the task and rejects the old fencing token", () => {
    const db = createDatabase(":memory:");
    const { run, taskId } = taskFixture(db);

    const first = claimTaskAttempt(db, {
      runId: run.id,
      taskId,
      workerId: "worker_dead",
      leaseMs: 1,
      now: new Date(Date.now() - 5_000),
    })!;
    beginTaskAttempt(db, first.id, { leaseMs: 1, now: new Date(Date.now() - 5_000) });
    expect(listExpiredAttempts(db)).toHaveLength(1);

    return sweepOrchestration(db, { resume: false }).then((result) => {
      expect(result.lost).toHaveLength(1);
      expect(getAttempt(db, first.id)?.status).toBe("lost");
      expect(listRunTasks(db, run.id)[0].status).toBe("todo");
      expect(
        db.prepare("SELECT type FROM run_event WHERE run_id = ? AND type = 'attempt.lost'").get(run.id),
      ).toBeTruthy();

      const second = claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_alive" })!;
      expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
      // 旧 Worker 的迟到提交被 fencing 拒绝。
      expect(
        completeTaskAttempt(db, {
          attemptId: first.id,
          fencingToken: first.fencingToken,
          outputMd: "旧结果",
        }),
      ).toBe(false);
      expect(
        completeTaskAttempt(db, {
          attemptId: second.id,
          fencingToken: second.fencingToken,
          outputMd: "新结果",
        }),
      ).toBe(true);
    });
  });

  it("resumes a run whose orchestrator lease was lost", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
    );
    if (!started.ok) throw new Error("start failed");

    await expect(
      executeRun(db, started.value.run.id, { chunkDelayMs: 0, interruptAfterTask: 1 }),
    ).rejects.toThrow("simulated process exit");
    expect(getRun(db, started.value.run.id)?.status).toBe("running");

    const swept = await sweepOrchestration(db, { resume: true });
    expect(swept.resumed).toContain(started.value.run.id);

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (getRun(db, started.value.run.id)?.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    expect(detail.tasks.every((task) => task.status === "done")).toBe(true);
    expect(detail.events.filter((event) => event.type === "plan.created")).toHaveLength(1);
  });
});

describe("execution-plane adapter boundary", () => {
  it("executes a task through an injected adapter with the attempt idempotency key", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const invocations: AgentInvocation[] = [];
    const adapter: AgentAdapter = {
      async invoke(invocation) {
        invocations.push(invocation);
        return {
          status: "succeeded",
          text: "ADAPTER_OUTPUT",
          thinking: "adapter thinking",
          source: "llm",
        };
      },
    };

    const started = startRunForConversation(db, conversation.id, "@Mark 请总结");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      agentAdapter: adapter,
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    expect(detail.tasks[0].outputMd).toBe("ADAPTER_OUTPUT");
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      runId: detail.id,
      taskId: detail.tasks[0].id,
      agentKey: "mark",
      idempotencyKey: `${detail.id}:${detail.tasks[0].id}:1`,
    });
    expect(invocations[0].attemptId).toBeTruthy();
    expect(invocations[0].deadlineAt).toBeTruthy();
    expect(invocations[0].acceptanceCriteria.length).toBeGreaterThan(0);
  });

  it("treats an adapter failure status as a retryable task failure with stable classification", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    let calls = 0;
    const adapter: AgentAdapter = {
      async invoke() {
        calls += 1;
        if (calls === 1) {
          return { status: "failed", text: "", thinking: "", source: "fallback", error: "模型服务响应超时" };
        }
        return { status: "succeeded", text: "ADAPTER_RETRY_OK", thinking: "", source: "llm" };
      },
    };

    const started = startRunForConversation(db, conversation.id, "@Mark 请总结");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      agentAdapter: adapter,
      retryPolicy: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0, jitter: false },
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    expect(detail.tasks[0].outputMd).toBe("ADAPTER_RETRY_OK");
    expect(
      listAttemptsForTask(db, detail.tasks[0].id).map((attempt) => attempt.status),
    ).toEqual(["failed", "succeeded"]);
  });
});

describe("DAG claim guard", () => {
  it("refuses to claim a task before all dependencies are done", () => {
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    const run = createRun(db, conversation.conversation.id, "依赖测试");
    const firstId = `task_${randomUUID()}`;
    const secondId = `task_${randomUUID()}`;
    const insert = db.prepare(
      `INSERT INTO task
        (id, run_id, title, assignee_key, status, goal_md, instructions_md,
         acceptance_md, depends_on, purpose, expected_artifacts,
         failure_takeover_key, timeout_ms, sort_order)
       VALUES (?, ?, ?, 'mark', 'todo', '目标', '说明', '["完成"]', ?, '需求',
               '["需求"]', 'macro', 600000, ?)`,
    );
    insert.run(firstId, run.id, "前置任务", "[]", 1);
    insert.run(secondId, run.id, "后续任务", JSON.stringify([firstId]), 2);

    expect(
      claimTaskAttempt(db, { runId: run.id, taskId: secondId, workerId: "worker_a" }),
    ).toBeNull();

    const first = claimTaskAttempt(db, { runId: run.id, taskId: firstId, workerId: "worker_a" })!;
    completeTaskAttempt(db, {
      attemptId: first.id,
      fencingToken: first.fencingToken,
      outputMd: "前置完成",
    });
    expect(
      claimTaskAttempt(db, { runId: run.id, taskId: secondId, workerId: "worker_a" }),
    ).not.toBeNull();
  });
});
