import fs from "node:fs";
import path from "node:path";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { verifyProjectFolder } from "@/lib/folders";
import type { ArchiveFilter } from "@/lib/projects";
import type { RunStatus } from "@/lib/runs";

export interface ConversationSummary {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  archivedAt: string | null;
  /** 最近一次 Run 的真实状态，用于侧栏运行中指示。 */
  latestRunStatus: RunStatus | null;
}

export interface ReplyTargetSummary {
  id: string;
  senderType: "user" | "agent" | "system";
  senderKey: string | null;
  contentMd: string;
  createdAt: string;
}

export interface MessageSummary {
  id: string;
  conversationId: string;
  senderType: "user" | "agent" | "system";
  senderKey: string | null;
  contentMd: string;
  /** Agent 执行时的思考摘要，按消息持久化，刷新后仍可展开查看。 */
  thinkingMd: string | null;
  /** 引用回复的目标消息；发送时持久化，用于追溯引用关系。 */
  replyToMessageId?: string | null;
  replyTo?: ReplyTargetSummary | null;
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
  archived_at: string | null;
  latest_run_status: RunStatus | null;
}

const CONVERSATION_SELECT = `
  SELECT c.*, p.name AS project_name,
    (SELECT COUNT(*) FROM message m WHERE m.conversation_id = c.id) AS message_count,
    (SELECT r.status FROM run r WHERE r.conversation_id = c.id
      ORDER BY r.rowid DESC LIMIT 1) AS latest_run_status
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
    archivedAt: row.archived_at ?? null,
    latestRunStatus: row.latest_run_status ?? null,
  };
}

export function listConversations(
  db: DB,
  options: {
    limit?: number;
    projectId?: string | null;
    excludeId?: string | null;
    /** 只返回没有归属项目的聊天，用于侧栏“聊天”菜单。 */
    standalone?: boolean;
    /** 归档过滤：默认只返回未归档会话，且排除已归档项目下的会话。 */
    archived?: ArchiveFilter;
  } = {},
): ConversationSummary[] {
  const { limit = 20, projectId, excludeId, standalone, archived = "active" } = options;
  const where: string[] = [];
  const params: unknown[] = [];
  if (archived === "only") {
    where.push("c.archived_at IS NOT NULL");
    where.push("(c.project_id IS NULL OR p.archived_at IS NULL)");
  } else if (archived === "active") {
    where.push("c.archived_at IS NULL");
    where.push("(c.project_id IS NULL OR p.archived_at IS NULL)");
  }
  if (standalone) {
    where.push("c.project_id IS NULL");
  }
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
  options: { replyToMessageId?: string | null } = {},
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

  let replyTo: ReplyTargetSummary | null = null;
  if (typeof options.replyToMessageId === "string" && options.replyToMessageId.trim()) {
    const target = db
      .prepare(
        "SELECT id, conversation_id, sender_type, sender_key, content_md, created_at FROM message WHERE id = ?",
      )
      .get(options.replyToMessageId.trim()) as
      | {
          id: string;
          conversation_id: string;
          sender_type: "user" | "agent" | "system";
          sender_key: string | null;
          content_md: string;
          created_at: string;
        }
      | undefined;
    if (!target) {
      return { ok: false, code: "reply_target_not_found", message: "引用的消息不存在", status: 404 };
    }
    if (target.conversation_id !== conversationId) {
      return {
        ok: false,
        code: "reply_target_cross_conversation",
        message: "只能引用同一任务中的消息",
        status: 400,
      };
    }
    replyTo = {
      id: target.id,
      senderType: target.sender_type,
      senderKey: target.sender_key,
      contentMd: target.content_md,
      createdAt: target.created_at,
    };
  }

  const now = nowIso();
  const id = `msg_${crypto.randomUUID()}`;
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO message (id, conversation_id, sender_type, sender_key, content_md, reply_to_message_id, run_id, created_at)
       VALUES (?, ?, 'user', NULL, ?, ?, NULL, ?)`,
    ).run(id, conversationId, text, replyTo?.id ?? null, now);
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
      thinkingMd: null,
      replyToMessageId: replyTo?.id ?? null,
      replyTo,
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
  thinking_md: string | null;
  reply_to_message_id: string | null;
  reply_sender_type?: "user" | "agent" | "system" | null;
  reply_sender_key?: string | null;
  reply_content_md?: string | null;
  reply_created_at?: string | null;
  run_id: string | null;
  created_at: string;
}

function toMessage(row: MessageRow): MessageSummary {
  const replyTo =
    row.reply_to_message_id && row.reply_sender_type
      ? {
          id: row.reply_to_message_id,
          senderType: row.reply_sender_type,
          senderKey: row.reply_sender_key ?? null,
          contentMd: row.reply_content_md ?? "",
          createdAt: row.reply_created_at ?? "",
        }
      : null;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderType: row.sender_type,
    senderKey: row.sender_key,
    contentMd: row.content_md,
    thinkingMd: row.thinking_md ?? null,
    replyToMessageId: row.reply_to_message_id ?? null,
    replyTo,
    runId: row.run_id,
    createdAt: row.created_at,
  };
}

