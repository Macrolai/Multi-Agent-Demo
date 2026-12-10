import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimTaskAttempt,
  listAttemptsForTask,
} from "@/lib/attempts";
import { resetConcurrencyPoolsForTests } from "@/lib/concurrency";
import { createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import type { PlannedTask } from "@/lib/planning";
import type { LlmStreamer } from "@/lib/llm";
import {
  consumeMessagesForTask,
  countDeliveries,
  getAgentMessage,
  HandoffContractError,
  listMessagesForRun,
  sendAgentMessage,
} from "@/lib/mailbox";
import { collectMetrics } from "@/lib/observability";
import { createRun, executeRun, getRunDetail, listRunTasks, startRunForConversation } from "@/lib/runs";
import { appendEvent, listRunEvents } from "@/lib/run-events";
import { insertPlanTasks } from "@/lib/plan-tasks";
import { saveLlmSettings } from "@/lib/settings";
import {
  enforceRunTaskEnvelopes,
  TaskEnvelopeError,
  validateTaskEnvelope,
} from "@/lib/task-envelope";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
  resetConcurrencyPoolsForTests();
  vi.unstubAllEnvs();
});

const validCandidate = {
  owner: "mark",
  goal: "梳理需求",
  instructions: "输出需求说明",
  expectedArtifacts: ["需求说明"],
  acceptanceCriteria: ["覆盖主流程"],
  dependsOn: [],
  failureTakeover: "macro",
  timeoutMs: 600_000,
  maxAttempts: 3,
  requiresApproval: false,
};

const validPlannedTask = (overrides: Partial<PlannedTask> = {}): PlannedTask => ({
  id: "t1",
  title: "梳理需求",
  goal: "梳理需求",
  assigneeKey: "mark",
  rationale: "由产品负责",
  instructions: "输出需求说明",
  acceptanceCriteria: ["覆盖主流程"],
  dependsOn: [],
  purpose: "需求说明",
  expectedArtifacts: ["需求说明"],
  failureTakeoverKey: "macro",
  timeoutMs: 600_000,
  requiresApproval: false,
  ...overrides,
});

function setupRun(db: ReturnType<typeof createDatabase>) {
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const run = createRun(db, conversation.conversation.id, "T3 测试");
  return { conversation: conversation.conversation, run };
}

function insertTask(
  db: ReturnType<typeof createDatabase>,
  runId: string,
  overrides: Record<string, unknown> = {},
) {
  const id = `task_${randomUUID()}`;
  const values = {
    title: "契约任务",
    assignee: "mark",
    goal: "目标",
    instructions: "说明",
    acceptance: JSON.stringify(["完成"]),
    dependsOn: JSON.stringify([]),
    purpose: "需求",
    expected: JSON.stringify(["需求"]),
    takeover: "macro",
    timeout: 600_000,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, goal_md, instructions_md,
       acceptance_md, depends_on, purpose, expected_artifacts,
       failure_takeover_key, timeout_ms, sort_order)
     VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    id,
    runId,
    values.title,
    values.assignee,
    values.goal,
    values.instructions,
    values.acceptance,
    values.dependsOn,
    values.purpose,
    values.expected,
    values.takeover,
    values.timeout,
  );
  return id;
}

function handoffPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fromTaskId: "task_upstream",
    title: "上游任务",
    agentKey: "mark",
    excerpt: "上游摘要",
    outputDigest: "digest",
    artifact: null,
    upstreamArtifacts: ["需求说明"],
    owner: "max",
    acceptanceCriteria: ["测试覆盖核心路径"],
    failureTakeover: "macro",
    ...overrides,
  };
}

