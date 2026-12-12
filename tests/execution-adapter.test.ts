import { describe, expect, it } from "vitest";
import { createDatabase } from "@/lib/db";
import { createLlmAgentAdapter, type AgentInvocation } from "@/lib/execution";
import type { LlmStreamer } from "@/lib/llm";
import { saveLlmSettings } from "@/lib/settings";

function invocation(deadlineAt: string | null): AgentInvocation {
  return {
    runId: "run_1",
    taskId: "task_1",
    attemptId: "attempt_1",
    agentKey: "martin",
    goal: "实现文件写入",
    instructions: "",
    acceptanceCriteria: [],
    referenceText: "",
    project: null,
    conversationId: "conv_1",
    idempotencyKey: "idem_1",
    deadlineAt,
  };
}

function enableLlm(db: ReturnType<typeof createDatabase>) {
  saveLlmSettings(db, {
    baseUrl: "https://page.example.com/v1",
    apiKey: "page-key",
    model: "page-model",
    maxTokens: 8000,
  });
}

describe("LLM agent adapter timeout budget", () => {
  it("derives the model request timeout from the task deadline", async () => {
    const db = createDatabase(":memory:");
    enableLlm(db);
    let captured: number | undefined;
    const streamer: LlmStreamer = {
      async stream(_request, hooks) {
        captured = hooks.timeoutMs;
        return { text: "## 实现说明\n\n内容", thinking: "", cancelled: false };
      },
    };
    const adapter = createLlmAgentAdapter({ db, streamer });
    const deadlineAt = new Date(Date.now() + 5_000).toISOString();

    const result = await adapter.invoke(invocation(deadlineAt));

    expect(result.status).toBe("succeeded");
    expect(captured).toBeDefined();
    expect(captured!).toBeGreaterThan(3_000);
    expect(captured!).toBeLessThanOrEqual(5_000);
  });

  it("keeps the client default when no deadline is provided", async () => {
    const db = createDatabase(":memory:");
    enableLlm(db);
    let captured: number | undefined = 1;
    const streamer: LlmStreamer = {
      async stream(_request, hooks) {
        captured = hooks.timeoutMs;
        return { text: "## 输出\n\n内容", thinking: "", cancelled: false };
      },
    };
    const adapter = createLlmAgentAdapter({ db, streamer });

    await adapter.invoke(invocation(null));

    expect(captured).toBeUndefined();
  });
});
