import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { verifyProjectFolder } from "@/lib/folders";

export interface ConversationSummary {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface MessageSummary {
  id: string;
  conversationId: string;
  senderType: "user" | "agent" | "system";
  senderKey: string | null;
  contentMd: string;
  runId: string | null;
  createdAt: string;
  attachments?: { id: string; name: string; size: number; kind: "text" | "image" }[];
  contextRefs?: { id: string; title: string }[];
}

interface ConversationRow {
  id: string;
  title: string;
  project_id: string | null;
  project_name: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
}

const CONVERSATION_SELECT = `
  SELECT c.*, p.name AS project_name,
    (SELECT COUNT(*) FROM message m WHERE m.conversation_id = c.id) AS message_count
  FROM conversation c
  LEFT JOIN project p ON p.id = c.project_id
`;

function toConversation(row: ConversationRow): ConversationSummary {
  return {
    id: row.id,
    title: row.title,
    projectId: row.project_id,
    projectName: row.project_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count ?? 0,
  };
}

export function listConversations(
  db: DB,
  options: { limit?: number; projectId?: string | null; excludeId?: string | null } = {},
): ConversationSummary[] {
  const { limit = 20, projectId, excludeId } = options;
  const where: string[] = [];
  const params: unknown[] = [];
  if (projectId !== undefined && projectId !== null) {
    where.push("c.project_id = ?");
    params.push(projectId);
  }
  if (excludeId) {
    where.push("c.id != ?");
    params.push(excludeId);
  }
  const rows = db
    .prepare(
      `${CONVERSATION_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY c.updated_at DESC LIMIT ?`,
    )
    .all(...params, Math.min(Math.max(limit, 1), 500)) as ConversationRow[];
  return rows.map(toConversation);
}

export function getConversation(db: DB, id: string): ConversationSummary | null {
  const row = db
    .prepare(`${CONVERSATION_SELECT} WHERE c.id = ?`)
    .get(id) as ConversationRow | undefined;
  return row ? toConversation(row) : null;
}

function folderUnavailable(db: DB, projectId: string): boolean {
  const row = db
    .prepare("SELECT folder_path, folder_marker_id, folder_status FROM project WHERE id = ?")
    .get(projectId) as
    | { folder_path: string; folder_marker_id: string; folder_status: string }
    | undefined;
  if (!row) return false;
  const status = verifyProjectFolder(row);
  if (status !== row.folder_status) {
    db.prepare("UPDATE project SET folder_status = ?, last_verified_at = ? WHERE id = ?").run(
      status,
      nowIso(),
      projectId,
    );
  }
  return status !== "ok";
}

export type ConversationResult =
  | { ok: true; conversation: ConversationSummary }
  | { ok: false; code: string; message: string; status: number };

export interface CreateConversationInput {
  project_id?: unknown;
  title?: unknown;
}

export function createConversation(
  db: DB,
  input: CreateConversationInput,
): ConversationResult {
  const projectId =
    input.project_id === undefined || input.project_id === null || input.project_id === ""
      ? null
      : String(input.project_id);
  if (projectId) {
    const project = db.prepare("SELECT id FROM project WHERE id = ?").get(projectId);
    if (!project) {
      return { ok: false, code: "project_not_found", message: "项目不存在", status: 404 };
    }
    if (folderUnavailable(db, projectId)) {
      return {
        ok: false,
        code: "folder_unavailable",
        message: "项目文件夹不可用，暂不能新建任务",
        status: 409,
      };
    }
  }

  if (input.title !== undefined && input.title !== null && typeof input.title !== "string") {
    return { ok: false, code: "invalid_title", message: "任务标题格式不正确", status: 400 };
  }
  const title = (typeof input.title === "string" ? input.title.trim() : "") || "新任务";
  if (Array.from(title).length > 40) {
    return { ok: false, code: "invalid_title", message: "任务标题不能超过 40 个字符", status: 400 };
  }

  const now = nowIso();
  const id = `conv_${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO conversation (id, title, project_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, title, projectId, now, now);

  return { ok: true, conversation: getConversation(db, id)! };
}

export type AddMessageResult =
  | { ok: true; message: MessageSummary; conversation: ConversationSummary }
  | { ok: false; code: string; message: string; status: number };

export function addUserMessage(
  db: DB,
  conversationId: string,
  content: unknown,
): AddMessageResult {
  const conversation = getConversation(db, conversationId);
  if (!conversation) {
    return { ok: false, code: "conversation_not_found", message: "任务不存在", status: 404 };
  }
  const text = typeof content === "string" ? content.trim() : "";
  if (!text) {
    return { ok: false, code: "empty_message", message: "消息内容不能为空", status: 400 };
  }
  if (conversation.projectId && folderUnavailable(db, conversation.projectId)) {
    return {
      ok: false,
      code: "folder_unavailable",
      message: "项目文件夹不可用，暂时不能发送",
      status: 409,
    };
  }

  const now = nowIso();
  const id = `msg_${crypto.randomUUID()}`;
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO message (id, conversation_id, sender_type, sender_key, content_md, run_id, created_at)
       VALUES (?, ?, 'user', NULL, ?, NULL, ?)`,
    ).run(id, conversationId, text, now);
    const nextTitle =
      conversation.title === "新任务" && conversation.messageCount === 0
        ? Array.from(text).slice(0, 20).join("")
        : conversation.title;
    db.prepare("UPDATE conversation SET title = ?, updated_at = ? WHERE id = ?").run(
      nextTitle,
      now,
      conversationId,
    );
  });
  tx();

  return {
    ok: true,
    message: {
      id,
      conversationId,
      senderType: "user",
      senderKey: null,
      contentMd: text,
      runId: null,
      createdAt: now,
    },
    conversation: getConversation(db, conversationId)!,
  };
}

