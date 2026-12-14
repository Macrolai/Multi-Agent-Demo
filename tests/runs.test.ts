import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addUserMessage,
  createConversation,
  getConversation,
  listRecentMessages,
} from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { createProject } from "@/lib/projects";
import type { LlmStreamer } from "@/lib/llm";
import { LlmRequestError } from "@/lib/llm";
import { saveLlmSettings } from "@/lib/settings";
import { linkMessageInputs, saveAttachment } from "@/lib/attachments";
import { loadMessageContextBundle, loadRunContextBundle } from "@/lib/context";
import {
  createRun,
  executeRun,
  getLatestRunForConversation,
  getRun,
  getRunDetail,
  listRunEvents,
  listRunTasks,
  requestStop,
  startRunForConversation,
} from "@/lib/runs";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => {
  cleanupTempRoots();
  vi.unstubAllEnvs();
});

function setup(db: ReturnType<typeof createDatabase>) {
  const root = makeTempRoot();
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const project = createProject(db, { name: "执行项目", folder_path: folder }, { allowedRoots: [root] });
  if (!project.ok) throw new Error("project setup failed");
  const conversation = createConversation(db, { project_id: project.project.id });
  if (!conversation.ok) throw new Error("conversation setup failed");
  return { project: project.project, conversation: conversation.conversation, root };
}

describe("run orchestration", () => {
  it("plans 2-4 tasks and finishes with role messages and a Macro summary", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);

    const started = startRunForConversation(db, conversation.id, "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明");
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    const tasks = listRunTasks(db, run.id);
    expect(tasks.length).toBeGreaterThanOrEqual(2);
    expect(tasks.length).toBeLessThanOrEqual(4);
    expect(tasks.every((task) => task.status === "done")).toBe(true);
    expect(tasks.map((task) => task.assigneeKey)).toEqual(["mark", "michael", "martin", "max"]);

    const events = listRunEvents(db, run.id);
    expect(events[0].type).toBe("run.started");
    expect(events.some((event) => event.type === "plan.created")).toBe(true);
    expect(events.at(-1)?.type).toBe("run.completed");
    const seqs = events.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    expect(page.items).toHaveLength(6); // user + 4 roles + Macro summary
    expect(page.items[0].senderType).toBe("user");
    expect(page.items.at(-1)?.senderKey).toBe("macro");
    expect(page.items.at(-1)?.contentMd).toContain("执行汇总");
  });

  it("uses three tasks for shorter goals", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "优化一下首页");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    expect(listRunTasks(db, started.value.run.id).map((task) => task.assigneeKey)).toEqual([
      "mark",
      "michael",
      "martin",
    ]);
  });

  it("enforces the Max role boundary for an implementation request", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "@Max 请写实现");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const tasks = listRunTasks(db, started.value.run.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].assigneeKey).toBe("max");
    expect(tasks[0].outputMd).toContain("边界说明");
    expect(tasks[0].outputMd).toContain("Martin");
  });

  it("fails the run, skips downstream tasks and keeps completed outputs", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明");
    if (!started.ok) throw new Error("start failed");

    const run = await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      failAgent: "michael",
    });

    expect(run.status).toBe("failed");
    const tasks = listRunTasks(db, run.id);
    expect(tasks[0].status).toBe("done");
    expect(tasks[1].status).toBe("failed");
    expect(tasks[2].status).toBe("skipped");
    expect(tasks[3].status).toBe("skipped");
    const events = listRunEvents(db, run.id);
    expect(events.some((event) => event.type === "task.failed")).toBe(true);
    expect(events.at(-1)?.type).toBe("run.failed");
    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    const summary = page.items.at(-1);
    expect(summary?.senderKey).toBe("macro");
    expect(summary?.contentMd).toContain("未完成");
    expect(summary?.contentMd).toContain("Michael");
  });

  it("cancels a running run and keeps finished tasks", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明");
    if (!started.ok) throw new Error("start failed");

    const execution = executeRun(db, started.value.run.id, { chunkDelayMs: 4 });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const firstTask = listRunTasks(db, started.value.run.id)[0];
      if (firstTask?.status === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    requestStop(db, started.value.run.id);
    const run = await execution;

    expect(run.status).toBe("cancelled");
    const tasks = listRunTasks(db, run.id);
    expect(tasks.some((task) => task.status === "done")).toBe(true);
    expect(tasks.some((task) => task.status === "skipped")).toBe(true);
    const events = listRunEvents(db, run.id);
    expect(events.at(-1)?.type).toBe("run.cancelled");
    expect(events.some((event) => event.type === "run.cancel_requested")).toBe(true);
    expect(getLatestRunForConversation(db, conversation.id)?.status).toBe("cancelled");
  });

  it("paginates messages ten at a time without changing order", () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    for (let index = 1; index <= 25; index += 1) {
      addUserMessage(db, conversation.id, `第 ${index} 条`);
    }

    const first = listRecentMessages(db, conversation.id, { limit: 10 });
    expect(first.items).toHaveLength(10);
    expect(first.items[0].contentMd).toBe("第 16 条");
    expect(first.items.at(-1)?.contentMd).toBe("第 25 条");
    expect(first.hasMore).toBe(true);
    expect(first.totalBefore).toBe(15);

    const second = listRecentMessages(db, conversation.id, {
      limit: 10,
      before: first.items[0].id,
    });
    expect(second.items).toHaveLength(10);
    expect(second.items[0].contentMd).toBe("第 6 条");
    expect(second.items.at(-1)?.contentMd).toBe("第 15 条");
    expect(second.totalBefore).toBe(5);

    expect(getConversation(db, conversation.id)!.messageCount).toBe(25);
  });
});

