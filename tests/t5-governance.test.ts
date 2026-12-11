import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as governanceGet } from "@/app/api/runs/[id]/governance/route";
import { createConversation } from "@/lib/conversations";
import {
  abandonCompensation,
  CompensationUnknownError,
  enqueueCompensation,
  getCompensation,
  listCompensationsForRun,
  recoverStaleCompensations,
  retryCompensation,
  runCompensations,
} from "@/lib/compensation";
import { createDatabase, getDb, resetDbForTests } from "@/lib/db";
import {
  decideRun,
  expireDueApprovals,
  requestApproval,
} from "@/lib/decisions";
import {
  expireEscalations,
  listEscalationsForRun,
  startEscalation,
} from "@/lib/escalation";
import {
  evaluateTaskCompletionGate,
  listEvidenceForRun,
  recordEvidence,
} from "@/lib/evidence";
import type { LlmStreamer } from "@/lib/llm";
import { createProject } from "@/lib/projects";
import { sweepOrchestration } from "@/lib/recovery";
import {
  readTaskRisk,
  refreshRunRisk,
  refreshTaskRisk,
} from "@/lib/risk";
import { claimTaskAttempt } from "@/lib/attempts";
import {
  createRun,
  executeRun,
  getRun,
  getRunDetail,
  startRunForConversation,
} from "@/lib/runs";
import { collectMetrics } from "@/lib/observability";
import { metricsToPrometheus } from "@/lib/prometheus";
import { saveLlmSettings } from "@/lib/settings";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

type TestDb = ReturnType<typeof createDatabase>;

afterEach(() => {
  cleanupTempRoots();
  vi.unstubAllEnvs();
});

function projectFixture(db: TestDb) {
  const root = makeTempRoot();
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const project = createProject(db, { name: `T5 项目 ${Date.now()}`, folder_path: folder }, { allowedRoots: [root] });
  if (!project.ok) throw new Error("project setup failed");
  const conversation = createConversation(db, { project_id: project.project.id });
  if (!conversation.ok) throw new Error("conversation setup failed");
  return { project: project.project, conversation: conversation.conversation };
}

function enableLlm(db: TestDb): void {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

function insertTask(
  db: TestDb,
  runId: string,
  overrides: Record<string, unknown> = {},
): string {
  const id = `task_${randomUUID()}`;
  const values = {
    title: "治理任务",
    assignee: "mark",
    requiresApproval: 0,
    maxAttempts: 3,
    externalSideEffects: 0,
    sensitiveData: 0,
    tokenBudget: 0,
    riskLevel: "low",
    riskReasons: "[]",
    failureTakeover: "macro",
    ...overrides,
  };
  db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, goal_md, instructions_md,
       acceptance_md, depends_on, purpose, expected_artifacts,
       failure_takeover_key, timeout_ms, requires_approval, max_attempts,
       external_side_effects, sensitive_data, token_budget, risk_level,
       risk_reasons_json, sort_order)
     VALUES (?, ?, ?, ?, 'todo', '目标', '说明', '["完成"]', '[]', '产出',
             '["产出"]', ?, 600000, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    id,
    runId,
    values.title,
    values.assignee,
    values.failureTakeover,
    values.requiresApproval,
    values.maxAttempts,
    values.externalSideEffects,
    values.sensitiveData,
    values.tokenBudget,
    values.riskLevel,
    values.riskReasons,
  );
  return id;
}

function markTaskDone(db: TestDb, taskId: string): void {
  db.prepare("UPDATE task SET status = 'done', version = version + 1 WHERE id = ?").run(taskId);
}

function riskPlan(): string {
  return JSON.stringify({
    tasks: [
      {
        id: "t1",
        title: "外部发布",
        goal: "执行外部发布",
        assignee: "mark",
        rationale: "涉及外部副作用",
        instructions: "输出发布说明",
        acceptance_criteria: ["说明可验收"],
        expected_artifacts: ["发布说明"],
        depends_on: [],
        failure_takeover: "macro",
        timeout_minutes: 10,
        requires_approval: false,
        external_side_effects: true,
      },
    ],
  });
}

function planStreamer(text: string): LlmStreamer {
  return {
    async stream() {
      return { text, thinking: "", cancelled: false };
    },
  };
}

const workerStreamer: LlmStreamer = {
  async stream() {
    return { text: "OUTPUT", thinking: "", cancelled: false };
  },
};

const failingAdapter = {
  async invoke(): Promise<never> {
    throw new Error("模型服务暂时不可用（HTTP 503）");
  },
};

