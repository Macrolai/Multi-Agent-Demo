import { describe, expect, it, vi } from "vitest";
import type { LlmConfig, LlmStreamer } from "@/lib/llm";
import {
  createRunPlan,
  PlanValidationError,
  validatePlanPayload,
} from "@/lib/planning";

const CONFIG: LlmConfig = {
  apiKey: "test-key",
  baseUrl: "https://gateway.example.com/v1",
  model: "test-model",
  maxTokens: 8000,
};

function plan(tasks: unknown[]): string {
  return JSON.stringify({ tasks });
}

function task(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `任务 ${id}`,
    goal: `目标 ${id}`,
    assignee: "mark",
    rationale: `由 Mark 负责 ${id}`,
    instructions: `执行 ${id}`,
    acceptance_criteria: [`验收 ${id}`],
    depends_on: [],
    ...overrides,
  };
}

function streamerFor(texts: string[]): { streamer: LlmStreamer; calls: () => number } {
  let index = 0;
  return {
    streamer: {
      async stream(_request, hooks) {
        const text = texts[Math.min(index, texts.length - 1)];
        index += 1;
        hooks.onThinking?.("规划思考");
        return { text, thinking: "规划思考", cancelled: false };
      },
    },
    calls: () => index,
  };
}

describe("dynamic plan validation", () => {
  it("accepts a valid plan and orders tasks by dependencies", () => {
    const tasks = validatePlanPayload({
      tasks: [
        task("t2", {
          assignee: "Martin",
          depends_on: ["t1"],
          title: "实现登录页",
          goal: "完成实现",
        }),
        task("t1", { title: "梳理需求", goal: "完成需求" }),
      ],
    });

    expect(tasks.map((item) => item.id)).toEqual(["t1", "t2"]);
    expect(tasks.map((item) => item.assigneeKey)).toEqual(["mark", "martin"]);
    expect(tasks[1].dependsOn).toEqual(["t1"]);
    expect(tasks[0]).toMatchObject({
      title: "梳理需求",
      goal: "完成需求",
      rationale: "由 Mark 负责 t1",
      instructions: "执行 t1",
      acceptanceCriteria: ["验收 t1"],
    });
  });

  it("rejects empty plans, unknown agents and duplicate tasks", () => {
    expect(() => validatePlanPayload({ tasks: [] })).toThrow(PlanValidationError);
    expect(() => validatePlanPayload({ tasks: [] })).toThrow("计划为空");

    expect(() =>
      validatePlanPayload({ tasks: [task("t1", { assignee: "macro" })] }),
    ).toThrow(/未知 Agent/);

    expect(() =>
      validatePlanPayload({
        tasks: [task("t1", { title: "重复任务" }), task("t2", { title: "重复任务" })],
      }),
    ).toThrow("重复任务");
  });

  it("rejects missing dependencies and dependency cycles", () => {
    expect(() =>
      validatePlanPayload({ tasks: [task("t1", { depends_on: ["t9"] })] }),
    ).toThrow("依赖不存在的任务");

    expect(() =>
      validatePlanPayload({
        tasks: [
          task("t1", { depends_on: ["t2"] }),
          task("t2", { depends_on: ["t1"], title: "任务二", goal: "目标二" }),
        ],
      }),
    ).toThrow(/依赖成环/);
  });

  it("rejects malformed task fields", () => {
    expect(() =>
      validatePlanPayload({ tasks: [task("t1", { acceptance_criteria: [] })] }),
    ).toThrow("acceptance_criteria");
    expect(() =>
      validatePlanPayload({ tasks: [task("t1", { instructions: "" })] }),
    ).toThrow("instructions");
    expect(() => validatePlanPayload({ tasks: "nope" })).toThrow("tasks 数组");
  });
});

