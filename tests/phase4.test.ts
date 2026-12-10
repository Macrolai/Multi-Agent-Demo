import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { archiveRunEvents } from "@/lib/archive";
import {
  enqueueArtifactCompensations,
  listCompensationsForRun,
  runCompensations,
} from "@/lib/compensation";
import { createConversation, getConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { decideRun } from "@/lib/decisions";
import type { LlmStreamer } from "@/lib/llm";
import { collectMetrics } from "@/lib/observability";
import { replacePlan } from "@/lib/plans";
import type { PlanOutcome } from "@/lib/planning";
import { metricsToPrometheus } from "@/lib/prometheus";
import { createProject } from "@/lib/projects";
import { getRun, getRunDetail, executeRun, startRunForConversation, createRun } from "@/lib/runs";
import { saveLlmSettings } from "@/lib/settings";
import { getRunSnapshot } from "@/lib/snapshots";
import {
  checkTenantQuota,
  getTenantUsage,
  recordRunUsageOnce,
  upsertTenant,
} from "@/lib/tenants";
import { buildTraceparent, parseTraceparent, resolveTrace } from "@/lib/tracing";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
  vi.unstubAllEnvs();
});

function projectFixture(db: ReturnType<typeof createDatabase>) {
  const root = makeTempRoot();
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const project = createProject(db, { name: `项目 ${Date.now()}`, folder_path: folder }, { allowedRoots: [root] });
  if (!project.ok) throw new Error("project setup failed");
  const conversation = createConversation(db, { project_id: project.project.id });
  if (!conversation.ok) throw new Error("conversation setup failed");
  return { project: project.project, conversation: conversation.conversation, root };
}

