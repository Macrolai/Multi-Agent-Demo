import type { DB } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import { runSandboxCommand, type SandboxEvidenceKind } from "@/lib/sandbox";
import type { ToolCallContext, ToolDefinition } from "@/lib/tools/registry";

/**
 * T7：命令工具。参数以 argv 数组直传 `spawn`（不经 shell），
 * 命令白名单、cwd 越界、超时、输出上限与默认网络拒绝由 sandbox 执行层强制。
 */
export interface CommandToolInput {
  command: string;
  args?: string[];
  cwd?: string;
  kind?: SandboxEvidenceKind;
  timeoutMs?: number;
  evidenceKey?: string | null;
}

export function createCommandTool(
  db: DB,
  workspaceId: string,
): ToolDefinition<CommandToolInput> {
  return {
    name: "command.exec",
    capability: "command.exec",
    operation: "exec",
    resource: () => "workspace",
    execute: async (context: ToolCallContext, input: CommandToolInput) => {
      const commandLine = [input.command, ...(input.args ?? [])].join(" ");
      appendEvent(db, context.runId, "command.started", {
        taskId: context.taskId,
        attemptId: context.attemptId,
        correlationId: context.correlationId,
        payload: {
          command: context.broker.redact(commandLine),
          cwd: input.cwd ?? ".",
          kind: input.kind ?? "test",
          timeoutMs: input.timeoutMs ?? null,
        },
      });
      const execution = await runSandboxCommand(db, {
        workspaceId,
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        kind: input.kind,
        timeoutMs: input.timeoutMs,
        evidenceKey: input.evidenceKey ?? null,
        correlationId: `${context.runId}:${context.taskId}`,
      });
      appendEvent(db, context.runId, "command.completed", {
        taskId: context.taskId,
        attemptId: context.attemptId,
        correlationId: context.correlationId,
        payload: {
          command: context.broker.redact(commandLine),
          exitCode: execution.exitCode,
          signal: execution.signal,
          timedOut: execution.timedOut,
          durationMs: execution.durationMs,
          result: execution.result,
          evidenceId: execution.evidenceId,
          networkPolicy: execution.networkPolicy,
          networkEnforcement: execution.networkEnforcement,
        },
      });
      return execution;
    },
  };
}