describe("Macro dynamic planning", () => {
  it("creates a task plan from the LLM and maps names back to agent keys", async () => {
    const { streamer, calls } = streamerFor([
      plan([
        task("t1", { assignee: "Mark", title: "梳理需求", goal: "明确需求" }),
        task("t2", {
          assignee: "Max",
          title: "制定测试计划",
          goal: "覆盖回归",
          depends_on: ["t1"],
        }),
      ]),
    ]);

    const result = await createRunPlan("为登录页补全错误状态与移动端适配", {
      config: CONFIG,
      streamer,
      sessionId: "conv_1",
      onThinking: vi.fn(),
    });

    expect(result.source).toBe("llm");
    expect(result.kind).toBe("decompose");
    expect(result.tasks.map((item) => item.assigneeKey)).toEqual(["mark", "max"]);
    expect(result.title).toContain("2 项任务");
    expect(calls()).toBe(1);
  });

  it("retries once after invalid output before falling back", async () => {
    const { streamer, calls } = streamerFor([
      "这不是 JSON",
      plan([task("t1", { title: "修复问题", goal: "定位并修复" })]),
    ]);

    const result = await createRunPlan("定位并修复支付失败问题", {
      config: CONFIG,
      streamer,
    });

    expect(result.source).toBe("llm");
    expect(result.tasks).toHaveLength(1);
    expect(calls()).toBe(2);
  });

  it("falls back to a clearly labeled offline plan after repeated failure", async () => {
    const { streamer, calls } = streamerFor(["invalid", "still invalid"]);

    const result = await createRunPlan(
      "为登录页补全错误状态、移动端适配与无障碍说明，并给出可验收的标准",
      { config: CONFIG, streamer },
    );

    expect(result.source).toBe("fallback");
    expect(result.tasks).toHaveLength(4);
    expect(result.title).toContain("离线降级");
    expect(result.error).toContain("Macro 规划失败");
    expect(calls()).toBe(2);
  });

  it("uses a labeled offline plan when no LLM is configured", async () => {
    const result = await createRunPlan(
      "为登录页补全错误状态、移动端适配与无障碍说明，并给出可验收的标准",
      { config: null },
    );
    expect(result.source).toBe("fallback");
    expect(result.error).toContain("未配置 LLM");
    expect(result.tasks.map((item) => item.assigneeKey)).toEqual([
      "mark",
      "michael",
      "martin",
      "max",
    ]);
  });

  it("keeps direct mentions and short questions deterministic", async () => {
    const streamer = { stream: vi.fn() } as unknown as LlmStreamer;
    const direct = await createRunPlan("@Martin 直接修一下登录页", {
      config: CONFIG,
      streamer,
    });
    expect(direct.kind).toBe("direct");
    expect(direct.source).toBe("direct");
    expect(direct.tasks).toHaveLength(1);
    expect(direct.tasks[0].assigneeKey).toBe("martin");
    expect(streamer.stream).not.toHaveBeenCalled();

    const answer = await createRunPlan("在吗？", { config: CONFIG, streamer });
    expect(answer.kind).toBe("answer");
    expect(answer.tasks).toHaveLength(0);
  });

  it("feeds the assembled history and quote context into the planning prompt", async () => {
    const requests: { system: string; prompt: string }[] = [];
    const streamer: LlmStreamer = {
      async stream(request) {
        requests.push(request);
        return {
          text: plan([task("t1", { title: "时间选择器", goal: "完成实现" })]),
          thinking: "",
          cancelled: false,
        };
      },
    };

    await createRunPlan("给登录页加一个时间选择器", {
      config: CONFIG,
      streamer,
      contextText: "### 会话历史\n用户：HISTORY_MARKER\n\n### 引用回复\nQUOTE_MARKER",
    });

    expect(requests).toHaveLength(1);
    expect(requests[0].prompt).toContain("已装配上下文");
    expect(requests[0].prompt).toContain("HISTORY_MARKER");
    expect(requests[0].prompt).toContain("QUOTE_MARKER");
  });

  it("lets Macro answer date/time questions without planning", async () => {
    const streamer = { stream: vi.fn() } as unknown as LlmStreamer;
    const answer = await createRunPlan("今天几号", { config: CONFIG, streamer });
    expect(answer.kind).toBe("answer");
    expect(answer.tasks).toHaveLength(0);
    expect(streamer.stream).not.toHaveBeenCalled();
  });

  it("still plans coding requests that mention time", async () => {
    const { streamer, calls } = streamerFor([
      plan([task("t1", { title: "实现时间选择器", goal: "完成实现" })]),
    ]);
    const planned = await createRunPlan("给登录页加一个时间选择器", {
      config: CONFIG,
      streamer,
    });
    expect(planned.kind).toBe("decompose");
    expect(planned.source).toBe("llm");
    expect(calls()).toBe(1);
  });
});