function enableLlm(db: ReturnType<typeof createDatabase>) {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

function approvalPlan(requiresApproval = true): string {
  return JSON.stringify({
    tasks: [
      {
        id: "t1",
        title: "受控发布",
        goal: "执行受控发布",
        assignee: "mark",
        rationale: "需要人工确认",
        instructions: "输出发布说明",
        acceptance_criteria: ["说明可验收"],
        depends_on: [],
        requires_approval: requiresApproval,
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
  async stream(_request, hooks) {
    hooks.onDelta?.("OUTPUT");
    return { text: "OUTPUT", thinking: "", cancelled: false };
  },
};

function newPlanOutcome(): PlanOutcome {
  return {
    kind: "decompose",
    source: "llm",
    title: "缩小范围后的计划",
    tasks: [
      {
        id: "n1",
        title: "缩小范围的测试",
        goal: "验证核心路径",
        assigneeKey: "max",
        rationale: "由质量角色收尾",
        instructions: "输出测试结论",
        acceptanceCriteria: ["覆盖核心路径"],
        dependsOn: [],
        purpose: "测试报告",
        expectedArtifacts: ["测试报告"],
        failureTakeoverKey: "macro",
        timeoutMs: 600000,
        requiresApproval: false,
      },
    ],
  };
}

describe("plan versions and bounded replanning", () => {
  it("replaces unstarted work, preserves completed attempts, and enforces the version limit", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
    );
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    await executeRun(db, runId, { chunkDelayMs: 0, failAgent: "michael" });

    const failedDetail = getRunDetail(db, runId)!;
    expect(failedDetail.status).toBe("failed");
    const completedBefore = failedDetail.tasks.find((task) => task.status === "done")!;
    expect(completedBefore).toBeTruthy();

    const replaced = replacePlan(db, {
      runId,
      plan: newPlanOutcome(),
      reason: "上游方案失败，缩小范围",
    });
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.version).toBe(2);

    const replanned = getRunDetail(db, runId)!;
    expect(replanned.status).toBe("running");
    expect(replanned.plans.map((plan) => plan.version)).toEqual([1, 2]);
    expect(replanned.plans[0].status).toBe("superseded");
    // 已完成任务与 Attempt 保持不变，失败任务不再阻塞新计划。
    const preserved = replanned.tasks.find((task) => task.id === completedBefore.id)!;
    expect(preserved.status).toBe("done");
    expect(
      replanned.attempts.filter((attempt) => attempt.taskId === completedBefore.id),
    ).toHaveLength(1);
    expect(
      replanned.tasks.some(
        (task) => task.status === "failed" && task.planVersion === 1,
      ),
    ).toBe(false);

    // 版本上限：v2 已存在，maxVersions=2 时拒绝再次替换。
    const limited = replacePlan(db, {
      runId,
      plan: newPlanOutcome(),
      reason: "再次重规划",
      maxVersions: 2,
    });
    expect(limited).toMatchObject({ ok: false, code: "plan_version_limit" });

    await executeRun(db, runId, { chunkDelayMs: 0 });
    const finished = getRunDetail(db, runId)!;
    expect(finished.status).toBe("done");
    expect(finished.tasks.find((task) => task.planVersion === 2)?.status).toBe("done");
    expect(finished.snapshot?.status).toBe("done");
  });
});

describe("waiting_input approvals and policy gates", () => {
  it("pauses before an Attempt, resumes after approval, and records the decision", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    enableLlm(db);
    const started = startRunForConversation(db, conversation.id, "执行受控发布流程");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;

    await executeRun(db, runId, {
      chunkDelayMs: 0,
      planStreamer: planStreamer(approvalPlan()),
      llmStreamer: workerStreamer,
    });
    let detail = getRunDetail(db, runId)!;
    expect(detail.status).toBe("waiting_input");
    expect(detail.decisions).toHaveLength(1);
    expect(detail.decisions[0].status).toBe("pending");
    expect(detail.attempts).toHaveLength(0);
    expect(detail.tasks[0].status).toBe("todo");
    expect(detail.events.some((event) => event.type === "approval.requested")).toBe(true);
    expect(detail.events.some((event) => event.type === "run.waiting_input")).toBe(true);

    const decided = decideRun(db, detail.decisions[0].id, {
      status: "approved",
      decidedBy: "tester",
    });
    expect(decided.ok).toBe(true);
    expect(getRun(db, runId)?.status).toBe("running");

    await executeRun(db, runId, {
      chunkDelayMs: 0,
      planStreamer: planStreamer(approvalPlan()),
      llmStreamer: workerStreamer,
    });
    detail = getRunDetail(db, runId)!;
    expect(detail.status).toBe("done");
    expect(detail.decisions[0].status).toBe("approved");
    expect(detail.attempts).toHaveLength(1);
  });

  it("fails the task with a policy error after rejection", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    enableLlm(db);
    const started = startRunForConversation(db, conversation.id, "执行受控发布流程");
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;
    await executeRun(db, runId, {
      chunkDelayMs: 0,
      planStreamer: planStreamer(approvalPlan()),
      llmStreamer: workerStreamer,
    });
    const detail = getRunDetail(db, runId)!;
    decideRun(db, detail.decisions[0].id, { status: "rejected", note: "风险过高" });
    await executeRun(db, runId, { chunkDelayMs: 0 });

    const failed = getRunDetail(db, runId)!;
    expect(failed.status).toBe("failed");
    expect(failed.tasks[0].status).toBe("failed");
    expect(failed.tasks[0].errorClass).toBe("policy");
    expect(failed.decisions[0].status).toBe("rejected");
    expect(failed.events.at(-1)?.type).toBe("run.failed");
  });

  it("denies an agent through policy configuration without creating an Attempt", async () => {
    vi.stubEnv("ATOMS_POLICY_DENY_AGENTS", "mark");
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const started = startRunForConversation(db, conversation.id, "@Mark 请总结");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("failed");
    expect(detail.tasks[0].status).toBe("failed");
    expect(detail.tasks[0].errorClass).toBe("policy");
    expect(detail.attempts).toHaveLength(0);
  });
});