describe("T5 deterministic risk grading", () => {
  it("persists reproducible levels and reasons, and aggregates to the run", () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "风险分级");
    const taskId = insertTask(db, run.id, {
      requiresApproval: 1,
      failureTakeover: "ghost",
      tokenBudget: 250_000,
    });

    const first = refreshTaskRisk(db, taskId)!;
    const second = refreshTaskRisk(db, taskId)!;
    expect(first.level).toBe("critical");
    expect(first.score).toBe(second.score);
    expect(first.reasons.map((reason) => reason.code)).toEqual(
      second.reasons.map((reason) => reason.code),
    );
    expect(first.reasons.map((reason) => reason.code)).toEqual(
      expect.arrayContaining([
        "requires_approval",
        "unknown_takeover",
        "critical_token_budget",
      ]),
    );
    expect(first.requiresApproval).toBe(true);
    expect(
      db.prepare("SELECT risk_level FROM task WHERE id = ?").get(taskId),
    ).toMatchObject({ risk_level: "critical" });

    const runRisk = refreshRunRisk(db, run.id)!;
    expect(runRisk.level).toBe("critical");
    expect(getRunDetail(db, run.id)!.riskLevel).toBe("critical");
    expect(getRunDetail(db, run.id)!.tasks[0].riskLevel).toBe("critical");
  });

  it("raises risk for cross-tenant data and sensitive markers", () => {
    const db = createDatabase(":memory:");
    const { project, conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "跨租户");
    // Run 创建后再改变项目租户，模拟跨租户数据访问。
    db.prepare("UPDATE project SET tenant_id = 'tenant_b' WHERE id = ?").run(project.id);
    const taskId = insertTask(db, run.id, { sensitiveData: 1 });

    const risk = readTaskRisk(db, taskId)!;
    expect(risk.level).toBe("critical");
    expect(risk.reasons.map((reason) => reason.code)).toEqual(
      expect.arrayContaining(["sensitive_data", "cross_tenant_data"]),
    );
  });
});

describe("T5 high-risk execution gate", () => {
  it("blocks execution until approval, even without any policy env override", async () => {
    vi.stubEnv("ATOMS_POLICY_REQUIRE_APPROVAL", "");
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    enableLlm(db);
    const started = startRunForConversation(db, conversation.id, "执行外部发布流程");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;

    await executeRun(db, runId, {
      chunkDelayMs: 0,
      planStreamer: planStreamer(riskPlan()),
      llmStreamer: workerStreamer,
    });
    let detail = getRunDetail(db, runId)!;
    expect(detail.status).toBe("waiting_input");
    expect(detail.tasks[0].riskLevel).toBe("high");
    expect(detail.attempts).toHaveLength(0);
    expect(detail.decisions).toHaveLength(1);
    expect(detail.decisions[0]).toMatchObject({
      status: "pending",
      kind: "approval",
      riskLevel: "high",
    });
    expect(detail.events.some((event) => event.type === "risk.scored")).toBe(true);

    const approved = decideRun(db, detail.decisions[0].id, {
      status: "approved",
      decidedBy: "tester",
    });
    expect(approved.ok).toBe(true);

    await executeRun(db, runId, {
      chunkDelayMs: 0,
      planStreamer: planStreamer(riskPlan()),
      llmStreamer: workerStreamer,
    });
    detail = getRunDetail(db, runId)!;
    expect(detail.status).toBe("done");
    expect(detail.acceptanceStatus).toBe("ready");
    expect(detail.tasks[0].riskLevel).toBe("high");
  });

  it("requires approval and artifact evidence at the completion gate", () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "门禁");
    const taskId = insertTask(db, run.id, { riskLevel: "high" });
    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "worker_t5",
      content: "passed",
    });
    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "artifact",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "worker_t5",
      content: "OUTPUT",
    });
    markTaskDone(db, taskId);

    let gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(false);
    expect(gate.riskLevel).toBe("high");
    expect(gate.issues.map((issue) => issue.code)).toContain("risk_approval_missing");

    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "approval",
      sourceLevel: "platform_fact",
      result: "passed",
      collector: "human:tester",
      content: "approved",
    });
    gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(true);

    db.prepare("UPDATE task SET risk_level = 'critical' WHERE id = ?").run(taskId);
    gate = evaluateTaskCompletionGate(db, taskId)!;
    expect(gate.passed).toBe(false);
    expect(gate.issues.map((issue) => issue.code)).toContain("independent_evidence_required");

    recordEvidence(db, {
      runId: run.id,
      taskId,
      kind: "test_output",
      sourceLevel: "independently_verified",
      result: "passed",
      collector: "verifier:qa",
      command: "npm test",
      exitCode: 0,
      content: "independent passed",
    });
    expect(evaluateTaskCompletionGate(db, taskId)!.passed).toBe(true);
  });
});

