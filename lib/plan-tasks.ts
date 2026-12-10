import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import type { PlannedTask } from "@/lib/planning";

/**
 * 阶段 4：把一次校验后的计划写入 task 表。
 * 初始计划与重规划共用同一实现，保证依赖映射、plan_version 与审批标记一致。
 */
export interface InsertPlanTasksInput {
  runId: string;
  tasks: PlannedTask[];
  planVersion: number;
  startSortOrder?: number;
  maxAttempts?: number;
}

export function insertPlanTasks(db: DB, input: InsertPlanTasksInput): string[] {
  const startSortOrder = input.startSortOrder ?? 0;
  const taskIds = input.tasks.map(() => `task_${randomUUID()}`);
  const idByPlanId = new Map(
    input.tasks.map((task, index) => [task.id, taskIds[index]]),
  );
  const insert = db.prepare(
    `INSERT INTO task
      (id, run_id, title, assignee_key, status, output_md, goal_md, rationale,
       instructions_md, acceptance_md, depends_on, purpose, max_attempts,
       plan_version, requires_approval, sort_order)
     VALUES (?, ?, ?, ?, 'todo', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [index, task] of input.tasks.entries()) {
    const id = taskIds[index];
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
      JSON.stringify(task.acceptanceCriteria),
      JSON.stringify(dependsOn),
      task.purpose,
      input.maxAttempts ?? 3,
      input.planVersion,
      task.requiresApproval ? 1 : 0,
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
    requiresApproval: task.requiresApproval,
  }));
}