describe("tenant quota, budget and isolation", () => {
  it("rejects a new run when the tenant concurrency quota is exhausted", () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    upsertTenant(db, { id: "default", name: "默认租户", maxConcurrentRuns: 1 });
    const placeholder = createRun(db, conversation.id, "占位执行");
    db.prepare("UPDATE run SET status = 'running' WHERE id = ?").run(placeholder.id);
    const before = getConversation(db, conversation.id)!.messageCount;

    const result = startRunForConversation(db, conversation.id, "再发起一个执行");
    expect(result).toMatchObject({ ok: false, code: "quota_concurrent", status: 429 });
    // 配额失败不写入用户消息。
    expect(getConversation(db, conversation.id)!.messageCount).toBe(before);
  });

  it("records usage once per run and blocks new runs when the monthly budget is exhausted", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    upsertTenant(db, { id: "default", name: "默认租户", monthlyBudgetUsd: 0.001 });
    vi.stubEnv("ATOMS_COST_PER_1K_TOKENS", "1");

    const run = createRun(db, conversation.id, "今天几号");
    await executeRun(db, run.id, { chunkDelayMs: 0 });
    const usage = getTenantUsage(db, "default");
    expect(usage.runs).toBe(1);
    expect(usage.tokens).toBeGreaterThan(0);
    expect(usage.costUsd).toBeGreaterThan(0.001);

    // 重复记账被 usage_recorded 拦截。
    expect(recordRunUsageOnce(db, run.id)).toBeNull();
    expect(getTenantUsage(db, "default").costUsd).toBe(usage.costUsd);

    expect(checkTenantQuota(db, "default")).toMatchObject({
      ok: false,
      code: "budget_exceeded",
    });
  });

  it("scopes usage and run tenant id to the project's tenant", () => {
    const db = createDatabase(":memory:");
    upsertTenant(db, { id: "tenant_b", name: "租户 B" });
    const { project, conversation } = projectFixture(db);
    db.prepare("UPDATE project SET tenant_id = 'tenant_b' WHERE id = ?").run(project.id);

    const started = startRunForConversation(db, conversation.id, "今天几号");
    if (!started.ok) throw new Error("start failed");
    expect(started.value.run.tenantId).toBe("tenant_b");
    expect(getTenantUsage(db, "tenant_b").runs).toBe(1);
    expect(getTenantUsage(db, "default").runs).toBe(0);
  });
});

describe("compensation workflow", () => {
  it("enqueues idempotent artifact compensation and skips the artifact instead of deleting files", async () => {
    const db = createDatabase(":memory:");
    const { project, conversation } = projectFixture(db);
    const run = createRun(db, conversation.id, "补偿测试");
    const taskId = "task_comp";
    db.prepare(
      `INSERT INTO task
        (id, run_id, title, assignee_key, status, goal_md, instructions_md,
         acceptance_md, depends_on, purpose, expected_artifacts,
         failure_takeover_key, timeout_ms, sort_order)
       VALUES (?, ?, '补偿任务', 'mark', 'failed', '目标', '说明', '["完成"]', '[]', '需求',
               '["需求"]', 'macro', 600000, 1)`,
    ).run(taskId, run.id);
    db.prepare(
      `INSERT INTO artifact
        (id, project_id, conversation_id, run_id, task_id, agent_key, seq, file_name,
         relative_path, content_md, content_hash, size, status, attempts, written_at, created_at)
       VALUES ('artifact_comp', ?, ?, ?, ?, 'mark', 1, '01-mark-需求.md',
               'runs/test/01-mark-需求.md', '内容', 'hash', 2, 'written', 1, ?, ?)`,
    ).run(project.id, conversation.id, run.id, taskId, new Date().toISOString(), new Date().toISOString());

    const first = enqueueArtifactCompensations(db, { runId: run.id, taskId });
    const second = enqueueArtifactCompensations(db, { runId: run.id, taskId });
    expect(first).toHaveLength(1);
    expect(second[0].id).toBe(first[0].id);
    expect(listCompensationsForRun(db, run.id)).toHaveLength(1);

    const result = await runCompensations(db, run.id);
    expect(result.executed).toBe(1);
    expect(listCompensationsForRun(db, run.id)[0].status).toBe("succeeded");
    expect(
      db.prepare("SELECT status FROM artifact WHERE id = 'artifact_comp'").get(),
    ).toMatchObject({ status: "skipped" });

    const rerun = await runCompensations(db, run.id);
    expect(rerun.executed).toBe(0);
  });
});