describe("run input hygiene", () => {
  it("hides the failure injection token from the user message", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(
      db,
      conversation.id,
      "[fail:mark] 帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态",
    );
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    expect(page.items[0].contentMd).not.toContain("[fail:mark]");
    expect(getRun(db, started.value.run.id)!.userInput).toContain("[fail:mark]");
    expect(getRun(db, started.value.run.id)!.status).toBe("failed");
  });
});

describe("LLM-backed execution", () => {
  it("uses page-saved LLM settings at generation time", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });

    const streamer: LlmStreamer = {
      async stream(_request, hooks) {
        hooks.onThinking?.("页面配置思考");
        hooks.onDelta?.("## 页面配置输出\n\n正文");
        return {
          text: "## 页面配置输出\n\n正文",
          thinking: "页面配置思考",
          cancelled: false,
        };
      },
    };

    const started = startRunForConversation(
      db,
      conversation.id,
      "给登录页补上错误状态和移动端适配",
    );
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      llmStreamer: streamer,
    });

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    const agents = page.items.filter((message) => message.senderType === "agent");
    expect(agents.length).toBeGreaterThan(0);
    expect(agents.every((message) => message.contentMd === "## 页面配置输出\n\n正文")).toBe(true);
    expect(agents.every((message) => message.thinkingMd === "页面配置思考")).toBe(true);
  });

  it("streams thinking events and persists each agent's thinking on its message", async () => {
    vi.stubEnv("ATOMS_LLM_API_KEY", "test-key");
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);

    const streamer: LlmStreamer = {
      async stream(_request, hooks) {
        hooks.onThinking?.("本步的思考摘要");
        hooks.onDelta?.("## 输出\n\n");
        hooks.onDelta?.("LLM 正文");
        return { text: "## 输出\n\nLLM 正文", thinking: "本步的思考摘要", cancelled: false };
      },
    };

    const started = startRunForConversation(
      db,
      conversation.id,
      "给登录页补上错误状态和移动端适配",
    );
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      llmStreamer: streamer,
    });

    const run = getRun(db, started.value.run.id)!;
    // T7：配置了 LLM 但规划超时/失败时只能降级完成，不能显示正常成功。
    expect(run.status).toBe("degraded");
    const events = listRunEvents(db, run.id);
    const thinking = events.filter(
      (event) => event.type === "agent.thinking" && event.agentKey !== "macro",
    );
    expect(thinking.length).toBeGreaterThan(0);
    expect(thinking.every((event) => event.payload.text === "本步的思考摘要")).toBe(true);
    expect(thinking.some((event) => event.agentKey === "mark")).toBe(true);

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    const agentMessages = page.items.filter((message) => message.senderType === "agent");
    expect(agentMessages.length).toBeGreaterThan(0);
    expect(agentMessages.every((message) => message.thinkingMd === "本步的思考摘要")).toBe(true);
    expect(agentMessages.every((message) => message.contentMd === "## 输出\n\nLLM 正文")).toBe(true);

    const terminal = events.at(-1)!;
    expect(terminal.type).toBe("run.completed");
    expect(terminal.payload.thinking).toBe("本步的思考摘要");
  });
});

