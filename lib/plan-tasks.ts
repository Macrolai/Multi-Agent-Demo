import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import type { PlannedTask } from "@/lib/planning";
import { defaultCapabilitiesForAgent } from "@/lib/security/policy-engine";
import { validateTaskEnvelope, type TaskEnvelope } from "@/lib/task-envelope";

/**
 * 阶段 4：把一次校验后的计划写入 task 表。
 * 初始计划与重规划共用同一实现，保证依赖映射、plan_version 与审批标记一致。
 * T3：写入前强制校验任务信封，缺字段的计划不会被部分写入。
 */
export interface InsertPlanTasksInput {
  runId: string;
  tasks: PlannedTask[];
  planVersion: number;
  startSortOrder?: number;
  maxAttempts?: number;
}

/** 校验整份计划的信封；任何一项不合规都抛出结构化 TaskEnvelopeError。 */
export function validatePlanTasks(
  tasks: PlannedTask[],
  maxAttempts = 3,
): TaskEnvelope[] {
  return tasks.map((task) =>
    validateTaskEnvelope({
      owner: task.assigneeKey,
      goal: task.goal,
      instructions: task.instructions,
      expectedArtifacts: task.expectedArtifacts,
      acceptanceCriteria: task.acceptanceCriteria,
      dependsOn: task.dependsOn,
      failureTakeover: task.failureTakeoverKey,
      timeoutMs: task.timeoutMs,
      maxAttempts,
      requiresApproval: task.requiresApproval,
    }),
  );
}

export function insertPlanTasks(db: DB, input: InsertPlanTasksInput): string[] {
  const maxAttempts = input.maxAttempts ?? 3;
  // 先校验全部信封，再开始写入，避免出现部分任务已落库的部分写入。
  const envelopes = validatePlanTasks(input.tasks, maxAttempts);
  const startSortOrder = input.startSortOrder ?? 0;
  const taskIds = input.tasks.map(() => `task_${randomUUID()}`);
  const idByPlanId = new Map(
    input.tasks.map((task, index) => [task.id, taskIds[index]]),
  );
  const insert = db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, output_md, goal_md, rationale,
       instructions_md, acceptance_md, depends_on, purpose, max_attempts,
       plan_version, requires_approval, expected_artifacts, failure_takeover_key,
       timeout_ms, external_side_effects, sensitive_data, token_budget,
       required_capabilities, test_command, test_args_json, sort_order)
     VALUES (?, ?, ?, ?, 'todo', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [index, task] of input.tasks.entries()) {
    const id = taskIds[index];
    const envelope = envelopes[index];
    const dependsOn = task.dependsOn
      .map((planId) => idByPlanId.get(planId))
      .filter((value): value is string => Boolean(value));
    insert.run(
      id,
      input.runId,
      task.title,
      task.assigneeKey,
      task.goal,
      task.rationale,
      task.instructions,
      JSON.stringify(envelope.acceptanceCriteria),
      JSON.stringify(dependsOn),
      task.purpose,
      maxAttempts,
      input.planVersion,
      task.requiresApproval ? 1 : 0,
      JSON.stringify(envelope.expectedArtifacts),
      envelope.failureTakeover,
      envelope.budget.timeoutMs,
      task.externalSideEffects ? 1 : 0,
      task.sensitiveData ? 1 : 0,
      task.tokenBudget ?? 0,
      JSON.stringify(
        task.requiredCapabilities ?? defaultCapabilitiesForAgent(task.assigneeKey),
      ),
      task.testCommand?.command ?? null,
      JSON.stringify(task.testCommand?.args ?? []),
      startSortOrder + index + 1,
    );
  }
  return taskIds;
}

/** 计划任务的可审计摘要（写入 run_plan.tasks_json 与事件）。 */
export function planTasksSnapshot(tasks: PlannedTask[]) {
  return tasks.map((task) => ({
    id: task.id,
    title: task.title,
    goal: task.goal,
    assigneeKey: task.assigneeKey,
    dependsOn: task.dependsOn,
    acceptanceCriteria: task.acceptanceCriteria,
    expectedArtifacts: task.expectedArtifacts,
    failureTakeover: task.failureTakeoverKey,
    timeoutMs: task.timeoutMs,
    requiresApproval: task.requiresApproval,
    requiredCapabilities: task.requiredCapabilities,
    testCommand: task.testCommand,
  }));
}