function saveLlm(db: ReturnType<typeof createDatabase>) {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

function planStreamer(tasks: Record<string, unknown>[]): LlmStreamer {
  return {
    async stream() {
      return { text: JSON.stringify({ tasks }), thinking: "", cancelled: false };
    },
  };
}

function workerStreamer(delayMs = 0): LlmStreamer {
  return {
    async stream(request, hooks) {
      if (request.system.includes("Macro")) {
        return { text: "汇总", thinking: "", cancelled: false };
      }
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      hooks.onDelta?.("OUTPUT");
      return { text: "OUTPUT", thinking: "", cancelled: false };
    },
  };
}

function planTaskPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    title: "梳理需求",
    goal: "梳理需求",
    assignee: "mark",
    rationale: "由产品负责",
    instructions: "输出需求说明",
    acceptance_criteria: ["覆盖主流程"],
    expected_artifacts: ["需求说明"],
    failure_takeover: "macro",
    timeout_minutes: 10,
    depends_on: [],
    ...overrides,
  };
}

describe("T3 task envelope validation", () => {
  it("rejects missing acceptance criteria, failure takeover and expected artifacts", () => {
    expect(validateTaskEnvelope(validCandidate).owner).toBe("mark");

    const missingAcceptance = { ...validCandidate, acceptanceCriteria: [] };
    expect(() => validateTaskEnvelope(missingAcceptance)).toThrow(TaskEnvelopeError);
    expect(validateTaskEnvelopeIssues(missingAcceptance)).toContain("acceptance_criteria_missing");

    const missingTakeover = { ...validCandidate, failureTakeover: null };
    expect(validateTaskEnvelopeIssues(missingTakeover)).toContain("failure_takeover_missing");

    const missingArtifacts = { ...validCandidate, expectedArtifacts: [] };
    expect(validateTaskEnvelopeIssues(missingArtifacts)).toContain(
      "expected_artifacts_missing",
    );

    const unknownTakeover = { ...validCandidate, failureTakeover: "nobody" };
    expect(validateTaskEnvelopeIssues(unknownTakeover)).toContain(
      "failure_takeover_unknown",
    );

    const badBudget = { ...validCandidate, timeoutMs: 0 };
    expect(validateTaskEnvelopeIssues(badBudget)).toContain("budget_invalid");
  });

  it("refuses to create tasks when a plan envelope is incomplete", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    expect(() =>
      insertPlanTasks(db, {
        runId: run.id,
        planVersion: 1,
        tasks: [validPlannedTask({ acceptanceCriteria: [] })],
      }),
    ).toThrow(TaskEnvelopeError);
    // 校验发生在写入前，不能留下部分任务。
    expect(listRunTasks(db, run.id)).toHaveLength(0);
  });

  it("rejects an invalid persisted task at claim time with an auditable event", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id, { expected: JSON.stringify([]) });

    expect(
      claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_a" }),
    ).toBeNull();
    expect(listAttemptsForTask(db, taskId)).toHaveLength(0);
    expect(db.prepare("SELECT status, error_class FROM task WHERE id = ?").get(taskId)).toMatchObject({
      status: "failed",
      error_class: "validation",
    });
    const rejected = listRunEvents(db, run.id).find(
      (event) => event.type === "task.contract_rejected",
    );
    expect(rejected?.payload).toMatchObject({ code: "task_envelope_invalid" });
    const issues = rejected?.payload.issues as { code: string }[];
    expect(issues.map((issue) => issue.code)).toContain("expected_artifacts_missing");
  });

  it("backfills deterministic envelope defaults for historical tasks on reopen", () => {
    const root = makeTempRoot("atoms-t3-");
    const dbPath = path.join(root, "atoms.db");
    let db = createDatabase(dbPath);
    const { run } = setupRun(db);
    const taskId = "task_legacy";
    db.prepare(
      `INSERT INTO task
        (id, run_id, title, assignee_key, status, goal_md, instructions_md,
         acceptance_md, depends_on, purpose, expected_artifacts, sort_order)
       VALUES (?, ?, '历史任务', 'mark', 'todo', NULL, NULL, NULL, '[]',
               '历史产出', '[]', 1)`,
    ).run(taskId, run.id);
    db.close();

    db = createDatabase(dbPath);
    expect(
      db
        .prepare(
          `SELECT goal_md, instructions_md, acceptance_md, expected_artifacts,
                  failure_takeover_key, timeout_ms
           FROM task WHERE id = ?`,
        )
        .get(taskId),
    ).toMatchObject({
      goal_md: "历史任务",
      instructions_md: "历史任务",
      failure_takeover_key: "macro",
      timeout_ms: 600000,
    });
    const row = db.prepare("SELECT acceptance_md, expected_artifacts FROM task WHERE id = ?").get(taskId) as {
      acceptance_md: string;
      expected_artifacts: string;
    };
    expect(JSON.parse(row.acceptance_md)).not.toHaveLength(0);
    expect(JSON.parse(row.expected_artifacts)).toEqual(["历史产出"]);
    // 升级后的历史 Run 可以继续恢复，不被信封校验拒绝。
    expect(enforceRunTaskEnvelopes(db, run.id)).toEqual([]);
    db.close();
  });

  it("validates persisted envelopes again at recovery entry", async () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    db.prepare("UPDATE run SET status = 'running' WHERE id = ?").run(run.id);
    const taskId = insertTask(db, run.id, { acceptance: JSON.stringify([]) });

    const rejected = enforceRunTaskEnvelopes(db, run.id);
    expect(rejected).toEqual([taskId]);

    // 直接走恢复执行：不合规任务失败，Run 终止并记录失败接管人。
    const detail = await executeRun(db, run.id, { chunkDelayMs: 0 });
    expect(detail.status).toBe("failed");
    expect(getRunDetail(db, run.id)!.tasks[0].status).toBe("failed");
    const events = listRunEvents(db, run.id);
    expect(events.some((event) => event.type === "task.contract_rejected")).toBe(true);
    const takeover = events.find((event) => event.type === "task.takeover_required");
    expect(takeover?.payload).toMatchObject({ failureTakeover: "macro" });
  });
});