describe("Prometheus and W3C trace context", () => {
  it("exports Prometheus text metrics from the orchestration snapshot", () => {
    const db = createDatabase(":memory:");
    projectFixture(db);
    const text = metricsToPrometheus(collectMetrics(db));
    expect(text).toContain("# TYPE atoms_runs_total counter");
    expect(text).toContain('atoms_runs_total{status="queued"}');
    expect(text).toContain("atoms_ready_backlog");
    expect(text).toContain("atoms_orchestration_alerts");
  });

  it("propagates a valid traceparent to the persisted run trace", () => {
    const traceId = "0123456789abcdef0123456789abcdef";
    const header = buildTraceparent(traceId, "0123456789abcdef");
    expect(parseTraceparent(header)).toMatchObject({ traceId, sampled: true });
    expect(resolveTrace(header)).toMatchObject({ traceId, inherited: true });

    const db = createDatabase(":memory:");
    const { conversation } = projectFixture(db);
    const started = startRunForConversation(db, conversation.id, "今天几号", {
      traceparent: header,
    });
    if (!started.ok) throw new Error("start failed");
    expect(started.value.run.traceId).toBe(traceId);
    expect(getRunDetail(db, started.value.run.id)?.traceId).toBe(traceId);
    expect(parseTraceparent("not-a-traceparent")).toBeNull();
  });
});

describe("phase 4 migration and rollback drill", () => {
  it("upgrades an old database additively and keeps core reads working after a rollback", () => {
    const root = makeTempRoot("atoms-migrate4-");
    const file = path.join(root, "atoms.db");
    const initial = createDatabase(file);
    const { conversation } = projectFixture(initial);
    const run = createRun(initial, conversation.id, "迁移测试");
    initial.close();

    const raw = new Database(file);
    raw.exec(`
      DROP TABLE IF EXISTS compensation_action;
      DROP TABLE IF EXISTS tenant_usage;
      DROP TABLE IF EXISTS run_decision;
      DROP TABLE IF EXISTS run_plan;
      DROP TABLE IF EXISTS tenant;
      ALTER TABLE run DROP COLUMN tenant_id;
      ALTER TABLE run DROP COLUMN plan_version;
      ALTER TABLE run DROP COLUMN trace_id;
      ALTER TABLE run DROP COLUMN usage_recorded;
      ALTER TABLE task DROP COLUMN plan_version;
      ALTER TABLE task DROP COLUMN requires_approval;
      ALTER TABLE project DROP COLUMN tenant_id;
    `);
    raw.close();

    const upgraded = createDatabase(file);
    const tables = (
      upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[]
    ).map((row) => row.name);
    for (const required of ["run_plan", "run_decision", "tenant", "tenant_usage", "compensation_action"]) {
      expect(tables).toContain(required);
    }
    expect(getRun(upgraded, run.id)).toMatchObject({ tenantId: "default", planVersion: 1 });
    expect(getTenantUsage(upgraded, "default")).toBeTruthy();
    expect(getRunSnapshot(upgraded, run.id)).toBeNull();

    // 回滚演练：删除阶段 4 表后核心读取仍可用。
    upgraded.exec(`
      DROP TABLE compensation_action;
      DROP TABLE tenant_usage;
      DROP TABLE run_decision;
      DROP TABLE run_plan;
      DROP TABLE tenant;
    `);
    expect(getRun(upgraded, run.id)).not.toBeNull();
    expect(getRunDetail(upgraded, run.id)?.plans).toEqual([]);
    expect(getRunDetail(upgraded, run.id)?.decisions).toEqual([]);
    expect(getRunDetail(upgraded, run.id)?.compensations).toEqual([]);
    expect(archiveRunEvents(upgraded, { before: new Date(Date.now() + 5_000).toISOString() })).toBe(0);
    upgraded.close();

    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}-wal`, { force: true });
    fs.rmSync(`${file}-shm`, { force: true });
  });
});
