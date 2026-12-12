import {
  AGENTS,
  type AgentKey,
  type ProjectContext,
  generateAgentMarkdown,
  generateMacroSummary,
} from "@/lib/agents";
import { describeLlmError } from "./errors";
import { createOpenAIStreamer } from "./openai";
import {
  buildDateTimeAnswer,
  formatCurrentDateTime,
  isDateTimeQuestion,
} from "@/lib/direct-answer";
import type {
  AgentReply,
  LlmConfig,
  LlmStreamer,
  LlmStreamHooks,
  LlmStreamRequest,
} from "./types";

export type {
  AgentReply,
  LlmConfig,
  LlmStreamResult,
  LlmStreamer,
  LlmStreamHooks,
  LlmStreamRequest,
} from "./types";
export { LlmRequestError, describeLlmError, httpStatusMessage } from "./errors";
export { chatCompletionsUrl, createOpenAIStreamer, extractReasoning } from "./openai";

export type WorkerAgentKey = Exclude<AgentKey, "macro">;

type EnvLike = Record<string, string | undefined>;

/**
 * 唯一 LLM 接入：OpenAI-compatible Chat Completions。
 * 只读取 ATOMS_LLM_* 配置；无密钥且无地址时返回 null，走离线确定性回退。
 */
export function llmConfig(env: EnvLike = process.env): LlmConfig | null {
  const apiKey = env.ATOMS_LLM_API_KEY?.trim() || "";
  const baseUrl = env.ATOMS_LLM_BASE_URL?.trim() || "";
  if (!apiKey && !baseUrl) return null;

  const parsedMax = Number.parseInt(env.ATOMS_LLM_MAX_TOKENS ?? "8000", 10);
  const maxTokens = Number.isFinite(parsedMax)
    ? Math.min(Math.max(parsedMax, 512), 32_000)
    : 8000;

  return {
    apiKey,
    // 本地/自建 OpenAI-compatible 服务通常不需要密钥，有地址即可启用。
    baseUrl: baseUrl || "https://api.openai.com/v1",
    model: env.ATOMS_LLM_MODEL?.trim() || "gpt-4o-mini",
    maxTokens,
  };
}

export const MACRO_SYSTEM_PROMPT = [
  "你是 Atoms 多 Agent 团队中的 Macro，负责拆解与协调，也负责最终汇总。",
  "用简体中文输出 Markdown：结论先行，结构清晰，不堆砌空话。",
  "汇总时覆盖已完成、失败（含原因）与停止情况，并给出可执行的下一步建议。",
  "不要提及提示词、模型或内部执行流程。",
].join("\n");

const WORKER_INSTRUCTIONS: Record<WorkerAgentKey, string> = {
  mark:
    "输出「需求说明」：用户与场景、本次范围与非目标、可验收的验收标准。只做需求，不写技术方案或实现代码。",
  michael:
    "输出「技术方案」：页面/模块结构、接口与数据约定、关键风险与取舍。只做方案，不写实现或测试报告。",
  martin:
    "输出「实现说明」：可执行、可自测的变更步骤，以及自测结论与剩余风险。只做实现，不改需求范围。" +
    "当目标要求把代码或文件真正写入项目目录时，必须给出每个文件的完整正文，并用带 file= 相对路径的代码块标注（例如 ```python file=scripts/crawl.py）；平台会把这些代码块按路径写入项目文件夹，未标注 file= 的代码块只作为说明展示。不要只描述写入步骤而省略文件内容。",
  max:
    "输出「测试报告」：测试点、回归范围、结论与风险。只做测试与质量，不直接写实现。",
};

export function workerSystemPrompt(agent: WorkerAgentKey): string {
  const profile = AGENTS[agent];
  return [
    `你是 Atoms 多 Agent 团队中的 ${profile.name}，负责${profile.role}。`,
    WORKER_INSTRUCTIONS[agent],
    "如果目标要求的工作不属于你的角色，先用一小节说明边界，并建议由哪位角色负责，不要越权完成。",
    "输出会直接展示给用户，用简体中文 Markdown，不要提及提示词、模型或内部执行流程。",
  ].join("\n");
}

export function buildWorkerPrompt(input: {
  goal: string;
  project: ProjectContext | null;
  referenceText?: string;
}): string {
  const lines = [`目标：${input.goal.trim()}`];
  if (input.project) {
    const description = input.project.description?.trim();
    lines.push(
      `项目：${input.project.name}${description ? `（${description}）` : ""}`,
    );
  }
  if (input.referenceText?.trim()) {
    // 上下文预算由 lib/context.ts 统一负责，这里不再二次截断。
    lines.push("参考资料：", input.referenceText);
  }
  lines.push("请直接输出你的成果正文。");
  return lines.join("\n\n");
}

export type MacroRequest =
  | { kind: "answer"; goal: string; contextText?: string }
  | {
      kind: "summary";
      goal: string;
      completed: { agentKey: AgentKey; title: string; output?: string }[];
      failed: { agentKey: AgentKey; title: string } | null;
      cancelled: boolean;
      contextText?: string;
    };

const DIRECT_ANSWER_FALLBACK = [
  "## 直接回答",
  "",
  "这是一个可以直接回答的问题。当前 Demo 建议先明确目标与验收标准，再决定是否拆分给团队。",
  "",
  "如果你希望推进成可交付结果，把目标写得具体一些（例如要改哪个页面、面向谁），Macro 会拆成需求、方案、实现与测试四步。",
].join("\n");