describe("T3 handoff contract", () => {
  it("refuses to send a handoff without downstream acceptance, owner and takeover", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);

    expect(() =>
      sendAgentMessage(db, {
        runId: run.id,
        toAgent: "max",
        toTaskId: taskId,
        kind: "handoff",
        payload: { title: "只有标题" },
      }),
    ).toThrow(HandoffContractError);

    try {
      sendAgentMessage(db, {
        runId: run.id,
        toAgent: "max",
        toTaskId: taskId,
        kind: "handoff",
        payload: handoffPayload({ acceptanceCriteria: [] }),
      });
      throw new Error("expected HandoffContractError");
    } catch (error) {
      expect(error).toBeInstanceOf(HandoffContractError);
      expect((error as HandoffContractError).code).toBe("handoff_contract_invalid");
      expect((error as HandoffContractError).issues.map((issue) => issue.code)).toContain(
        "missing_acceptance_criteria",
      );
    }

    const sent = sendAgentMessage(db, {
      runId: run.id,
      toAgent: "max",
      toTaskId: taskId,
      kind: "handoff",
      payload: handoffPayload(),
    });
    expect(sent.message.payload).toMatchObject({
      owner: "max",
      failureTakeover: "macro",
      upstreamArtifacts: ["需求说明"],
    });
    expect(collectMetrics(db).mailbox.pending).toBe(1);
  });

  it("dead-letters a handoff whose persisted contract is invalid at consumption", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    const messageId = "message_invalid";
    db.prepare(
      `INSERT INTO agent_message
        (id, run_id, from_agent, to_agent, from_task_id, to_task_id, kind,
         correlation_id, payload_json, state, attempts, available_at, created_at)
       VALUES (?, ?, 'mark', 'mark', 'task_up', ?, 'handoff', ?, ?, 'pending', 0, ?, ?)`,
    ).run(
      messageId,
      run.id,
      taskId,
      `${run.id}:invalid-handoff`,
      JSON.stringify(handoffPayload({ acceptanceCriteria: [], owner: "mark" })),
      new Date().toISOString(),
      new Date().toISOString(),
    );

    const consumed = consumeMessagesForTask(db, { taskId, consumerId: "attempt_1" });
    expect(consumed).toHaveLength(0);
    expect(getAgentMessage(db, messageId)).toMatchObject({
      state: "dead_letter",
      errorMessage: expect.stringContaining("handoff 契约不完整"),
    });
    expect(countDeliveries(db, messageId)).toBe(0);
    const event = listRunEvents(db, run.id).find(
      (entry) =>
        entry.type === "message.dead_letter" &&
        entry.payload.code === "handoff_contract_invalid",
    );
    expect(event).toBeTruthy();
    expect(collectMetrics(db).alerts.some((alert) => alert.code === "mailbox_dead_letter")).toBe(
      true,
    );
  });
});