describe("dynamic Macro planning", () => {
  const PLAN_JSON = JSON.stringify({
    tasks: [
      {
        id: "t1",
        title: "梳理登录需求",
        goal: "明确错误状态与验收标准",
        assignee: "mark",
        rationale: "需求范围由产品负责",
        instructions: "输出需求说明与验收标准",
        acceptance_criteria: ["覆盖错误状态", "覆盖移动端"],
        depends_on: [],
      },
      {
        id: "t2",
        title: "制定回归计划",
        goal: "覆盖错误态与移动端回归",
        assignee: "max",
        rationale: "测试计划由质量角色负责",
        instructions: "输出测试计划与风险",
        acceptance_criteria: ["覆盖回归范围"],
        depends_on: ["t1"],
      },
    ],
  });

  function contentStreamer(text = "## 动态计划输出\n\n正文"): LlmStreamer {
    return {
      async stream(_request, hooks) {
        hooks.onThinking?.("执行思考");
        hooks.onDelta?.(text);
        return { text, thinking: "执行思考", cancelled: false };
      },
    };
  }

  function planner(texts: string[]): LlmStreamer {
    let index = 0;
    return {
      async stream(_request, hooks) {
        const text = texts[Math.min(index, texts.length - 1)];
        index += 1;
        hooks.onThinking?.("规划思考");
        hooks.onThinking?.("规划思考");
        hooks.onThinking?.("规划思考");
        return { text, thinking: "规划思考规划思考规划思考", cancelled: false };
      },
    };
  }

  it("persists the LLM plan and executes only the assigned agents", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });

    const started = startRunForConversation(
      db,
      conversation.id,
      "为登录页补全错误状态与移动端适配，并给出验收标准",
    );
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planner([PLAN_JSON]),
      llmStreamer: contentStreamer(),
    });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.planSource).toBe("llm");
    expect(run.planError).toBeNull();

    const tasks = listRunTasks(db, run.id);
    expect(tasks.map((task) => task.assigneeKey)).toEqual(["mark", "max"]);
    expect(tasks.map((task) => task.title)).toEqual(["梳理登录需求", "制定回归计划"]);
    expect(tasks[0].rationale).toContain("产品");
    expect(tasks[0].acceptanceCriteria).toEqual(["覆盖错误状态", "覆盖移动端"]);
    expect(tasks[1].dependsOn).toEqual([tasks[0].id]);
    expect(tasks[1].instructionsMd).toContain("测试计划");

    const events = listRunEvents(db, run.id);
    const planCreated = events.find((event) => event.type === "plan.created");
    expect(planCreated?.payload.source).toBe("llm");
    expect(planCreated?.payload.title).toContain("2 项任务");
    expect((planCreated?.payload.tasks as { id: string }[]).map((task) => task.id)).toEqual(
      tasks.map((task) => task.id),
    );
    const macroThinking = events.filter(
      (event) =>
        event.type === "agent.thinking" &&
        event.agentKey === "macro" &&
        event.seq < planCreated!.seq,
    );
    expect(macroThinking).toHaveLength(1);
    expect(macroThinking[0].payload.text).toBe("规划思考规划思考规划思考");

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    expect(page.items.filter((message) => message.senderType === "agent").map((message) => message.senderKey)).toEqual([
      "mark",
      "max",
      "macro",
    ]);
  });

  it("labels the offline fallback plan and its reason", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(
      db,
      conversation.id,
      "为登录页补全错误状态、移动端适配与无障碍说明，并给出可验收的标准",
    );
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const run = getRun(db, started.value.run.id)!;
    expect(run.planSource).toBe("fallback");
    expect(run.planError).toContain("未配置 LLM");
    const planCreated = listRunEvents(db, run.id).find(
      (event) => event.type === "plan.created",
    );
    expect(planCreated?.payload.source).toBe("fallback");
    expect(planCreated?.payload.title).toContain("离线降级");
  });

  it("falls back with an actionable reason when the planner keeps failing", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = startRunForConversation(
      db,
      conversation.id,
      "为登录页补全错误状态、移动端适配与无障碍说明，并给出可验收的标准",
    );
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer: planner(["不是 JSON", "仍不是 JSON"]),
      llmStreamer: contentStreamer(),
    });

    const run = getRun(db, started.value.run.id)!;
    // T7：已配置 LLM 但规划持续失败属于降级完成，不得显示为正常成功。
    expect(run.status).toBe("degraded");
    expect(run.planSource).toBe("fallback");
    expect(run.planError).toContain("Macro 规划失败");
    const tasks = listRunTasks(db, run.id);
    expect(tasks).toHaveLength(4);
    errorSpy.mockRestore();
  });
});

