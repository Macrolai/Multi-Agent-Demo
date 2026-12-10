/**
 * 阶段 4：策略门禁（最小实现）。
 * 策略来自确定性配置，不依赖提示词：拒绝直接终止任务，需要审批时暂停 Run 等待人工决策。
 * 环境变量：
 * - ATOMS_POLICY_DENY_AGENTS：逗号分隔的 Agent key（或 *），直接拒绝；
 * - ATOMS_POLICY_REQUIRE_APPROVAL：逗号分隔的 Agent key（或 *），执行前需要审批。
 * 计划中的 requires_approval 也会触发审批。
 */
export type PolicyAction = "allow" | "approval" | "deny";

export interface TaskPolicyDecision {
  action: PolicyAction;
  reason: string | null;
  rule: "deny_agent" | "require_approval" | "task_flag" | null;
}

function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function evaluateTaskPolicy(
  task: { assigneeKey: string; requiresApproval: boolean },
  env: Record<string, string | undefined> = process.env,
): TaskPolicyDecision {
  const agent = task.assigneeKey.toLowerCase();
  const denied = parseList(env.ATOMS_POLICY_DENY_AGENTS);
  if (denied.includes("*") || denied.includes(agent)) {
    return {
      action: "deny",
      reason: `策略禁止由 ${task.assigneeKey} 执行该任务`,
      rule: "deny_agent",
    };
  }
  const approval = parseList(env.ATOMS_POLICY_REQUIRE_APPROVAL);
  if (task.requiresApproval) {
    return {
      action: "approval",
      reason: "计划标记该任务需要人工审批",
      rule: "task_flag",
    };
  }
  if (approval.includes("*") || approval.includes(agent)) {
    return {
      action: "approval",
      reason: `策略要求 ${task.assigneeKey} 的执行需人工审批`,
      rule: "require_approval",
    };
  }
  return { action: "allow", reason: null, rule: null };
}