describe("T3 mailbox idempotency, retry limit and dead letter", () => {
  it("keeps duplicate deliveries idempotent for the same consumer", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    const sent = sendAgentMessage(db, {
      runId: run.id,
      toAgent: "mark",
      toTaskId: taskId,
      kind: "event",
      payload: { note: "上游事件" },
    });

    const first = consumeMessagesForTask(db, { taskId, consumerId: "attempt_1" });
    const duplicate = consumeMessagesForTask(db, { taskId, consumerId: "attempt_1" });
    expect(first[0].firstDelivery).toBe(true);
    expect(duplicate[0].firstDelivery).toBe(false);
    expect(countDeliveries(db, sent.message.id)).toBe(1);
    expect(getAgentMessage(db, sent.message.id)?.attempts).toBe(1);

    const retry = consumeMessagesForTask(db, { taskId, consumerId: "attempt_2" });
    expect(retry[0].firstDelivery).toBe(true);
    expect(countDeliveries(db, sent.message.id)).toBe(2);
    expect(getAgentMessage(db, sent.message.id)?.attempts).toBe(2);
  });

  it("moves messages beyond the delivery limit to dead letter instead of losing them", () => {
    const db = createDatabase(":memory:");
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    const sent = sendAgentMessage(db, {
      runId: run.id,
      toTaskId: taskId,
      kind: "event",
      payload: { note: "重试上限" },
    });

    consumeMessagesForTask(db, { taskId, consumerId: "attempt_1", maxDeliveries: 2 });
    consumeMessagesForTask(db, { taskId, consumerId: "attempt_2", maxDeliveries: 2 });
    const overLimit = consumeMessagesForTask(db, {
      taskId,
      consumerId: "attempt_3",
      maxDeliveries: 2,
    });

    expect(overLimit).toHaveLength(0);
    expect(getAgentMessage(db, sent.message.id)).toMatchObject({
      state: "dead_letter",
      errorMessage: expect.stringContaining("投递次数超过上限"),
    });
    expect(countDeliveries(db, sent.message.id)).toBe(2);
    const deadLetter = listRunEvents(db, run.id).find(
      (entry) =>
        entry.type === "message.dead_letter" &&
        entry.payload.code === "delivery_limit_exceeded",
    );
    expect(deadLetter?.payload).toMatchObject({ limit: 2, attempts: 2 });
    const metrics = collectMetrics(db);
    expect(metrics.mailbox.deadLetter).toBe(1);
    expect(metrics.alerts.some((alert) => alert.code === "mailbox_dead_letter")).toBe(true);
  });
});