describe("direct Macro answers", () => {
  it("answers date/time questions without creating tasks", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "今天几号");
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const run = getRun(db, started.value.run.id)!;
    expect(run.status).toBe("done");
    expect(run.planSource).toBe("direct");
    expect(listRunTasks(db, run.id)).toHaveLength(0);

    const page = listRecentMessages(db, conversation.id, { limit: 10 });
    expect(page.items).toHaveLength(2);
    expect(page.items[0].senderType).toBe("user");
    expect(page.items.at(-1)?.senderKey).toBe("macro");
    expect(page.items.at(-1)?.contentMd).toContain(String(new Date().getFullYear()));
    expect(page.items.at(-1)?.contentMd).toContain("月");
  });
});

describe("run context snapshot", () => {
  it("persists the budgeted context, warnings, and full reference text", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const other = createConversation(db, {});
    if (!other.ok) throw new Error("other conversation failed");

    const attachmentText = `${"附件正文".repeat(750)}TAIL_MARKER`;
    const saved = saveAttachment(db, {
      name: "长附件.txt",
      mime: "text/plain",
      buffer: Buffer.from(attachmentText),
      conversationId: conversation.id,
    });
    if (!saved.ok) throw new Error("attachment failed");

    const started = startRunForConversation(db, conversation.id, "@Mark 请阅读附件并总结", {
      attachmentIds: [saved.attachment.id],
      contextRefIds: [other.conversation.id],
    });
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.context).not.toBeNull();
    expect(detail.context?.version).toBe(1);
    expect(detail.context?.source).toBe("message_snapshot");
    expect(detail.context?.budgetChars).toBe(12_000);
    expect(detail.context?.usedChars).toBeGreaterThan(1_500);
    expect(detail.context?.sections.map((section) => section.kind)).toEqual([
      "explicit_refs",
      "attachments",
    ]);
    expect(detail.context?.warnings.some((warning) => warning.code === "ref_empty")).toBe(
      true,
    );
    expect(detail.context?.sections[0].preview.length).toBeLessThanOrEqual(160);

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    const markMessage = page.items.find((message) => message.senderKey === "mark");
    expect(markMessage?.contentMd).toContain("TAIL_MARKER");
  });
});

function addContextAgentMessage(
  db: ReturnType<typeof createDatabase>,
  conversationId: string,
  content: string,
  thinking = "SECRET_THINKING",
) {
  const id = `msg_ctx_agent_${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO message
      (id, conversation_id, sender_type, sender_key, content_md, thinking_md, run_id, created_at)
     VALUES (?, ?, 'agent', 'mark', ?, ?, NULL, ?)`,
  ).run(id, conversationId, content, thinking, "2026-12-10T08:00:00.000Z");
  return id;
}

