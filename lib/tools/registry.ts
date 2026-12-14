import type { DB } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import {
  consumeApprovalGrant,
  issueApprovalGrant,
  type ApprovalGrant,
} from "@/lib/security/approvals";
import type { CredentialBroker } from "@/lib/security/credential-broker";
import {
  digestValue,
  evaluateCapability,
  type Capability,
  type PolicyDecision,
} from "@/lib/security/policy-engine";
import type { RunPolicySnapshotRecord } from "@/lib/security/policy-store";

/**
 * T7：统一 Tool Gateway。
 *
 * 文件、命令、网络等外部能力只能通过这里执行：
 * 1. 按 Run 启动时冻结的策略快照判定 allow / approval / deny；
 * 2. 需要审批时消费一次性令牌（绑定 Run、目标、参数摘要与策略摘要）；
 * 3. 调用前后写入追加式审计事件，参数先经凭据 broker 脱敏。
 */
export interface ToolCallContext {
  db: DB;
  runId: string;
  taskId: string;
  attemptId: string | null;
  correlationId: string | null;
  policy: RunPolicySnapshotRecord;
  broker: CredentialBroker;
}

export interface ToolDefinition<I = Record<string, unknown>, O = unknown> {
  name: string;
  capability: Capability;
  operation?: string;
  resource?: (input: I) => string | undefined;
  execute: (context: ToolCallContext, input: I) => Promise<O> | O;
}

export type ToolPolicyErrorCode =
  | "capability_denied"
  | "approval_required"
  | "approval_invalid"
  | "unknown_tool";

export class ToolPolicyError extends Error {
  readonly code: ToolPolicyErrorCode;
  readonly decision: PolicyDecision | null;

  constructor(code: ToolPolicyErrorCode, message: string, decision: PolicyDecision | null = null) {
    super(message);
    this.name = "ToolPolicyError";
    this.code = code;
    this.decision = decision;
  }
}

/** 审批绑定：参数、操作与目标任一变化都会使令牌失效。 */
export function approvalBinding(
  capability: Capability,
  operation: string | null | undefined,
  resource: string | null | undefined,
  input: unknown,
): Record<string, unknown> {
  return {
    capability,
    operation: operation ?? null,
    resource: resource ?? null,
    input: input ?? null,
  };
}

export interface InvokeToolOptions {
  approvalGrantId?: string;
  /** 覆盖工具默认操作类型，用于区分同一能力下的不可逆操作。 */
  operation?: string;
  resource?: string;
}

export class ToolGateway {
  // 工具输入形状各异；网关只做策略/审计，具体类型在执行端收窄。
  private readonly tools = new Map<string, ToolDefinition<any, any>>();

  constructor(private readonly context: ToolCallContext) {}

