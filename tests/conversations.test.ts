import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addUserMessage,
  createConversation,
  getConversation,
  listConversations,
  listMessages,
  listRecentMessages,
} from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { createProject } from "@/lib/projects";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

afterEach(() => cleanupTempRoots());

function setupProject(db: ReturnType<typeof createDatabase>) {
  const root = makeTempRoot();
  const folder = path.join(root, "project");
  fs.mkdirSync(folder);
  const result = createProject(
    db,
    { name: "演示项目", folder_path: folder },
    { allowedRoots: [root] },
  );
  if (!result.ok) throw new Error("project setup failed");
  return result.project;
}

describe("conversations", () => {
  it("creates a normal task with the default title", () => {
    const db = createDatabase(":memory:");
    const result = createConversation(db, {});

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.conversation.title).toBe("新任务");
    expect(result.conversation.projectId).toBeNull();
  });

  it("keeps the project a task was created in", () => {
    const db = createDatabase(":memory:");
    const project = setupProject(db);
    const result = createConversation(db, { project_id: project.id });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.conversation.projectId).toBe(project.id);
    expect(result.conversation.projectName).toBe("演示项目");
  });

  it("rejects a task in a project that does not exist", () => {
    const db = createDatabase(":memory:");
    const result = createConversation(db, { project_id: "prj_missing" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("project_not_found");
    expect(result.status).toBe(404);
  });

  it("names a task after its first message and keeps the title afterwards", () => {
    const db = createDatabase(":memory:");
    const created = createConversation(db, {});
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    addUserMessage(db, created.conversation.id, "帮我做一份登录页改版方案，包含桌面端与移动端");
    let conversation = getConversation(db, created.conversation.id)!;
    expect(conversation.title).toBe("帮我做一份登录页改版方案，包含桌面端与移动端".slice(0, 20));
    expect(conversation.messageCount).toBe(1);

    addUserMessage(db, created.conversation.id, "再补一份错误态说明");
    conversation = getConversation(db, created.conversation.id)!;
    expect(conversation.title).toBe("帮我做一份登录页改版方案，包含桌面端与移动端".slice(0, 20));
    expect(conversation.messageCount).toBe(2);
  });

  it("rejects an empty message", () => {
    const db = createDatabase(":memory:");
    const created = createConversation(db, {});
    if (!created.ok) throw new Error("create failed");

    const result = addUserMessage(db, created.conversation.id, "   ");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("empty_message");
  });

  it("lists messages in chronological order", () => {
    const db = createDatabase(":memory:");
    const created = createConversation(db, {});
    if (!created.ok) throw new Error("create failed");

    addUserMessage(db, created.conversation.id, "第一条");
    addUserMessage(db, created.conversation.id, "第二条");

    expect(listMessages(db, created.conversation.id).map((message) => message.contentMd)).toEqual([
      "第一条",
      "第二条",
    ]);
  });

  it("filters the recent task switcher by project and excludes the current task", () => {
    const db = createDatabase(":memory:");
    const project = setupProject(db);
    const projectTask = createConversation(db, { project_id: project.id });
    const normalTask = createConversation(db, {});
    if (!projectTask.ok || !normalTask.ok) throw new Error("create failed");

    const projectOnly = listConversations(db, { projectId: project.id });
    expect(projectOnly.map((item) => item.id)).toEqual([projectTask.conversation.id]);

    const others = listConversations(db, { excludeId: projectTask.conversation.id });
    expect(others.map((item) => item.id)).toEqual([normalTask.conversation.id]);
  });

  it("lists only project-less conversations for the chat menu", () => {
    const db = createDatabase(":memory:");
    const project = setupProject(db);
    const projectTask = createConversation(db, { project_id: project.id, title: "项目任务" });
    const chat = createConversation(db, { title: "普通聊天" });
    if (!projectTask.ok || !chat.ok) throw new Error("create failed");

    const standalone = listConversations(db, { standalone: true });
    expect(standalone.map((item) => item.id)).toEqual([chat.conversation.id]);
    expect(standalone[0].projectId).toBeNull();
  });
});

describe("folder availability guard", () => {
  it("blocks sending and creating tasks when the project folder is unavailable", () => {
    const db = createDatabase(":memory:");
    const project = setupProject(db);
    const created = createConversation(db, { project_id: project.id });
    if (!created.ok) throw new Error("create failed");

    fs.rmSync(project.folderPath, { recursive: true, force: true });

    const send = addUserMessage(db, created.conversation.id, "还能发送吗");
    expect(send.ok).toBe(false);
    if (send.ok) return;
    expect(send.code).toBe("folder_unavailable");
    expect(send.status).toBe(409);
    expect(getConversation(db, created.conversation.id)!.messageCount).toBe(0);

    const another = createConversation(db, { project_id: project.id });
    expect(another.ok).toBe(false);
    if (another.ok) return;
    expect(another.code).toBe("folder_unavailable");
  });
});

describe("message reply references", () => {
  it("stores a reply reference and returns the quoted message", () => {
    const db = createDatabase(":memory:");
    const conversation = createConversation(db, {});
    if (!conversation.ok) throw new Error("create failed");
    const first = addUserMessage(db, conversation.conversation.id, "原始消息");
    if (!first.ok) throw new Error("first failed");

    const reply = addUserMessage(db, conversation.conversation.id, "回复内容", {
      replyToMessageId: first.message.id,
    });
    expect(reply.ok).toBe(true);
    if (!reply.ok) return;
    expect(reply.message.replyToMessageId).toBe(first.message.id);
    expect(reply.message.replyTo).toMatchObject({
      id: first.message.id,
      senderType: "user",
      contentMd: "原始消息",
    });

    const page = listRecentMessages(db, conversation.conversation.id, { limit: 10 });
    expect(page.items.at(-1)?.replyToMessageId).toBe(first.message.id);
    expect(page.items.at(-1)?.replyTo?.contentMd).toBe("原始消息");
  });

  it("rejects missing and cross-conversation reply targets", () => {
    const db = createDatabase(":memory:");
    const a = createConversation(db, {});
    const b = createConversation(db, {});
    if (!a.ok || !b.ok) throw new Error("create failed");
    const first = addUserMessage(db, a.conversation.id, "A 的消息");
    if (!first.ok) throw new Error("first failed");

    expect(
      addUserMessage(db, a.conversation.id, "引用不存在", {
        replyToMessageId: "msg_missing",
      }),
    ).toMatchObject({ ok: false, code: "reply_target_not_found" });

    expect(
      addUserMessage(db, b.conversation.id, "跨会话引用", {
        replyToMessageId: first.message.id,
      }),
    ).toMatchObject({ ok: false, code: "reply_target_cross_conversation" });
  });
});
