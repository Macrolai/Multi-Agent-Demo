import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_CONTEXT_REFS = 10;
export const MAX_TEXT_CHARS = 50_000;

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
  input: {
    attachmentIds?: unknown;
    contextRefIds?: unknown;
    contextRefMessageIds?: unknown;
  },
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

  const rawRefIds = Array.isArray(input.contextRefIds)
    ? input.contextRefIds.filter((value): value is string => typeof value === "string")
    : [];
  const refIds = rawRefIds.slice(0, 3);
  if (rawRefIds.length > 3) {
    warnings.push("最多关联 3 个任务，已忽略其余引用");
  }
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

  const rawMessageRefIds = Array.isArray(input.contextRefMessageIds)
    ? input.contextRefMessageIds.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  const messageRefIds = rawMessageRefIds.slice(0, MAX_MESSAGE_CONTEXT_REFS);
  if (rawMessageRefIds.length > MAX_MESSAGE_CONTEXT_REFS) {
    warnings.push(`最多关联 ${MAX_MESSAGE_CONTEXT_REFS} 条消息，已忽略其余引用`);
  }
  const seenMessages = new Set<string>();
  for (const refMessageId of messageRefIds) {
    if (refMessageId === messageId) {
      warnings.push("不能引用当前消息本身");
      continue;
    }
    if (seenMessages.has(refMessageId)) {
      warnings.push("重复的消息引用已忽略");
      continue;
    }
    seenMessages.add(refMessageId);
    const exists = db.prepare("SELECT 1 FROM message WHERE id = ?").get(refMessageId);
    if (!exists) {
      warnings.push("引用的消息已被删除，已忽略");
      continue;
    }
    db.prepare(
      "INSERT OR IGNORE INTO message_context_ref_message (message_id, ref_message_id) VALUES (?, ?)",
    ).run(messageId, refMessageId);
  }

  return { warnings };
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

export function listMessageContextMessageRefs(
  db: DB,
  messageIds: string[],
): Map<string, { id: string; title: string }[]> {
  const result = new Map<string, { id: string; title: string }[]>();
  if (messageIds.length === 0) return result;
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT mcr.message_id, m.id, m.content_md, c.title AS conversation_title
       FROM message_context_ref_message mcr
       JOIN message m ON m.id = mcr.ref_message_id
       LEFT JOIN conversation c ON c.id = m.conversation_id
       WHERE mcr.message_id IN (${placeholders})`,
    )
    .all(...messageIds) as {
    message_id: string;
    id: string;
    content_md: string;
    conversation_title: string | null;
  }[];
  for (const row of rows) {
    const list = result.get(row.message_id) ?? [];
    list.push({
      id: row.id,
      title: `消息 · ${row.conversation_title ?? "任务"}：${row.content_md.replace(/\s+/g, " ").trim().slice(0, 36)}`,
    });
    result.set(row.message_id, list);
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

export { buildRunContext, MAX_CONTEXT_CHARS, MAX_INJECT_CHARS } from "@/lib/context";
export type { RunContext } from "@/lib/context";