interface MessageRow {
  id: string;
  conversation_id: string;
  sender_type: "user" | "agent" | "system";
  sender_key: string | null;
  content_md: string;
  run_id: string | null;
  created_at: string;
}

export function listMessages(db: DB, conversationId: string, limit = 100): MessageSummary[] {
  const rows = db
    .prepare(
      `SELECT * FROM message WHERE conversation_id = ?
       ORDER BY created_at ASC, rowid ASC LIMIT ?`,
    )
    .all(conversationId, Math.min(Math.max(limit, 1), 500)) as MessageRow[];
  return rows.map((row) => ({
    id: row.id,
    conversationId: row.conversation_id,
    senderType: row.sender_type,
    senderKey: row.sender_key,
    contentMd: row.content_md,
    runId: row.run_id,
    createdAt: row.created_at,
  }));
}

export interface MessagePage {
  items: MessageSummary[];
  hasMore: boolean;
  totalBefore: number;
}

/** Latest page of messages (plan §4.5), newest first internally but returned ascending. */
export function listRecentMessages(
  db: DB,
  conversationId: string,
  options: { limit?: number; before?: string | null } = {},
): MessagePage {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 100);
  let cursor: number | null = null;
  if (options.before) {
    const row = db
      .prepare("SELECT rowid AS rid FROM message WHERE id = ? AND conversation_id = ?")
      .get(options.before, conversationId) as { rid: number } | undefined;
    if (!row) return { items: [], hasMore: false, totalBefore: 0 };
    cursor = row.rid;
  }

  const rows = db
    .prepare(
      `SELECT rowid AS rid, * FROM message
       WHERE conversation_id = ? AND (? IS NULL OR rowid < ?)
       ORDER BY rowid DESC LIMIT ?`,
    )
    .all(conversationId, cursor, cursor, limit + 1) as (MessageRow & { rid: number })[];

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).reverse();
  const oldestRowId = page.length > 0 ? page[0].rid : null;
  let totalBefore = 0;
  if (oldestRowId !== null) {
    const count = db
      .prepare(
        "SELECT COUNT(*) AS count FROM message WHERE conversation_id = ? AND rowid < ?",
      )
      .get(conversationId, oldestRowId) as { count: number };
    totalBefore = count.count;
  }

  return {
    items: page.map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      senderType: row.sender_type,
      senderKey: row.sender_key,
      contentMd: row.content_md,
      runId: row.run_id,
      createdAt: row.created_at,
    })),
    hasMore,
    totalBefore,
  };
}

export type ConversationMutation =
  | { ok: true; conversation: ConversationSummary }
  | { ok: false; code: string; message: string; status: number };

export function updateConversationTitle(
  db: DB,
  id: string,
  title: string | undefined,
): ConversationMutation {
  const conversation = getConversation(db, id);
  if (!conversation) {
    return { ok: false, code: "conversation_not_found", message: "任务不存在", status: 404 };
  }
  if (title === undefined) return { ok: true, conversation };
  const trimmed = title.trim();
  if (!trimmed || Array.from(trimmed).length > 40) {
    return { ok: false, code: "invalid_title", message: "任务标题需为 1–40 个字符", status: 400 };
  }
  db.prepare("UPDATE conversation SET title = ?, updated_at = ? WHERE id = ?").run(
    trimmed,
    nowIso(),
    id,
  );
  return { ok: true, conversation: getConversation(db, id)! };
}

export function deleteConversation(
  db: DB,
  id: string,
): { ok: true } | { ok: false; code: string; message: string; status: number } {
  if (!getConversation(db, id)) {
    return { ok: false, code: "conversation_not_found", message: "任务不存在", status: 404 };
  }
  db.prepare("DELETE FROM conversation WHERE id = ?").run(id);
  return { ok: true };
}