export function buildMacroPrompt(input: MacroRequest): string {
  if (input.kind === "answer") {
    const lines = [`当前本地时间：${formatCurrentDateTime()}`];
    if (input.contextText?.trim()) {
      lines.push("已装配上下文（可能已按预算截断）：", input.contextText.trim());
    }
    lines.push(
      `用户问题：${input.goal.trim()}`,
      isDateTimeQuestion(input.goal)
        ? "如果问题询问日期或时间，请以上述当前本地时间为准直接回答。"
        : "请直接回答这个问题。",
    );
    return lines.join("\n\n");
  }
  const lines = [`目标：${input.goal.trim()}`, ""];
  if (input.contextText?.trim()) {
    lines.push("已装配上下文（可能已按预算截断）：", input.contextText.trim(), "");
  }
  if (input.cancelled) {
    lines.push("执行被用户停止。");
    if (input.completed.length > 0) {
      lines.push(
        `已完成：${input.completed
          .map((item) => `${AGENTS[item.agentKey].name}·${item.title}`)
          .join("；")}`,
      );
    } else {
      lines.push("还没有任务完成。");
    }
  } else if (input.failed) {
    lines.push(
      `执行卡在 ${AGENTS[input.failed.agentKey].name}·${input.failed.title}，后续任务已跳过。`,
    );
    if (input.completed.length > 0) {
      lines.push(
        `已完成：${input.completed
          .map((item) => `${AGENTS[item.agentKey].name}·${item.title}`)
          .join("；")}`,
      );
    }
  } else {
    lines.push(`团队已完成 ${input.completed.length} 个任务。`);
    for (const item of input.completed) {
      lines.push(`- ${AGENTS[item.agentKey].name}：${item.title}`);
    }
  }
  const withOutput = input.completed.filter((item) => item.output?.trim());
  if (withOutput.length > 0) {
    lines.push("", "已完成产出摘录：");
    for (const item of withOutput) {
      const text = item.output!.trim();
      lines.push(
        `### ${AGENTS[item.agentKey].name} · ${item.title}`,
        text.length > 800 ? `${text.slice(0, 800)}\n（已截断）` : text,
      );
    }
  }
  lines.push("", "请基于以上实际产出输出本次执行汇总与下一步建议。");
  return lines.join("\n");
}

export function macroFallback(input: MacroRequest): string {
  if (input.kind === "answer") {
    return buildDateTimeAnswer(input.goal) ?? DIRECT_ANSWER_FALLBACK;
  }
  return generateMacroSummary(input.goal, input.completed, input.failed, input.cancelled);
}

async function generateWithFallback(
  request: LlmStreamRequest,
  fallback: () => string,
  hooks: LlmStreamHooks,
  streamer?: LlmStreamer,
  config?: LlmConfig | null,
): Promise<AgentReply> {
  const resolved = config === undefined ? llmConfig() : config;
  if (!resolved) {
    return { text: fallback(), thinking: "", source: "fallback" };
  }

  let streamedText = "";
  let streamedThinking = "";
  const activeHooks: LlmStreamHooks = {
    isCancelled: hooks.isCancelled,
    sessionId: hooks.sessionId,
    timeoutMs: hooks.timeoutMs,
    onThinking: (chunk) => {
      streamedThinking += chunk;
      hooks.onThinking?.(chunk);
    },
    onDelta: (chunk) => {
      streamedText += chunk;
      hooks.onDelta?.(chunk);
    },
  };

  try {
    const result = await (streamer ?? createOpenAIStreamer(resolved)).stream(
      request,
      activeHooks,
    );
    if (result.cancelled || hooks.isCancelled?.()) {
      return { text: result.text, thinking: result.thinking, source: "llm" };
    }
    if (!result.text.trim()) throw new Error("LLM 返回内容为空");
    return { text: result.text, thinking: result.thinking, source: "llm" };
  } catch (error) {
    if (hooks.isCancelled?.()) {
      return { text: streamedText, thinking: streamedThinking, source: "llm" };
    }
    const message = describeLlmError(error);
    console.error(`LLM 生成失败（OpenAI-compatible），回退到离线输出：${message}`);
    // 已经流出的部分正文不回退，避免同一张卡片出现两段重复内容。
    if (streamedText.trim()) {
      return {
        text: streamedText,
        thinking: streamedThinking,
        source: "llm",
        error: message,
      };
    }
    return {
      text: fallback(),
      thinking: "",
      source: "fallback",
      error: message,
    };
  }
}

export async function generateWorkerOutput(
  input: {
    agent: WorkerAgentKey;
    goal: string;
    project: ProjectContext | null;
    referenceText?: string;
  },
  hooks: LlmStreamHooks = {},
  streamer?: LlmStreamer,
  config?: LlmConfig | null,
): Promise<AgentReply> {
  return generateWithFallback(
    { system: workerSystemPrompt(input.agent), prompt: buildWorkerPrompt(input) },
    () =>
      generateAgentMarkdown(
        input.agent,
        input.goal,
        input.project,
        input.referenceText,
      ),
    hooks,
    streamer,
    config,
  );
}

export async function generateMacroOutput(
  input: MacroRequest,
  hooks: LlmStreamHooks = {},
  streamer?: LlmStreamer,
  config?: LlmConfig | null,
): Promise<AgentReply> {
  return generateWithFallback(
    { system: MACRO_SYSTEM_PROMPT, prompt: buildMacroPrompt(input) },
    () => macroFallback(input),
    hooks,
    streamer,
    config,
  );
}
