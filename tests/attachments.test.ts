import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRunContext,
  deleteAttachment,
  linkMessageInputs,
  listMessageContextMessageRefs,
  saveAttachment,
} from "@/lib/attachments";
import { addUserMessage, createConversation } from "@/lib/conversations";
import { createDatabase } from "@/lib/db";
import { createRun } from "@/lib/runs";
import { cleanupTempRoots } from "./helpers";

afterEach(() => cleanupTempRoots());

function dbWithConversation() {
  const db = createDatabase(":memory:");
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation setup failed");
  const other = createConversation(db, { title: "历史任务" });
  if (!other.ok) throw new Error("conversation setup failed");
  return { db, conversation: conversation.conversation, other: other.conversation };
}

describe("attachments", () => {
  it("stores text attachments and extracts their text", () => {
    const { db, conversation } = dbWithConversation();
    const result = saveAttachment(db, {
      name: "需求.md",
      mime: "text/markdown",
      buffer: Buffer.from("# 需求\n登录页改版"),
      conversationId: conversation.id,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment.kind).toBe("text");
    expect(result.attachment.size).toBeGreaterThan(0);
    const row = db.prepare("SELECT content_text FROM attachment WHERE id = ?").get(result.attachment.id) as {
      content_text: string;
    };
    expect(row.content_text).toContain("登录页改版");
  });

  it("stores images as metadata only", () => {
    const { db, conversation } = dbWithConversation();
    const result = saveAttachment(db, {
      name: "shot.png",
      mime: "image/png",
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      conversationId: conversation.id,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment.kind).toBe("image");
    const row = db.prepare("SELECT content_text FROM attachment WHERE id = ?").get(result.attachment.id) as {
      content_text: string | null;
    };
    expect(row.content_text).toBeNull();
  });

  it("rejects oversized and unsupported files", () => {
    const { db } = dbWithConversation();
    const tooLarge = saveAttachment(db, {
      name: "big.txt",
      mime: "text/plain",
      buffer: Buffer.alloc(5 * 1024 * 1024 + 1),
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.code).toBe("file_too_large");

    const binary = saveAttachment(db, {
      name: "app.exe",
      mime: "application/octet-stream",
      buffer: Buffer.from("MZ"),
    });
    expect(binary.ok).toBe(false);
    if (!binary.ok) expect(binary.code).toBe("unsupported_type");
  });

  it("deletes unattached files and blocks deleting sent attachments", () => {
    const { db, conversation } = dbWithConversation();
    const result = saveAttachment(db, {
      name: "note.txt",
      mime: "text/plain",
      buffer: Buffer.from("hello"),
      conversationId: conversation.id,
    });
    if (!result.ok) throw new Error("upload failed");

    const message = addUserMessage(db, conversation.id, "带附件");
    if (!message.ok) throw new Error("message failed");
    linkMessageInputs(db, message.message.id, conversation.id, {
      attachmentIds: [result.attachment.id],
    });

    const blocked = deleteAttachment(db, result.attachment.id);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("attachment_in_use");
  });
});

describe("run context", () => {
  it("injects attachment text and referenced conversation history", () => {
    const { db, conversation, other } = dbWithConversation();
    const attachment = saveAttachment(db, {
      name: "需求.md",
      mime: "text/markdown",
      buffer: Buffer.from("登录页需要覆盖桌面端与移动端"),
      conversationId: conversation.id,
    });
    if (!attachment.ok) throw new Error("upload failed");
    addUserMessage(db, other.id, "历史任务里的关键结论");
    const message = addUserMessage(db, conversation.id, "帮我做方案");
    if (!message.ok) throw new Error("message failed");

    const { warnings } = linkMessageInputs(db, message.message.id, conversation.id, {
      attachmentIds: [attachment.attachment.id],
      contextRefIds: [other.id, "conv_missing"],
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("已被删除");

    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_test", message.message.id);
    const context = buildRunContext(db, "run_test");
    expect(context.text).toContain("需求.md");
    expect(context.text).toContain("登录页需要覆盖桌面端与移动端");
    expect(context.text).toContain("历史任务");
    expect(context.text).toContain("历史任务里的关键结论");
  });

  it("describes images without injecting pixels", () => {
    const { db, conversation } = dbWithConversation();
    const attachment = saveAttachment(db, {
      name: "screen.png",
      mime: "image/png",
      buffer: Buffer.from([1, 2, 3]),
      conversationId: conversation.id,
    });
    if (!attachment.ok) throw new Error("upload failed");
    const message = addUserMessage(db, conversation.id, "看图");
    if (!message.ok) throw new Error("message failed");
    linkMessageInputs(db, message.message.id, conversation.id, {
      attachmentIds: [attachment.attachment.id],
    });
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_img", message.message.id);

    const context = buildRunContext(db, "run_img");
    expect(context.text).toContain("图片附件：screen.png");
    expect(context.text).toContain("image/png");
  });

  it("warns when more than three context conversations are requested", () => {
    const { db, conversation } = dbWithConversation();
    const others = Array.from({ length: 4 }, () => createConversation(db, {}));
    for (const item of others) {
      if (!item.ok) throw new Error("create failed");
    }
    const message = addUserMessage(db, conversation.id, "目标");
    if (!message.ok) throw new Error("message failed");

    const { warnings } = linkMessageInputs(db, message.message.id, conversation.id, {
      contextRefIds: others.map((item) => (item.ok ? item.conversation.id : "")),
    });
    expect(warnings.some((warning) => warning.includes("最多关联 3 个任务"))).toBe(true);
  });

  it("uses the run context when generating outputs", async () => {
    const { db, conversation, other } = dbWithConversation();
    const attachment = saveAttachment(db, {
      name: "要点.md",
      mime: "text/markdown",
      buffer: Buffer.from("必须包含错误态"),
      conversationId: conversation.id,
    });
    if (!attachment.ok) throw new Error("upload failed");
    const message = addUserMessage(db, conversation.id, "做方案");
    if (!message.ok) throw new Error("message failed");
    linkMessageInputs(db, message.message.id, conversation.id, {
      attachmentIds: [attachment.attachment.id],
      contextRefIds: [other.id],
    });
    const run = createRun(db, conversation.id, "做方案");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(run.id, message.message.id);

    const { executeRun } = await import("@/lib/runs");
    await executeRun(db, run.id, { chunkDelayMs: 0 });
    const output = db
      .prepare("SELECT content_md FROM message WHERE conversation_id = ? AND sender_key = 'mark'")
      .get(conversation.id) as { content_md: string };
    expect(output.content_md).toContain("参考资料");
    expect(output.content_md).toContain("必须包含错误态");
    expect(fs.existsSync(path.join(process.env.ATOMS_UPLOADS_DIR!, path.basename(
      (db.prepare("SELECT storage_key FROM attachment WHERE id = ?").get(attachment.attachment.id) as { storage_key: string }).storage_key,
    )))).toBe(true);
  });
});

describe("message-level context refs", () => {
  it("links valid message refs, dedupes and warns for missing/self", () => {
    const { db, conversation, other } = dbWithConversation();
    const refMessage = addUserMessage(db, other.id, "可引用消息");
    if (!refMessage.ok) throw new Error("ref failed");
    const message = addUserMessage(db, conversation.id, "当前消息");
    if (!message.ok) throw new Error("message failed");

    const first = linkMessageInputs(db, message.message.id, conversation.id, {
      contextRefMessageIds: [
        refMessage.message.id,
        refMessage.message.id,
        "msg_missing",
        message.message.id,
      ],
    });
    expect(first.warnings.some((warning) => warning.includes("重复"))).toBe(true);
    expect(first.warnings.some((warning) => warning.includes("已被删除"))).toBe(true);
    expect(first.warnings.some((warning) => warning.includes("当前消息"))).toBe(true);

    const rows = db
      .prepare(
        "SELECT ref_message_id FROM message_context_ref_message WHERE message_id = ?",
      )
      .all(message.message.id) as { ref_message_id: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].ref_message_id).toBe(refMessage.message.id);

    const display = listMessageContextMessageRefs(db, [message.message.id]);
    expect(display.get(message.message.id)?.[0].id).toBe(refMessage.message.id);
    expect(display.get(message.message.id)?.[0].title).toContain("可引用消息");
  });

  it("warns when more than ten message refs are supplied", () => {
    const { db, conversation, other } = dbWithConversation();
    const ids: string[] = [];
    for (let index = 0; index < 12; index += 1) {
      const ref = addUserMessage(db, other.id, `消息 ${index}`);
      if (!ref.ok) throw new Error("ref failed");
      ids.push(ref.message.id);
    }
    const message = addUserMessage(db, conversation.id, "当前消息");
    if (!message.ok) throw new Error("message failed");
    const { warnings } = linkMessageInputs(db, message.message.id, conversation.id, {
      contextRefMessageIds: ids,
    });
    expect(warnings.some((warning) => warning.includes("最多关联 10 条消息"))).toBe(true);
    const count = db
      .prepare(
        "SELECT COUNT(*) AS count FROM message_context_ref_message WHERE message_id = ?",
      )
      .get(message.message.id) as { count: number };
    expect(count.count).toBe(10);
  });
});