describe("T3 recovery across process restart", () => {
  it("resumes tasks, attempts and mailbox after reopening the database", async () => {
    const root = makeTempRoot("atoms-t3-");
    const dbPath = path.join(root, "atoms.db");
    let db = createDatabase(dbPath);
    saveLlm(db);
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");

    const plan = planStreamer([
      planTaskPayload({
        id: "t1",
        title: "需求交接",
        goal: "完成需求交接",
        expected_artifacts: ["需求说明"],
        failure_takeover: "max",
      }),
      planTaskPayload({
        id: "t2",
        title: "测试接续",
        goal: "完成测试接续",
        assignee: "max",
        acceptance_criteria: ["覆盖回归"],
        expected_artifacts: ["测试报告"],
        failure_takeover: "macro",
        depends_on: ["t1"],
      }),
    ]);
    const started = startRunForConversation(db, conversation.conversation.id, "并行推进交付");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;

    await expect(
      executeRun(db, runId, {
        chunkDelayMs: 0,
        planStreamer: plan,
        llmStreamer: workerStreamer(),
        interruptAfterTask: 1,
      }),
    ).rejects.toThrow("simulated process exit");

    const handoffs = listMessagesForRun(db, runId);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({ kind: "handoff", state: "pending" });
    expect(handoffs[0].payload).toMatchObject({
      owner: "max",
      failureTakeover: "macro",
      acceptanceCriteria: ["覆盖回归"],
    });
    expect((handoffs[0].payload.upstreamArtifacts as string[]).length).toBeGreaterThan(0);
    const firstTaskId = listRunTasks(db, runId)[0].id;
    const firstAttempt = listAttemptsForTask(db, firstTaskId)[0];
    expect(firstAttempt.status).toBe("succeeded");

    db.close();
    db = createDatabase(dbPath);
    // 重启后任务、Attempt 与 mailbox 仍在。
    expect(db.prepare("SELECT status FROM task WHERE id = ?").get(firstTaskId)).toMatchObject({
      status: "done",
    });
    expect(db.prepare("SELECT status FROM task_attempt WHERE id = ?").get(firstAttempt.id)).toMatchObject({
      status: "succeeded",
    });
    expect(listMessagesForRun(db, runId)[0].state).toBe("pending");

    await executeRun(db, runId, { chunkDelayMs: 0, llmStreamer: workerStreamer() });
    const detail = getRunDetail(db, runId)!;
    expect(detail.status).toBe("done");
    expect(detail.tasks.every((task) => task.status === "done")).toBe(true);
    expect(listMessagesForRun(db, runId)[0].state).toBe("acknowledged");
    expect(listRunEvents(db, runId).some((event) => event.type === "run.resumed")).toBe(true);
    db.close();
  });

  it("persists dead-letter state across restart", () => {
    const root = makeTempRoot("atoms-t3-");
    const dbPath = path.join(root, "atoms.db");
    let db = createDatabase(dbPath);
    const { run } = setupRun(db);
    const taskId = insertTask(db, run.id);
    const messageId = "message_persisted_dead";
    db.prepare(
      `INSERT INTO agent_message
        (id, run_id, to_task_id, kind, state, attempts, error_message,
         dead_lettered_at, created_at)
       VALUES (?, ?, ?, 'event', 'dead_letter', 5, '超过重试上限', ?, ?)`,
    ).run(
      messageId,
      run.id,
      taskId,
      new Date().toISOString(),
      new Date().toISOString(),
    );
    appendEvent(db, run.id, "message.dead_letter", {
      taskId,
      payload: { messageId, code: "delivery_limit_exceeded" },
    });
    db.close();

    db = createDatabase(dbPath);
    expect(getAgentMessage(db, messageId)).toMatchObject({
      state: "dead_letter",
      attempts: 5,
      errorMessage: "超过重试上限",
    });
    expect(
      listRunEvents(db, run.id).some(
        (event) =>
          event.type === "message.dead_letter" &&
          event.payload.code === "delivery_limit_exceeded",
      ),
    ).toBe(true);
    db.close();
  });

  it("enforces the per-attempt timeout budget", async () => {
    const db = createDatabase(":memory:");
    saveLlm(db);
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    const plan = planStreamer([
      planTaskPayload({ timeout_minutes: 0.001 }),
    ]);
    const started = startRunForConversation(db, conversation.conversation.id, "超时预算验证");
    if (!started.ok) throw new Error("start failed");

    const started_at = Date.now();
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: plan,
      llmStreamer: workerStreamer(200),
      retryPolicy: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0, jitter: false },
    });
    const elapsed = Date.now() - started_at;

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("failed");
    expect(detail.tasks[0].errorClass).toBe("transient");
    expect(detail.tasks[0].errorMessage).toContain("超时");
    expect(elapsed).toBeLessThan(190);
    const failed = detail.events.find((event) => event.type === "task.failed");
    expect(failed?.payload).toMatchObject({ code: "timeout" });
  });
});

/** 收集结构化工单，避免测试里重复 try/catch。 */
function validateTaskEnvelopeIssues(candidate: Record<string, unknown>): string[] {
  try {
    validateTaskEnvelope(candidate);
    return [];
  } catch (error) {
    if (error instanceof TaskEnvelopeError) return error.issues.map((issue) => issue.code);
    throw error;
  }
}