const MESSAGE_SELECT = `
  SELECT m.*, r.sender_type AS reply_sender_type, r.sender_key AS reply_sender_key,
         r.content_md AS reply_content_md, r.created_at AS reply_created_at
  FROM message m
  LEFT JOIN message r ON r.id = m.reply_to_message_id
`;

export function listMessages(db: DB, conversationId: string, limit = 100): MessageSummary[] {
  const rows = db
    .prepare(
      `${MESSAGE_SELECT} WHERE m.conversation_id = ?
       ORDER BY m.created_at ASC, m.rowid ASC LIMIT ?`,
    )
    .all(conversationId, Math.min(Math.max(limit, 1), 500)) as MessageRow[];
  return rows.map(toMessage);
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
      `${MESSAGE_SELECT.replace("SELECT m.*", "SELECT m.rowid AS rid, m.*")}
       WHERE m.conversation_id = ? AND (? IS NULL OR m.rowid < ?)
       ORDER BY m.rowid DESC LIMIT ?`,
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
    items: page.map(toMessage),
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

/** Archive or restore a conversation; messages and runs are kept. */
export function setConversationArchived(
  db: DB,
  id: string,
  archived: boolean,
): ConversationMutation {
  const conversation = getConversation(db, id);
  if (!conversation) {
    return { ok: false, code: "conversation_not_found", message: "任务不存在", status: 404 };
  }
  if ((conversation.archivedAt !== null) === archived) {
    return { ok: true, conversation };
  }
  db.prepare("UPDATE conversation SET archived_at = ? WHERE id = ?").run(
    archived ? nowIso() : null,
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

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "waiting_input"]);

/**
 * 删除普通任务中的一条消息，并级联清理它关联的云端产出与附件文件。
 * 项目会话的产出落盘且属于项目资产，不允许随消息删除。
 */
export function deleteMessage(
  db: DB,
  id: string,
): { ok: true; deletedArtifacts: number } | { ok: false; code: string; message: string; status: number } {
  const row = db
    .prepare(
      "SELECT id, conversation_id, sender_type, sender_key, run_id FROM message WHERE id = ?",
    )
    .get(id) as
    | {
        id: string;
        conversation_id: string;
        sender_type: "user" | "agent" | "system";
        sender_key: string | null;
        run_id: string | null;
      }
    | undefined;
  if (!row) return { ok: false, code: "message_not_found", message: "消息不存在", status: 404 };

  const conversation = getConversation(db, row.conversation_id);
  if (!conversation) {
    return { ok: false, code: "conversation_not_found", message: "任务不存在", status: 404 };
  }
  if (conversation.projectId) {
    return {
      ok: false,
      code: "project_message",
      message: "项目任务的消息不支持删除，产出文件属于项目资产",
      status: 409,
    };
  }
  if (row.run_id) {
    const run = db.prepare("SELECT status FROM run WHERE id = ?").get(row.run_id) as
      | { status: string }
      | undefined;
    if (run && ACTIVE_RUN_STATUSES.has(run.status)) {
      return { ok: false, code: "run_active", message: "任务执行中，暂不能删除消息", status: 409 };
    }
  }

  // Agent 消息只清理本角色产出；用户消息触发整次 Run，清理该 Run 的全部云端产出。
  const artifacts = (
    row.sender_type === "agent" && row.sender_key
      ? db
          .prepare(
            "SELECT id FROM artifact WHERE project_id IS NULL AND conversation_id = ? AND run_id IS ? AND agent_key = ?",
          )
          .all(row.conversation_id, row.run_id, row.sender_key)
      : row.run_id
        ? db
            .prepare(
              "SELECT id FROM artifact WHERE project_id IS NULL AND conversation_id = ? AND run_id = ?",
            )
            .all(row.conversation_id, row.run_id)
        : []
  ) as { id: string }[];

  const attachments = db
    .prepare(
      "SELECT id, storage_key FROM attachment WHERE message_id = ? OR id IN (SELECT attachment_id FROM message_attachment WHERE message_id = ?)",
    )
    .all(id, id) as { id: string; storage_key: string }[];

  db.transaction(() => {
    for (const attachment of attachments) {
      db.prepare("DELETE FROM attachment WHERE id = ?").run(attachment.id);
    }
    for (const artifact of artifacts) {
      db.prepare("DELETE FROM artifact WHERE id = ?").run(artifact.id);
    }
    db.prepare("DELETE FROM message WHERE id = ?").run(id);
  })();

  for (const attachment of attachments) {
    const absolute = path.isAbsolute(attachment.storage_key)
      ? attachment.storage_key
      : path.join(/* turbopackIgnore: true */ process.cwd(), attachment.storage_key);
    try {
      fs.unlinkSync(absolute);
    } catch {
      // 磁盘文件删除尽力而为，失败不影响消息删除。
    }
  }

  return { ok: true, deletedArtifacts: artifacts.length };
}