describe("context is shared by all Macro paths", () => {
  it("injects history and quote context into planner, worker and summary prompts", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    addUserMessage(db, conversation.id, "HISTORY_USER_MARKER 之前的需求");
    const quotedId = addContextAgentMessage(
      db,
      conversation.id,
      "QUOTE_MARKER 之前 Mark 的回答",
    );

    const plannerRequests: string[] = [];
    const planStreamer: LlmStreamer = {
      async stream(request) {
        plannerRequests.push(request.prompt);
        return {
          text: JSON.stringify({
            tasks: [
              {
                id: "t1",
                title: "基于上下文实现",
                goal: "实现",
                assignee: "mark",
                rationale: "由产品负责",
                instructions: "执行",
                acceptance_criteria: ["完成"],
                depends_on: [],
              },
            ],
          }),
          thinking: "",
          cancelled: false,
        };
      },
    };
    const executionPrompts: string[] = [];
    const llmStreamer: LlmStreamer = {
      async stream(request, hooks) {
        executionPrompts.push(request.prompt);
        hooks.onThinking?.("执行思考");
        hooks.onDelta?.("## 上下文输出\n\n正文");
        return { text: "## 上下文输出\n\n正文", thinking: "执行思考", cancelled: false };
      },
    };

    const started = startRunForConversation(
      db,
      conversation.id,
      "请结合引用和上文继续推进",
      { replyToMessageId: quotedId },
    );
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      planStreamer,
      llmStreamer,
    });

    expect(plannerRequests).toHaveLength(1);
    for (const prompt of [...plannerRequests, ...executionPrompts]) {
      expect(prompt).toContain("HISTORY_USER_MARKER");
      expect(prompt).toContain("QUOTE_MARKER");
      expect(prompt).not.toContain("SECRET_THINKING");
    }
    // planner + 1 worker + Macro summary
    expect(executionPrompts.length).toBeGreaterThanOrEqual(2);

    const detail = getRunDetail(db, started.value.run.id)!;
    const kinds = detail.context?.sections.map((section) => section.kind) ?? [];
    expect(kinds).toContain("quote");
    expect(kinds).toContain("history");
    expect(detail.context?.warnings.some((warning) => warning.code === "history_deduped")).toBe(
      true,
    );
  });

  it("feeds the unified context into the offline worker fallback", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    addUserMessage(db, conversation.id, "OFFLINE_HISTORY_MARKER");
    const quotedId = addContextAgentMessage(db, conversation.id, "OFFLINE_QUOTE_MARKER");
    const started = startRunForConversation(db, conversation.id, "@Mark 基于上文继续", {
      replyToMessageId: quotedId,
    });
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    const mark = page.items.filter((message) => message.senderKey === "mark").at(-1);
    expect(mark?.contentMd).toContain("OFFLINE_HISTORY_MARKER");
    expect(mark?.contentMd).toContain("OFFLINE_QUOTE_MARKER");
    expect(mark?.contentMd).not.toContain("SECRET_THINKING");
    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.context?.sections.map((section) => section.kind)).toEqual([
      "quote",
      "history",
    ]);
  });

  it("injects context into Macro direct-answer prompts", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    addUserMessage(db, conversation.id, "HISTORY_ANSWER_MARKER");
    const quotedId = addContextAgentMessage(db, conversation.id, "QUOTE_ANSWER_MARKER");
    const prompts: string[] = [];
    const streamer: LlmStreamer = {
      async stream(request) {
        prompts.push(request.prompt);
        return { text: "现在是 10:00。", thinking: "", cancelled: false };
      },
    };

    const started = startRunForConversation(db, conversation.id, "现在几点", {
      replyToMessageId: quotedId,
    });
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      llmStreamer: streamer,
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("HISTORY_ANSWER_MARKER");
    expect(prompts[0]).toContain("QUOTE_ANSWER_MARKER");
  });
});