describe("T5 timeout escalation chain", () => {
  it("escalates retry exhaustion to a human decision and resumes or terminates accordingly", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    enableLlm(db);
    const started = startRunForConversation(db, conversation.id, "执行外部发布流程");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;

    await executeRun(db, runId, {
      chunkDelayMs: 0,
      planStreamer: planStreamer(riskPlan()),
      llmStreamer: workerStreamer,
    });
    let detail = getRunDetail(db, runId)!;
    decideRun(db, detail.decisions[0].id, { status: "approved", decidedBy: "tester" });

    await executeRun(db, runId, {
      chunkDelayMs: 0,
      agentAdapter: failingAdapter,
    });
    detail = getRunDetail(db, runId)!;
    expect(detail.status).toBe("waiting_input");
    expect(detail.attempts).toHaveLength(3);
    expect(detail.escalations).toHaveLength(1);
    expect(detail.escalations[0]).toMatchObject({
      stage: "human_decision",
      status: "waiting_input",
      takeoverKey: "macro",
    });
    const escalationDecision = detail.decisions.find((decision) => decision.kind === "escalation")!;
    expect(escalationDecision).toMatchObject({ status: "pending", riskLevel: "high" });
    expect(detail.events.some((event) => event.type === "escalation.created")).toBe(true);
    expect(detail.events.some((event) => event.type === "escalation.takeover")).toBe(true);
    expect(detail.events.some((event) => event.type === "escalation.waiting_input")).toBe(true);

    // 重启后仍能还原升级状态：等待中的决策阻止重新领取任务。
    await executeRun(db, runId, { chunkDelayMs: 0 });
    expect(getRun(db, runId)!.status).toBe("waiting_input");

    decideRun(db, escalationDecision.id, {
      status: "rejected",
      decidedBy: "tester",
      note: "不接受接管",
    });
    expect(listEscalationsForRun(db, runId)[0].status).toBe("terminal");
    await executeRun(db, runId, { chunkDelayMs: 0 });
    const failed = getRunDetail(db, runId)!;
    expect(failed.status).toBe("failed");
    expect(failed.tasks[0].errorClass).toBe("policy");
    expect(failed.escalations[0].status).toBe("terminal");
  });

  it("terminates low-risk escalation without waiting for a human", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    enableLlm(db);
    const started = startRunForConversation(db, conversation.id, "普通失败任务");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    const plan = JSON.stringify({
      tasks: [
        {
          id: "t1",
          title: "普通任务",
          goal: "完成普通任务",
          assignee: "mark",
          rationale: "普通执行",
          instructions: "输出说明",
          acceptance_criteria: ["完成"],
          expected_artifacts: ["说明"],
          depends_on: [],
          failure_takeover: "macro",
          timeout_minutes: 10,
          requires_approval: false,
        },
      ],
    });
    await executeRun(db, runId, {
      chunkDelayMs: 0,
      planStreamer: planStreamer(plan),
      agentAdapter: failingAdapter,
    });
    const detail = getRunDetail(db, runId)!;
    expect(detail.status).toBe("failed");
    expect(detail.escalations).toHaveLength(1);
    expect(detail.escalations[0]).toMatchObject({ stage: "terminal", status: "terminal" });
    expect(detail.decisions).toHaveLength(0);
  });

  it("converges a timed-out escalation to an explicit terminal state with evidence", () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "升级超时");
    const taskId = insertTask(db, run.id, { externalSideEffects: 1, status: "failed" });
    db.prepare("UPDATE run SET status = 'running' WHERE id = ?").run(run.id);
    refreshTaskRisk(db, taskId);

    const started = startEscalation(db, {
      runId: run.id,
      taskId,
      reason: "重试耗尽",
      errorClass: "transient",
      errorCode: "timeout",
    });
    expect(started.requiresHuman).toBe(true);
    expect(getRun(db, run.id)!.status).toBe("waiting_input");

    const expired = expireEscalations(db, {
      now: new Date(Date.now() + 31 * 60_000),
    });
    expect(expired).toHaveLength(1);
    expect(listEscalationsForRun(db, run.id)[0].status).toBe("terminal");
    expect(getRun(db, run.id)!.status).toBe("failed");
    expect(
      db.prepare("SELECT status, error_class FROM task WHERE id = ?").get(taskId),
    ).toMatchObject({ status: "failed", error_class: "policy" });
    const decision = db
      .prepare("SELECT id, status FROM run_decision WHERE run_id = ? AND kind = 'escalation'")
      .get(run.id) as { id: string; status: string };
    expect(decision.status).toBe("expired");
    const approvalEvidence = listEvidenceForRun(db, run.id).filter(
      (record) => record.kind === "approval",
    );
    expect(approvalEvidence).toHaveLength(1);
    expect(approvalEvidence[0]).toMatchObject({ result: "failed", sourceLevel: "platform_fact" });
  });

  it("expires approvals by policy (reject by default, escalate when configured)", () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "审批超时");
    const taskId = insertTask(db, run.id, { requiresApproval: 1 });
    refreshTaskRisk(db, taskId);
    const first = requestApproval(db, {
      runId: run.id,
      taskId,
      title: "受控发布",
      agentKey: "mark",
      reason: "高风险",
      riskLevel: "high",
    });
    db.prepare("UPDATE run SET status = 'waiting_input' WHERE id = ?").run(run.id);

    const expired = expireDueApprovals(db, {
      now: new Date(Date.now() + 31 * 60_000),
    });
    expect(expired).toHaveLength(1);
    expect(expired[0].action).toBe("reject");
    expect(expired[0].decision.status).toBe("expired");
    expect(
      db.prepare("SELECT status, error_class FROM task WHERE id = ?").get(taskId),
    ).toMatchObject({ status: "failed", error_class: "policy" });
    expect(getRun(db, run.id)!.status).toBe("failed");

    const secondRun = createRun(db, conversation.id, "审批升级");
    const secondTask = insertTask(db, secondRun.id, { requiresApproval: 1 });
    refreshTaskRisk(db, secondTask);
    requestApproval(db, {
      runId: secondRun.id,
      taskId: secondTask,
      title: "受控发布 2",
      agentKey: "mark",
      reason: "高风险",
      riskLevel: "high",
    });
    vi.stubEnv("ATOMS_APPROVAL_TIMEOUT_ACTION", "escalate");
    const escalated = expireDueApprovals(db, {
      now: new Date(Date.now() + 31 * 60_000),
    }).find((item) => item.decision.runId === secondRun.id)!;
    expect(escalated.decision.status).toBe("escalated");
    expect(getRun(db, secondRun.id)!.status).toBe("waiting_input");
    expect(listEscalationsForRun(db, secondRun.id)[0]).toMatchObject({
      status: "waiting_input",
      stage: "human_decision",
    });
  });

  it("routes lease loss after retry budget to an escalation record", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "租约丢失");
    const taskId = insertTask(db, run.id, { maxAttempts: 1 });
    db.prepare("UPDATE run SET status = 'running' WHERE id = ?").run(run.id);
    const attempt = claimTaskAttempt(db, { runId: run.id, taskId, workerId: "worker_t5" })!;
    db.prepare(
      "UPDATE task_attempt SET status = 'running', lease_until = ? WHERE id = ?",
    ).run(new Date(Date.now() - 60_000).toISOString(), attempt.id);

    const sweep = await sweepOrchestration(db, { resume: false });
    expect(sweep.lost).toHaveLength(1);
    const detail = getRunDetail(db, run.id)!;
    expect(detail.escalations).toHaveLength(1);
    expect(detail.escalations[0]).toMatchObject({ status: "terminal", stage: "terminal" });
    expect(detail.events.some((event) => event.type === "attempt.lost")).toBe(true);
    expect(detail.events.some((event) => event.type === "escalation.created")).toBe(true);
  });
});

