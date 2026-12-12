import type { AgentKey, ProjectContext } from "@/lib/agents";
import type { DB } from "@/lib/db";
import {
  generateWorkerOutput,
  type AgentReply,
  type LlmStreamer,
  type LlmStreamHooks,
} from "@/lib/llm";
import { effectiveLlmConfig } from "@/lib/settings";

/**
 * 阶段 3：执行平面 / 控制平面边界。
 *
 * 控制平面（lib/runs.ts）只负责 DAG 调度、Attempt 租约与状态迁移；
 * 执行平面通过 AgentAdapter 接收一次不可变的 AgentInvocation，返回结构化 AgentResult。
 * 生产使用 LLM 适配器；测试或未来独立部署的 Worker 可注入自己的适配器，
 * 不需要复制调度/租约逻辑。
 */
export interface AgentInvocation {
  runId: string;
  taskId: string;
  attemptId: string | null;
  agentKey: Exclude<AgentKey, "macro">;
  goal: string;
  instructions: string;
  acceptanceCriteria: string[];
  /** 已装配的上下文与上游 handoff 文本。 */
  referenceText: string;
  project: ProjectContext | null;
  conversationId: string;
  /** 稳定幂等键，外部副作用应透传或据此去重。 */
  idempotencyKey: string;
  /** 本次尝试的截止时间（租约到期时间）。 */
  deadlineAt: string | null;
}

export interface AgentExecutionHooks {
  isCancelled?: () => boolean;
  onThinking?: (text: string) => void;
  onDelta?: (text: string) => void;
}

export interface AgentResult extends AgentReply {
  status: "succeeded" | "failed" | "cancelled";
}

export interface AgentAdapter {
  invoke(invocation: AgentInvocation, hooks?: AgentExecutionHooks): Promise<AgentResult>;
}

/**
 * 将 LLM / 离线回退封装成执行适配器。适配器不改变调度事实，
 * 只负责一次 Attempt 内的模型调用、流式事件与结构化结果。
 */
export function createLlmAgentAdapter(options: {
  db: DB;
  streamer?: LlmStreamer;
}): AgentAdapter {
  return {
    async invoke(invocation, hooks = {}) {
      // 单次模型请求的超时预算跟随任务截止时间，避免大文件生成在固定 120s 处被中断。
      const remainingMs = invocation.deadlineAt
        ? new Date(invocation.deadlineAt).getTime() - Date.now()
        : Number.POSITIVE_INFINITY;
      const streamHooks: LlmStreamHooks = {
        isCancelled: hooks.isCancelled,
        onThinking: hooks.onThinking,
        onDelta: hooks.onDelta,
        sessionId: invocation.conversationId,
        timeoutMs: Number.isFinite(remainingMs)
          ? Math.max(1_000, remainingMs - 500)
          : undefined,
      };
      const reply = await generateWorkerOutput(
        {
          agent: invocation.agentKey,
          goal: invocation.goal,
          project: invocation.project,
          referenceText: invocation.referenceText,
        },
        streamHooks,
        options.streamer,
        effectiveLlmConfig(options.db),
      );
      const cancelled = Boolean(hooks.isCancelled?.());
      const status = cancelled
        ? "cancelled"
        : reply.error && !reply.text.trim()
          ? "failed"
          : "succeeded";
      return {
        text: reply.text,
        thinking: reply.thinking,
        source: reply.source,
        error: reply.error,
        status,
      };
    },
  };
}