  register(tool: ToolDefinition<any, any>): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools: ToolDefinition<any, any>[]): this {
    for (const tool of tools) this.register(tool);
    return this;
  }

  list(): string[] {
    return Array.from(this.tools.keys());
  }

  /** 人工审批通过后签发一次性令牌；绑定当前策略摘要与精确参数。 */
  issueApproval(
    name: string,
    input: unknown,
    options: InvokeToolOptions & { createdBy: string; maxUses?: number },
  ): ApprovalGrant {
    const tool = this.tools.get(name);
    if (!tool) throw new ToolPolicyError("unknown_tool", `未注册的工具：${name}`);
    const operation = options.operation ?? tool.operation;
    const resource = options.resource ?? tool.resource?.(input as never);
    return issueApprovalGrant(this.context.db, {
      runId: this.context.runId,
      taskId: this.context.taskId,
      capability: tool.capability,
      target: resource ?? name,
      args: approvalBinding(tool.capability, operation, resource, input),
      policyDigest: this.context.policy.digest,
      ttlMs: this.context.policy.snapshot.approvalTtlMs,
      maxUses: options.maxUses,
      createdBy: options.createdBy,
    });
  }

  async invoke<I = Record<string, unknown>, O = unknown>(
    name: string,
    input: I,
    options: InvokeToolOptions = {},
  ): Promise<O> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolPolicyError("unknown_tool", `未注册的工具：${name}`);
    }
    const operation = options.operation ?? tool.operation;
    const resource = options.resource ?? tool.resource?.(input as never);
    const decision = evaluateCapability(this.context.policy.snapshot, {
      capability: tool.capability,
      operation,
      resource,
    });
    const boundArgs = approvalBinding(tool.capability, operation, resource, input);
    const argsDigest = digestValue(boundArgs);
    const target = resource ?? name;

    if (decision.decision === "deny") {
      appendEvent(this.context.db, this.context.runId, "capability.denied", {
        taskId: this.context.taskId,
        attemptId: this.context.attemptId,
        correlationId: this.context.correlationId,
        payload: {
          tool: name,
          capability: tool.capability,
          operation: operation ?? null,
          resource: resource ?? null,
          rule: decision.rule,
          reason: decision.reason,
          policyDigest: this.context.policy.digest,
        },
      });
      throw new ToolPolicyError("capability_denied", decision.reason, decision);
    }

    if (decision.decision === "approval") {
      if (!options.approvalGrantId) {
        appendEvent(this.context.db, this.context.runId, "approval.required", {
          taskId: this.context.taskId,
          attemptId: this.context.attemptId,
          correlationId: this.context.correlationId,
          payload: {
            tool: name,
            capability: tool.capability,
            operation: operation ?? null,
            target,
            argsDigest,
            rule: decision.rule,
            reason: decision.reason,
            policyDigest: this.context.policy.digest,
          },
        });
        throw new ToolPolicyError(
          "approval_required",
          `${decision.reason}；请提供一次性审批令牌`,
          decision,
        );
      }
      const consumed = consumeApprovalGrant(this.context.db, {
        grantId: options.approvalGrantId,
        runId: this.context.runId,
        capability: tool.capability,
        target,
        args: boundArgs,
        policyDigest: this.context.policy.digest,
        correlationId: this.context.correlationId,
      });
      if (!consumed.ok) {
        appendEvent(this.context.db, this.context.runId, "capability.denied", {
          taskId: this.context.taskId,
          attemptId: this.context.attemptId,
          correlationId: this.context.correlationId,
          payload: {
            tool: name,
            capability: tool.capability,
            operation: operation ?? null,
            resource: resource ?? null,
            rule: "approval_invalid",
            reason: consumed.message,
            approvalCode: consumed.code,
            policyDigest: this.context.policy.digest,
          },
        });
        throw new ToolPolicyError(
          "approval_invalid",
          `审批令牌无效：${consumed.message}`,
          decision,
        );
      }
    }

    const preview = this.context.broker.redact(
      (() => {
        try {
          return JSON.stringify(input ?? null) ?? "null";
        } catch {
          return "[unserializable input]";
        }
      })(),
    ).slice(0, 2000);
    const startedAt = Date.now();
    appendEvent(this.context.db, this.context.runId, "tool.invoked", {
      taskId: this.context.taskId,
      attemptId: this.context.attemptId,
      correlationId: this.context.correlationId,
      payload: {
        tool: name,
        capability: tool.capability,
        operation: operation ?? null,
        resource: resource ?? null,
        argsDigest,
        argsPreview: preview,
        policyDigest: this.context.policy.digest,
        approvalGrantId: options.approvalGrantId ?? null,
        policyRule: decision.rule,
      },
    });

    try {
      const result = await tool.execute(this.context, input);
      appendEvent(this.context.db, this.context.runId, "tool.completed", {
        taskId: this.context.taskId,
        attemptId: this.context.attemptId,
        correlationId: this.context.correlationId,
        payload: {
          tool: name,
          capability: tool.capability,
          durationMs: Date.now() - startedAt,
          argsDigest,
        },
      });
      return result as O;
    } catch (error) {
      appendEvent(this.context.db, this.context.runId, "tool.failed", {
        taskId: this.context.taskId,
        attemptId: this.context.attemptId,
        correlationId: this.context.correlationId,
        payload: {
          tool: name,
          capability: tool.capability,
          durationMs: Date.now() - startedAt,
          argsDigest,
          message: this.context.broker.redact(
            error instanceof Error ? error.message : String(error),
          ),
        },
      });
      throw error;
    }
  }
}