describe("T5 compensation retries, unknown results and manual handling", () => {
  it("retries with bounded backoff and preserves unknown results without auto-retry", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "补偿状态机");

    const action = enqueueCompensation(db, {
      runId: run.id,
      kind: "external_refund",
      idempotencyKey: "t5-refund",
      maxAttempts: 2,
    });
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls === 1) throw new Error("临时失败");
      return { refunded: true };
    };
    const first = await runCompensations(db, run.id, { executor: flaky });
    expect(first.retried).toBe(1);
    let stored = getCompensation(db, action.id)!;
    expect(stored.status).toBe("pending");
    expect(stored.attempts).toBe(1);
    expect(stored.nextAttemptAt).not.toBeNull();

    const second = await runCompensations(db, run.id, {
      executor: flaky,
      now: new Date(Date.now() + 10_000),
    });
    expect(second.executed).toBe(1);
    stored = getCompensation(db, action.id)!;
    expect(stored.status).toBe("succeeded");

    const unknownAction = enqueueCompensation(db, {
      runId: run.id,
      kind: "external_charge",
      idempotencyKey: "t5-charge",
      maxAttempts: 3,
    });
    const unknownResult = await runCompensations(db, run.id, {
      executor: async () => {
        throw new CompensationUnknownError("支付网关无响应，结果未知");
      },
    });
    expect(unknownResult.unknown).toBe(1);
    stored = getCompensation(db, unknownAction.id)!;
    expect(stored.status).toBe("unknown");
    expect(stored.unknownReason).toContain("结果未知");
    // unknown 不会被自动重试。
    const rerun = await runCompensations(db, run.id, { executor: flaky });
    expect(rerun.executed).toBe(0);

    // 人工重试后仍可直接看到 unknown 结果，并可人工放弃。
    expect(retryCompensation(db, unknownAction.id)?.status).toBe("pending");
    await runCompensations(db, run.id, { executor: async () => ({ unknown: true, reason: "仍未知" }) });
    const abandoned = abandonCompensation(db, unknownAction.id, { note: "人工核对后放弃" });
    expect(abandoned).toMatchObject({ status: "failed", errorMessage: "人工核对后放弃" });
  });

  it("marks an interrupted compensation executor as unknown on recovery", () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "补偿崩溃");
    const action = enqueueCompensation(db, {
      runId: run.id,
      kind: "external_charge",
      idempotencyKey: "t5-crash",
    });
    db.prepare(
      `UPDATE compensation_action
       SET status = 'running', attempts = 1, lease_until = ?
       WHERE id = ?`,
    ).run(new Date(Date.now() - 60_000).toISOString(), action.id);

    const recovered = recoverStaleCompensations(db);
    expect(recovered).toHaveLength(1);
    expect(getCompensation(db, action.id)).toMatchObject({
      status: "unknown",
      unknownReason: "补偿执行器中断，外部副作用结果未知",
    });
  });
});