describe("retry and trigger context", () => {
  it("records trigger_message_id for normal runs", () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "@Mark 简单处理");
    if (!started.ok) throw new Error("start failed");
    expect(started.value.run.triggerMessageId).toBe(started.value.messageId);
    expect(getRun(db, started.value.run.id)?.triggerMessageId).toBe(
      started.value.messageId,
    );
  });

  it("copies trigger_message_id and reuses the original snapshot on retry", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const ref = createConversation(db, {});
    if (!ref.ok) throw new Error("ref failed");
    addUserMessage(db, ref.conversation.id, "ORIGINAL_REF_MARKER 原始引用");

    const started = startRunForConversation(db, conversation.id, "@Mark 基于引用总结", {
      contextRefIds: [ref.conversation.id],
    });
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });
    const original = getRun(db, started.value.run.id)!;
    const originalBundle = loadRunContextBundle(db, original.id)!;
    expect(originalBundle.renderedText).toContain("ORIGINAL_REF_MARKER");

    // 引用源在重试前发生变化，快照复用时不应被重新读取。
    addUserMessage(db, ref.conversation.id, "CHANGED_REF_MARKER 新增内容");
    const retried = createRun(db, conversation.id, original.userInput, {
      triggerType: "user",
      mode: original.mode,
      triggerMessageId: original.triggerMessageId,
    });
    await executeRun(db, retried.id, {
      chunkDelayMs: 0,
      reuseContextFromRunId: original.id,
    });

    expect(getRun(db, retried.id)?.triggerMessageId).toBe(original.triggerMessageId);
    const retriedBundle = loadRunContextBundle(db, retried.id)!;
    expect(retriedBundle.renderedText).toBe(originalBundle.renderedText);
    expect(retriedBundle.renderedText).toContain("ORIGINAL_REF_MARKER");
    expect(retriedBundle.renderedText).not.toContain("CHANGED_REF_MARKER");
    const retryDetail = getRunDetail(db, retried.id)!;
    expect(retryDetail.context?.source).toBe("message_snapshot");
    const ready = listRunEvents(db, retried.id).find((event) => event.type === "context.ready");
    expect(ready?.payload.reusedFrom).toBe(original.triggerMessageId);
  });

  it("rebuilds and saves a snapshot when the original run has none", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "@Mark 重新构建上下文");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });
    const original = getRun(db, started.value.run.id)!;
    db.prepare("DELETE FROM run_context WHERE run_id = ?").run(original.id);
    db.prepare("DELETE FROM message_context_snapshot WHERE message_id = ?").run(
      original.triggerMessageId,
    );

    const retried = createRun(db, conversation.id, original.userInput, {
      triggerType: "user",
      mode: original.mode,
      triggerMessageId: original.triggerMessageId,
    });
    await executeRun(db, retried.id, {
      chunkDelayMs: 0,
      reuseContextFromRunId: original.id,
    });

    expect(loadRunContextBundle(db, original.id)).toBeNull();
    const rebuilt = getRunDetail(db, retried.id)!.context;
    expect(rebuilt).not.toBeNull();
    expect(rebuilt?.source).toBe("live");
    expect(rebuilt?.sourceMessageId).toBe(original.triggerMessageId);
    expect(getRun(db, retried.id)?.triggerMessageId).toBe(original.triggerMessageId);
  });

  it("fixes the context at send time for normal runs", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const ref = createConversation(db, {});
    if (!ref.ok) throw new Error("ref failed");
    addUserMessage(db, ref.conversation.id, "SEND_SNAPSHOT_MARKER");

    const started = startRunForConversation(db, conversation.id, "@Mark 基于发送时上下文", {
      contextRefIds: [ref.conversation.id],
    });
    if (!started.ok) throw new Error("start failed");
    // 发送后引用源发生变化，快照不应重新读取。
    addUserMessage(db, ref.conversation.id, "AFTER_SEND_MARKER");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });
    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.context?.source).toBe("message_snapshot");
    expect(detail.context?.text).toContain("SEND_SNAPSHOT_MARKER");
    expect(detail.context?.text).not.toContain("AFTER_SEND_MARKER");
    expect(loadMessageContextBundle(db, started.value.messageId)?.renderedText).toBe(
      detail.context?.text,
    );
  });

  it("marks live rebuild when an old message has no send-time snapshot", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "@Mark 旧消息上下文");
    if (!started.ok) throw new Error("start failed");
    db.prepare("DELETE FROM message_context_snapshot WHERE message_id = ?").run(
      started.value.messageId,
    );

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });
    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.context?.source).toBe("live");
    expect(detail.context?.sourceMessageId).toBe(started.value.messageId);
  });

  it("applies a manual priority to the send-time snapshot and run", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const ref = createConversation(db, {});
    if (!ref.ok) throw new Error("ref failed");
    addUserMessage(db, ref.conversation.id, "PRIORITY_REF");
    const attachment = saveAttachment(db, {
      name: "priority.txt",
      mime: "text/plain",
      buffer: Buffer.from("PRIORITY_ATTACHMENT"),
      conversationId: conversation.id,
    });
    if (!attachment.ok) throw new Error("attachment failed");

    const started = startRunForConversation(db, conversation.id, "@Mark 调整优先级", {
      attachmentIds: [attachment.attachment.id],
      contextRefIds: [ref.conversation.id],
      contextPriority: ["attachments", "explicit_refs"],
    });
    if (!started.ok) throw new Error("start failed");
    const snapshot = loadMessageContextBundle(db, started.value.messageId)!;
    expect(snapshot.policy.priority[0]).toBe("attachments");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });
    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.context?.source).toBe("message_snapshot");
    expect(detail.context?.sections.map((section) => section.kind)).toEqual([
      "attachments",
      "explicit_refs",
    ]);
  });

  it("falls back to the original run snapshot when the send-time snapshot is gone", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(db, conversation.id, "@Mark 重试回退快照");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });
    const original = getRun(db, started.value.run.id)!;
    db.prepare("DELETE FROM message_context_snapshot WHERE message_id = ?").run(
      original.triggerMessageId,
    );

    const retried = createRun(db, conversation.id, original.userInput, {
      triggerType: "user",
      mode: original.mode,
      triggerMessageId: original.triggerMessageId,
    });
    await executeRun(db, retried.id, {
      chunkDelayMs: 0,
      reuseContextFromRunId: original.id,
    });

    const retryDetail = getRunDetail(db, retried.id)!;
    expect(retryDetail.context?.source).toBe("run_snapshot");
    expect(loadRunContextBundle(db, retried.id)?.renderedText).toBe(
      loadRunContextBundle(db, original.id)?.renderedText,
    );
  });

  it("keeps scheduled runs context-free with an explicit warning", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const run = createRun(db, conversation.id, "定时任务输入", {
      triggerType: "schedule",
    });
    await executeRun(db, run.id, { chunkDelayMs: 0 });

    const detail = getRunDetail(db, run.id)!;
    expect(detail.triggerMessageId).toBeNull();
    expect(detail.context?.sections).toEqual([]);
    expect(detail.context?.usedChars).toBe(0);
    expect(detail.context?.warnings[0]).toMatchObject({
      code: "scheduled_run_no_context",
      severity: "warning",
    });
  });
});

