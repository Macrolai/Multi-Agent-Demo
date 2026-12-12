import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMacroPrompt,
  buildWorkerPrompt,
  generateMacroOutput,
  generateWorkerOutput,
  llmConfig,
  workerSystemPrompt,
  type LlmStreamer,
} from "@/lib/llm";

afterEach(() => vi.unstubAllEnvs());

function enableLlm() {
  vi.stubEnv("ATOMS_LLM_API_KEY", "test-key");
  vi.stubEnv("ATOMS_LLM_MODEL", "test-model");
}

describe("LLM configuration", () => {
  it("stays disabled unless ATOMS_LLM_* config is present", () => {
    expect(llmConfig({})).toBeNull();
    expect(llmConfig({ ATOMS_LLM_API_KEY: "  ", ATOMS_LLM_BASE_URL: " " })).toBeNull();
  });

  it("reads a custom key, base URL, model and token cap", () => {
    expect(
      llmConfig({
        ATOMS_LLM_API_KEY: "k",
        ATOMS_LLM_BASE_URL: "http://127.0.0.1:9000",
        ATOMS_LLM_MODEL: "custom-model",
        ATOMS_LLM_MAX_TOKENS: "999999",
      }),
    ).toEqual({
      apiKey: "k",
      baseUrl: "http://127.0.0.1:9000",
      model: "custom-model",
      maxTokens: 32_000,
    });
  });

  it("defaults to the OpenAI-compatible endpoint with an 8000-token cap", () => {
    expect(llmConfig({ ATOMS_LLM_API_KEY: "k" })).toEqual({
      apiKey: "k",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      maxTokens: 8000,
    });
  });

  it("allows a keyless local OpenAI-compatible endpoint", () => {
    expect(
      llmConfig({
        ATOMS_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      }),
    ).toEqual({
      apiKey: "",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "gpt-4o-mini",
      maxTokens: 8000,
    });
  });
});

describe("agent prompts", () => {
  it("keeps every worker inside its role", () => {
    expect(workerSystemPrompt("max")).toContain("Max");
    expect(workerSystemPrompt("max")).toContain("测试与质量");
    expect(workerSystemPrompt("max")).toContain("不直接写实现");
    expect(workerSystemPrompt("mark")).toContain("需求说明");
  });

  it("teaches Martin to deliver files with file= code blocks", () => {
    expect(workerSystemPrompt("martin")).toContain("file=");
    expect(workerSystemPrompt("martin")).toContain("项目文件夹");
  });

  it("does not re-truncate reference material in the worker prompt", () => {
    const longReference = `${"上下文".repeat(1_200)}TAIL_MARKER`;
    const prompt = buildWorkerPrompt({
      goal: "阅读资料",
      project: null,
      referenceText: longReference,
    });
    expect(prompt.length).toBeGreaterThan(2_400);
    expect(prompt).toContain("TAIL_MARKER");
    expect(prompt).not.toContain("参考资料已截断");
  });

  it("includes project context and reference material in the worker prompt", () => {
    const prompt = buildWorkerPrompt({
      goal: "优化登录页",
      project: { name: "官网", description: "品牌站", folderPath: "/tmp/官网" },
      referenceText: "历史结论",
    });
    expect(prompt).toContain("目标：优化登录页");
    expect(prompt).toContain("项目：官网（品牌站）");
    expect(prompt).toContain("历史结论");
  });

  it("describes completed and failed work for the Macro summary", () => {
    const prompt = buildMacroPrompt({
      kind: "summary",
      goal: "做一个登录页",
      completed: [{ agentKey: "mark", title: "梳理需求", output: "需求正文" }],
      failed: { agentKey: "michael", title: "给出方案" },
      cancelled: false,
    });
    expect(prompt).toContain("Mark·梳理需求");
    expect(prompt).toContain("Michael·给出方案");
    expect(prompt).toContain("后续任务已跳过");
    expect(prompt).toContain("需求正文");
  });
});

describe("agent generation", () => {
  it("streams thinking and text through the injected streamer", async () => {
    enableLlm();
    const chunks: string[] = [];
    const thinkingChunks: string[] = [];
    const streamer: LlmStreamer = {
      async stream(_request, hooks) {
        hooks.onThinking?.("先判断角色边界");
        hooks.onDelta?.("## 需求说明\n");
        hooks.onDelta?.("正文");
        return {
          text: "## 需求说明\n正文",
          thinking: "先判断角色边界",
          cancelled: false,
        };
      },
    };

    const reply = await generateWorkerOutput(
      { agent: "mark", goal: "优化登录页", project: null },
      {
        onThinking: (text) => thinkingChunks.push(text),
        onDelta: (text) => chunks.push(text),
      },
      streamer,
    );

    expect(reply).toEqual({
      text: "## 需求说明\n正文",
      thinking: "先判断角色边界",
      source: "llm",
    });
    expect(thinkingChunks).toEqual(["先判断角色边界"]);
    expect(chunks).toEqual(["## 需求说明\n", "正文"]);
  });

  it("falls back to the offline generator when no LLM is configured", async () => {
    vi.stubEnv("ATOMS_LLM_API_KEY", "");
    vi.stubEnv("ATOMS_LLM_BASE_URL", "");
    const reply = await generateWorkerOutput({ agent: "mark", goal: "优化登录页", project: null });

    expect(reply.source).toBe("fallback");
    expect(reply.thinking).toBe("");
    expect(reply.text).toContain("## 需求说明");
  });

  it("answers date/time questions offline with the current date", async () => {
    const reply = await generateMacroOutput(
      { kind: "answer", goal: "今天几号" },
      {},
      undefined,
      null,
    );
    expect(reply.source).toBe("fallback");
    expect(reply.text).toContain(String(new Date().getFullYear()));
    expect(reply.text).toContain("月");
  });

  it("includes the assembled context in Macro answer and summary prompts", () => {
    const answer = buildMacroPrompt({
      kind: "answer",
      goal: "总结一下",
      contextText: "HISTORY_MARKER",
    });
    expect(answer).toContain("已装配上下文");
    expect(answer).toContain("HISTORY_MARKER");

    const summary = buildMacroPrompt({
      kind: "summary",
      goal: "目标",
      completed: [{ agentKey: "mark", title: "需求", output: "产出" }],
      failed: null,
      cancelled: false,
      contextText: "QUOTE_MARKER",
    });
    expect(summary).toContain("已装配上下文");
    expect(summary).toContain("QUOTE_MARKER");
  });

  it("puts the current time into the Macro answer prompt", () => {
    const prompt = buildMacroPrompt({ kind: "answer", goal: "现在几点" });
    expect(prompt).toContain("当前本地时间");
    expect(prompt).toContain("现在几点");
  });

  it("falls back with a reason when the gateway errors before any text", async () => {
    enableLlm();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const streamer: LlmStreamer = {
      async stream() {
        throw new Error("gateway down");
      },
    };

    const reply = await generateMacroOutput(
      { kind: "answer", goal: "这个方案可行吗？" },
      {},
      streamer,
    );

    expect(reply.source).toBe("fallback");
    expect(reply.error).toBe("gateway down");
    expect(reply.text).toContain("## 直接回答");
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