describe("T5 governance metrics and query", () => {
  it("adds risk/escalation/compensation dimensions to metrics and Prometheus", () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "指标");
    const taskId = insertTask(db, run.id, { externalSideEffects: 1 });
    refreshTaskRisk(db, taskId);
    refreshRunRisk(db, run.id);
    enqueueCompensation(db, { runId: run.id, kind: "external_charge", idempotencyKey: "m1" });

    const metrics = collectMetrics(db);
    expect(metrics.governance.risk.high).toBe(1);
    expect(metrics.governance.runsAtRisk).toBe(1);
    expect(metrics.governance.compensations.pending).toBe(1);
    expect(metrics.alerts.some((alert) => alert.code === "high_risk_tasks")).toBe(true);

    const text = metricsToPrometheus(metrics);
    expect(text).toContain("atoms_tasks_risk");
    expect(text).toContain('atoms_tasks_risk{level="high"} 1');
    expect(text).toContain("atoms_escalations");
    expect(text).toContain("atoms_approvals");
    expect(text).toContain("atoms_compensations");
  });

  it("returns a governance view from the API", async () => {
    const root = fs.mkdtempSync(path.join(makeTempRoot("atoms-t5-api-"), "api"));
    const previousDbPath = process.env.ATOMS_DB_PATH;
    process.env.ATOMS_DB_PATH = path.join(root, "api.db");
    resetDbForTests();
    try {
      const db = getDb();
      const { conversation } = projectFixture(db);
      const run = createRun(db, conversation.id, "治理查询");
      const taskId = insertTask(db, run.id, { externalSideEffects: 1 });
      refreshTaskRisk(db, taskId);
      refreshRunRisk(db, run.id);
      enqueueCompensation(db, { runId: run.id, kind: "external_charge", idempotencyKey: "g1" });

      const response = await governanceGet(
        new Request(`http://localhost/api/runs/${run.id}/governance`),
        { params: Promise.resolve({ id: run.id }) },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: {
          risk: { run: { level: string }; tasks: { level: string; title: string }[] };
          escalations: unknown[];
          approvals: { decisions: unknown[] };
          compensations: { status: string }[];
          evidence: { total: number };
          gate: { runId: string };
        };
      };
      expect(body.data.risk.run.level).toBe("high");
      expect(body.data.risk.tasks[0]).toMatchObject({ level: "high", title: "治理任务" });
      expect(body.data.escalations).toEqual([]);
      expect(body.data.approvals.decisions).toEqual([]);
      expect(body.data.compensations[0].status).toBe("pending");
      expect(body.data.gate.runId).toBe(run.id);
    } finally {
      resetDbForTests();
      if (previousDbPath === undefined) delete process.env.ATOMS_DB_PATH;
      else process.env.ATOMS_DB_PATH = previousDbPath;
    }
  });
});