describe("recoverable serial execution", () => {
  it("records one correlated attempt per task with idempotency keys and checkpoints", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
    );
    if (!started.ok) throw new Error("start failed");

    await executeRun(db, started.value.run.id, { chunkDelayMs: 0 });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    expect(detail.attempts).toHaveLength(detail.tasks.length);
    for (const task of detail.tasks) {
      const attempts = detail.attempts.filter((attempt) => attempt.taskId === task.id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ status: "succeeded", attemptNo: 1 });
      expect(attempts[0].idempotencyKey).toBe(`${detail.id}:${task.id}:1`);
      expect(attempts[0].fencingToken).toBe(1);
    }

    const taskEvents = detail.events.filter((event) => event.taskId);
    expect(taskEvents.length).toBeGreaterThan(0);
    for (const event of taskEvents) {
      expect(event.attemptId).toBeTruthy();
      expect(event.correlationId).toBe(`${detail.id}:${event.taskId}`);
    }

    const checkpointKinds = detail.checkpoints.map((checkpoint) => checkpoint.kind);
    expect(checkpointKinds).toContain("plan_created");
    expect(checkpointKinds.filter((kind) => kind === "task_completed")).toHaveLength(
      detail.tasks.length,
    );
  });

  it("resumes at the last task boundary without re-running finished tasks", async () => {
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    const started = startRunForConversation(
      db,
      conversation.id,
      "帮我做一份登录页改版方案，覆盖桌面端与移动端，并补充错误状态与可访问性说明",
    );
    if (!started.ok) throw new Error("start failed");
    const runId = started.value.run.id;

    await expect(
      executeRun(db, runId, { chunkDelayMs: 0, interruptAfterTask: 1 }),
    ).rejects.toThrow("simulated process exit");

    const interrupted = getRunDetail(db, runId)!;
    expect(interrupted.status).toBe("running");
    expect(interrupted.tasks[0].status).toBe("done");
    expect(interrupted.tasks[1]?.status).toBe("todo");
    expect(interrupted.attempts.filter((attempt) => attempt.taskId === interrupted.tasks[0].id))
      .toHaveLength(1);

    await executeRun(db, runId, { chunkDelayMs: 0 });

    const resumed = getRunDetail(db, runId)!;
    expect(resumed.status).toBe("done");
    expect(resumed.tasks.every((task) => task.status === "done")).toBe(true);
    expect(resumed.attempts).toHaveLength(resumed.tasks.length);
    // 已完成任务不会被重新领取 Attempt。
    expect(resumed.attempts.filter((attempt) => attempt.taskId === resumed.tasks[0].id))
      .toHaveLength(1);
    expect(resumed.events.filter((event) => event.type === "plan.created")).toHaveLength(1);
    expect(resumed.events.some((event) => event.type === "run.resumed")).toBe(true);

    const page = listRecentMessages(db, conversation.id, { limit: 20 });
    expect(page.items).toHaveLength(resumed.tasks.length + 2);
  });

  it("retries transient model failures and keeps each attempt auditable", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });

    let calls = 0;
    const streamer: LlmStreamer = {
      async stream(_request, hooks) {
        calls += 1;
        if (calls === 1) throw new LlmRequestError("rate", { status: 429 });
        hooks.onDelta?.("## 输出\n\n正文");
        return { text: "## 输出\n\n正文", thinking: "", cancelled: false };
      },
    };

    const started = startRunForConversation(db, conversation.id, "@Mark 请总结");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      llmStreamer: streamer,
      retryPolicy: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0, jitter: false },
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("done");
    const attempts = detail.attempts.filter(
      (attempt) => attempt.taskId === detail.tasks[0].id,
    );
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      status: "failed",
      attemptNo: 1,
      errorClass: "transient",
    });
    expect(attempts[1]).toMatchObject({ status: "succeeded", attemptNo: 2 });

    const retryEvent = detail.events.find((event) => event.type === "attempt.failed");
    expect(retryEvent?.payload).toMatchObject({ retrying: true, error_class: "transient" });
    expect(detail.events.some((event) => event.type === "task.failed")).toBe(false);
    expect(detail.tasks[0].outputMd).toBe("## 输出\n\n正文");
    errorSpy.mockRestore();
  });

  it("fails the task with a stable error class when retries are exhausted", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = createDatabase(":memory:");
    const { conversation } = setup(db);
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });

    const streamer: LlmStreamer = {
      async stream() {
        throw new LlmRequestError("rate", { status: 429 });
      },
    };

    const started = startRunForConversation(db, conversation.id, "@Mark 请总结");
    if (!started.ok) throw new Error("start failed");
    await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      llmStreamer: streamer,
      retryPolicy: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0, jitter: false },
    });

    const detail = getRunDetail(db, started.value.run.id)!;
    expect(detail.status).toBe("failed");
    expect(detail.tasks[0].status).toBe("failed");
    expect(detail.tasks[0].errorClass).toBe("transient");
    const attempts = detail.attempts.filter(
      (attempt) => attempt.taskId === detail.tasks[0].id,
    );
    expect(attempts).toHaveLength(2);
    expect(
      attempts.every(
        (attempt) => attempt.status === "failed" && attempt.errorClass === "transient",
      ),
    ).toBe(true);

    const failedEvent = detail.events.find((event) => event.type === "task.failed");
    expect(failedEvent?.payload).toMatchObject({
      error_class: "transient",
      code: "rate_limited",
    });
    const terminal = detail.events.at(-1)!;
    expect(terminal.type).toBe("run.failed");
    expect(terminal.payload.error_class).toBe("transient");
    errorSpy.mockRestore();
  });
});
