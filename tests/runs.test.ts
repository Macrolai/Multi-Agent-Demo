import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addUserMessage,
  createConversation,
  getConversation,
  listRecentMessages,
} from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { createProject } from "@/lib/projects";
import {
  executeRun,
  getLatestRunForConversation,
  getRun,
  listRunEvents,
  listRunTasks,
  requestStop,
  startRunForConversation,
} from "@/lib/runs";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => cleanupTempRoots());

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