describe("T5 migration and rollback", () => {
  it("upgrades old databases additively and keeps core reads working after rollback", () => {
    const root = makeTempRoot("atoms-t5-migrate-");
    const file = path.join(root, "atoms.db");
    const initial = createDatabase(file);
    const conversation = createConversation(initial, {});
    if (!conversation.ok) throw new Error("conversation setup failed");
    const run = createRun(initial, conversation.conversation.id, "T5 迁移");
    const taskId = insertTask(initial, run.id, { externalSideEffects: 1 });
    dbRisk(initial, taskId);
    initial.close();

    const raw = new Database(file);
    raw.exec(`
      DROP TABLE IF EXISTS run_escalation;
      ALTER TABLE task DROP COLUMN external_side_effects;
      ALTER TABLE task DROP COLUMN sensitive_data;
      ALTER TABLE task DROP COLUMN token_budget;
      ALTER TABLE task DROP COLUMN risk_level;
      ALTER TABLE task DROP COLUMN risk_reasons_json;
      ALTER TABLE task DROP COLUMN risk_scored_at;
      ALTER TABLE run DROP COLUMN risk_level;
      ALTER TABLE run DROP COLUMN risk_reasons_json;
      ALTER TABLE run DROP COLUMN risk_scored_at;
      ALTER TABLE run_decision DROP COLUMN risk_level;
      ALTER TABLE run_decision DROP COLUMN deadline_at;
      ALTER TABLE run_decision DROP COLUMN decided_basis;
      ALTER TABLE run_decision DROP COLUMN escalation_id;
      ALTER TABLE compensation_action DROP COLUMN attempts;
      ALTER TABLE compensation_action DROP COLUMN max_attempts;
      ALTER TABLE compensation_action DROP COLUMN next_attempt_at;
      ALTER TABLE compensation_action DROP COLUMN lease_until;
      ALTER TABLE compensation_action DROP COLUMN unknown_reason;
    `);
    raw.close();

    const upgraded = createDatabase(file);
    const taskColumns = (
      upgraded.prepare("PRAGMA table_info(task)").all() as { name: string }[]
    ).map((column) => column.name);
    const runColumns = (
      upgraded.prepare("PRAGMA table_info(run)").all() as { name: string }[]
    ).map((column) => column.name);
    expect(taskColumns).toEqual(
      expect.arrayContaining(["risk_level", "risk_reasons_json", "external_side_effects"]),
    );
    expect(runColumns).toEqual(expect.arrayContaining(["risk_level", "risk_reasons_json"]));
    const tables = (
      upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[]
    ).map((row) => row.name);
    expect(tables).toContain("run_escalation");
    expect(getRun(upgraded, run.id)).toMatchObject({ riskLevel: "low" });
    expect(getRunDetail(upgraded, run.id)!.escalations).toEqual([]);

    // 回滚演练：删除 T5 表与列后核心读取仍可用。
    upgraded.exec(`
      DROP TABLE run_escalation;
      ALTER TABLE task DROP COLUMN risk_level;
      ALTER TABLE task DROP COLUMN risk_reasons_json;
      ALTER TABLE task DROP COLUMN external_side_effects;
      ALTER TABLE run DROP COLUMN risk_level;
      ALTER TABLE run DROP COLUMN risk_reasons_json;
      ALTER TABLE compensation_action DROP COLUMN attempts;
      ALTER TABLE compensation_action DROP COLUMN max_attempts;
    `);
    expect(getRun(upgraded, run.id)).not.toBeNull();
    const detail = getRunDetail(upgraded, run.id)!;
    expect(detail.escalations).toEqual([]);
    expect(detail.compensations).toEqual([]);
    expect(detail.riskLevel).toBe("low");
    upgraded.close();

    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}-wal`, { force: true });
    fs.rmSync(`${file}-shm`, { force: true });
  });
});

function dbRisk(db: TestDb, taskId: string): void {
  refreshTaskRisk(db, taskId);
}
