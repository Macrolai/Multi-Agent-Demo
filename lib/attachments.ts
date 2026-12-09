import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_CHARS = 50_000;
export const MAX_INJECT_CHARS = 20_000;
export const MAX_CONTEXT_CHARS = 6_000;

const TEXT_EXTENSIONS = new Set(["md", "txt", "csv", "json", "log", "yaml", "yml", "html", "css", "ts", "tsx", "js", "jsx", "sql"]);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface AttachmentView {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: "text" | "image";
  status: string;
  truncated: boolean;
  createdAt: string;
}

interface AttachmentRow {
  id: string;
  project_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  name: string;
  mime: string;
  size: number;
  kind: "text" | "image";
  storage_key: string;
  content_text: string | null;
  status: string;
  created_at: string;
}

function toAttachment(row: AttachmentRow): AttachmentView {
  return {
    id: row.id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    kind: row.kind,
    status: row.status,
    truncated: (row.content_text?.length ?? 0) >= MAX_TEXT_CHARS,
    createdAt: row.created_at,
  };
}

export type SaveAttachmentResult =
  | { ok: true; attachment: AttachmentView }
  | { ok: false; code: string; message: string; status: number };

export function saveAttachment(
  db: DB,
  input: {
    name: string;
    mime: string;
    buffer: Buffer;
    projectId?: string | null;
    conversationId?: string | null;
  },
): SaveAttachmentResult {
  const name = input.name.trim() || "未命名文件";
  const mime = input.mime || "application/octet-stream";
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  const isImage = IMAGE_TYPES.has(mime);
  const isText =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    TEXT_EXTENSIONS.has(extension);

  if (!isImage && !isText) {
    return { ok: false, code: "unsupported_type", message: "仅支持文本类文件与图片", status: 415 };
  }
  if (input.buffer.byteLength > MAX_ATTACHMENT_BYTES) {
    return { ok: false, code: "file_too_large", message: "单个附件不能超过 5MB", status: 413 };
  }

  const uploadsDir = process.env.ATOMS_UPLOADS_DIR
    ? path.resolve(process.env.ATOMS_UPLOADS_DIR)
    : path.join(/* turbopackIgnore: true */ process.cwd(), "data", "uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });
  const id = `att_${randomUUID()}`;
  const fileName = `${id}${extension ? `.${extension}` : ""}`;
  const absolute = path.join(uploadsDir, fileName);
  const storageKey = path.posix.join("data", "uploads", fileName);

  try {
    fs.writeFileSync(absolute, input.buffer);
  } catch {
    return { ok: false, code: "storage_error", message: "附件保存失败", status: 500 };
  }

  const contentText = isText
    ? input.buffer.toString("utf8").slice(0, MAX_TEXT_CHARS)
    : null;
  db.prepare(
    `INSERT INTO attachment
      (id, project_id, conversation_id, message_id, name, mime, size, kind ?? , storage_key,
       content_text, status, created_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'ready', ?)`.replace("kind ?? ", "kind"),
  ).run(
    id,
    input.projectId ?? null,
    input.conversationId ?? null,
    name,
    mime,
    input.buffer.byteLength,
    isImage ? "image" : "text",
    storageKey,
    contentText,
    nowIso(),
  );

  return { ok: true, attachment: toAttachment(db.prepare("SELECT * FROM attachment WHERE id = ?").get(id) as AttachmentRow) };
}

export function getAttachment(db: DB, id: string): (AttachmentView & { conversationId: string | null }) | null {
  const row = db.prepare("SELECT * FROM attachment WHERE id = ?").get(id) as AttachmentRow | undefined;
  if (!row) return null;
  return { ...toAttachment(row), conversationId: row.conversation_id };
}

export function deleteAttachment(
  db: DB,
  id: string,
): { ok: true } | { ok: false; code: string; message: string; status: number } {
  const row = db.prepare("SELECT * FROM attachment WHERE id = ?").get(id) as AttachmentRow | undefined;
  if (!row) return { ok: false, code: "attachment_not_found", message: "附件不存在", status: 404 };
  const linked = db
    .prepare("SELECT 1 FROM message_attachment WHERE attachment_id = ?")
    .get(id);
  if (linked) {
    return { ok: false, code: "attachment_in_use", message: "已发送的附件不能单独删除", status: 400 };
  }
  db.prepare("DELETE FROM attachment WHERE id = ?").run(id);
  const absolute = path.isAbsolute(row.storage_key)
    ? row.storage_key
    : path.join(/* turbopackIgnore: true */ process.cwd(), row.storage_key);
  try {
    fs.unlinkSync(absolute);
  } catch {
    // best effort
  }
  return { ok: true };
}

/** Validate and link attachments/context refs to a user message (plan §11.4). */
export function linkMessageInputs(
  db: DB,
  messageId: string,
  conversationId: string,
  input: { attachmentIds?: unknown; contextRefIds?: unknown },
): { warnings: string[] } {
  const warnings: string[] = [];
  const attachmentIds = Array.isArray(input.attachmentIds)
    ? input.attachmentIds.filter((value): value is string => typeof value === "string").slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
    : [];
  if (attachmentIds.length > 0) {
    let total = 0;
    for (const id of attachmentIds) {
      const row = db.prepare("SELECT * FROM attachment WHERE id = ?").get(id) as AttachmentRow | undefined;
      if (!row || row.status !== "ready" || row.message_id) {
        warnings.push(`附件不存在或不可用：${id}`);
        continue;
      }
      if (row.size + total > MAX_TOTAL_ATTACHMENT_BYTES) {
        warnings.push("附件总大小超过 10MB，已忽略部分附件");
        break;
      }
      total += row.size;
      db.prepare("INSERT OR IGNORE INTO message_attachment (message_id, attachment_id) VALUES (?, ?)").run(
        messageId,
        id,
      );
      db.prepare("UPDATE attachment SET message_id = ?, conversation_id = COALESCE(conversation_id, ?) WHERE id = ?").run(
        messageId,
        conversationId,
        id,
      );
    }
  }

  const refIds = Array.isArray(input.contextRefIds)
    ? input.contextRefIds.filter((value): value is string => typeof value === "string").slice(0, 3)
    : [];
  for (const refId of refIds) {
    if (refId === conversationId) {
      warnings.push("不能引用当前任务本身");
      continue;
    }
    const exists = db.prepare("SELECT 1 FROM conversation WHERE id = ?").get(refId);
    if (!exists) {
      warnings.push("引用的任务已被删除，已忽略");
      continue;
    }
    db.prepare(
      "INSERT OR IGNORE INTO message_context_ref (message_id, ref_conversation_id) VALUES (?, ?)",
    ).run(messageId, refId);
  }

  return { warnings };
}

export interface RunContext {
  text: string;
  warnings: string[];
}

/** Build the attachment + referenced-conversation context injected into a Run. */
export function buildRunContext(db: DB, runId: string): RunContext {
  const message = db
    .prepare("SELECT id FROM message WHERE run_id = ? AND sender_type = 'user' ORDER BY rowid ASC LIMIT 1")
    .get(runId) as { id: string } | undefined;
  if (!message) return { text: "", warnings: [] };

  const warnings: string[] = [];
  const attachments = db
    .prepare(
      `SELECT a.* FROM attachment a
       JOIN message_attachment ma ON ma.attachment_id = a.id
       WHERE ma.message_id = ? ORDER BY a.created_at ASC`,
    )
    .all(message.id) as AttachmentRow[];

  const sections: string[] = [];
  let budget = MAX_INJECT_CHARS;
  for (const attachment of attachments) {
    if (attachment.kind === "image") {
      const line = `- 图片附件：${attachment.name}（${attachment.mime}，${attachment.size} B）`;
      if (line.length <= budget) {
        sections.push(line);
        budget -= line.length;
      }
      continue;
    }
    const text = attachment.content_text ?? "";
    const excerpt = text.slice(0, Math.min(4000, Math.max(0, budget)));
    const section = `### 附件：${attachment.name}\n${excerpt}${text.length > excerpt.length ? "\n（已截断）" : ""}`;
    if (section.length > budget) {
      warnings.push(`附件 ${attachment.name} 超出注入上限，已截断`);
    }
    sections.push(section.slice(0, Math.max(0, budget)));
    budget -= Math.min(section.length, budget);
    if (budget <= 0) {
      warnings.push("附件内容合计超过 20k 字符，已截断");
      break;
    }
  }

  const refs = db
    .prepare(
      `SELECT mcr.ref_conversation_id AS id, c.title
       FROM message_context_ref mcr
       LEFT JOIN conversation c ON c.id = mcr.ref_conversation_id
       WHERE mcr.message_id = ?`,
    )
    .all(message.id) as { id: string; title: string | null }[];

  let refBudget = MAX_CONTEXT_CHARS;
  for (const ref of refs) {
    if (!ref.title) {
      warnings.push("引用的任务已被删除，已忽略");
      continue;
    }
    if (refBudget <= 0) break;
    const messages = db
      .prepare(
        `SELECT sender_type, sender_key, content_md FROM message
         WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 10`,
      )
      .all(ref.id) as { sender_type: string; sender_key: string | null; content_md: string }[];
    const lines = messages
      .reverse()
      .map((item) => {
        const who = item.sender_type === "user" ? "用户" : item.sender_key ?? "Agent";
        return `${who}：${item.content_md.slice(0, 500)}`;
      })
      .join("\n");
    const section = `### 关联任务：${ref.title}\n${lines}`.slice(0, refBudget);
    sections.push(section);
    refBudget -= section.length;
  }

  return { text: sections.join("\n\n"), warnings };
}

export function listMessageAttachments(
  db: DB,
  messageIds: string[],
): Map<string, AttachmentView[]> {
  const result = new Map<string, AttachmentView[]>();
  if (messageIds.length === 0) return result;
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT a.*, ma.message_id AS linked_message_id FROM attachment a
       JOIN message_attachment ma ON ma.attachment_id = a.id
       WHERE ma.message_id IN (${placeholders}) ORDER BY a.created_at ASC`,
    )
    .all(...messageIds) as (AttachmentRow & { linked_message_id: string })[];
  for (const row of rows) {
    const list = result.get(row.linked_message_id) ?? [];
    list.push(toAttachment(row));
    result.set(row.linked_message_id, list);
  }
  return result;
}

export function listMessageContextRefs(
  db: DB,
  messageIds: string[],
): Map<string, { id: string; title: string }[]> {
  const result = new Map<string, { id: string; title: string }[]>();
  if (messageIds.length === 0) return result;
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT mcr.message_id, mcr.ref_conversation_id AS id, c.title
       FROM message_context_ref mcr
       LEFT JOIN conversation c ON c.id = mcr.ref_conversation_id
       WHERE mcr.message_id IN (${placeholders})`,
    )
    .all(...messageIds) as { message_id: string; id: string; title: string | null }[];
  for (const row of rows) {
    const list = result.get(row.message_id) ?? [];
    list.push({ id: row.id, title: row.title ?? "已删除的任务" });
    result.set(row.message_id, list);
  }
  return result;
}
