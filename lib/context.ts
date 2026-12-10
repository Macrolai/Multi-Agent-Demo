import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { AGENTS, type AgentKey } from "@/lib/agents";
import {
  RECENT_HISTORY_MESSAGES,
  historySummaryEnabled,
  readConversationSummary,
} from "@/lib/history-summary";

export const CONTEXT_VERSION = 1;
export const DEFAULT_CONTEXT_BUDGET_CHARS = 12_000;
export const MIN_CONTEXT_BUDGET_CHARS = 2_000;
export const MAX_CONTEXT_BUDGET_CHARS = 50_000;

/** 现有引用/附件的段内上限，保留以兼容既有行为。 */
export const MAX_INJECT_CHARS = 20_000;
export const MAX_CONTEXT_CHARS = 6_000;
const MAX_ATTACHMENT_EXCERPT_CHARS = 4_000;
const MAX_REF_MESSAGES = 10;
const MAX_REF_MESSAGE_CHARS = 500;
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_MESSAGE_CHARS = 800;
const MAX_QUOTE_CHARS = 4_000;
const MAX_MESSAGE_CONTEXT_REFS = 10;
const MAX_EXPANDED_MESSAGE_REFS = 20;
const MAX_MESSAGE_REF_CHARS = 500;
export const TRANSITIVE_REFS_ENV = "ATOMS_CONTEXT_TRANSITIVE_REFS";

export type ContextSectionKind =
  | "quote"
  | "explicit_refs"
  | "message_refs"
  | "attachments"
  | "history"
  | "history_summary";

export type ContextWarningSeverity = "info" | "warning";

export interface ContextWarning {
  code: string;
  section: ContextSectionKind | null;
  message: string;
  severity: ContextWarningSeverity;
}

export interface ContextPolicy {
  budgetChars: number;
  priority: ContextSectionKind[];
  minimums: Record<ContextSectionKind, number>;
}

export interface ContextSection {
  kind: ContextSectionKind;
  label: string;
  text: string;
  /** 可选的段元数据（历史摘要的压缩条数、指针等）。 */
  meta?: Record<string, unknown>;
  originalChars: number;
  usedChars: number;
  truncated: boolean;
  sourceIds: string[];
  warnings: ContextWarning[];
}

export interface ContextBundle {
  version: typeof CONTEXT_VERSION;
  sourceMessageId: string | null;
  budgetChars: number;
  usedChars: number;
  truncated: boolean;
  policy: ContextPolicy;
  sections: ContextSection[];
  warnings: ContextWarning[];
  renderedText: string;
}

export interface ContextBuildOptions {
  budgetChars?: number;
  priority?: ContextSectionKind[];
  minimums?: Partial<Record<ContextSectionKind, number>>;
}

export interface RunContextView {
  version: number;
  source: string;
  sourceMessageId: string | null;
  budgetChars: number;
  usedChars: number;
  truncated: boolean;
  sections: {
    kind: ContextSectionKind;
    label: string;
    originalChars: number;
    usedChars: number;
    truncated: boolean;
    sourceIds: string[];
    preview: string;
    meta?: Record<string, unknown>;
  }[];
  warnings: ContextWarning[];
  /** 完整装配文本，用于超预算时的完整预览。 */
  text: string;
  createdAt: string;
}

/** 兼容旧调用：返回拼接文本与字符串 warnings。 */
export interface RunContext {
  text: string;
  warnings: string[];
}

export const ALL_CONTEXT_SECTION_KINDS: ContextSectionKind[] = [
  "quote",
  "explicit_refs",
  "message_refs",
  "attachments",
  "history",
  "history_summary",
];

const DEFAULT_PRIORITY: ContextSectionKind[] = [
  "quote",
  "explicit_refs",
  "message_refs",
  "attachments",
  "history",
  "history_summary",
];

const DEFAULT_MINIMUMS: Record<ContextSectionKind, number> = {
  quote: 1_000,
  explicit_refs: 3_000,
  message_refs: 1_000,
  attachments: 3_000,
  history: 4_000,
  history_summary: 1_000,
};

interface RawSection {
  kind: ContextSectionKind;
  label: string;
  text: string;
  meta?: Record<string, unknown>;
  sourceIds: string[];
  warnings: ContextWarning[];
}

interface ContextAttachmentRow {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: "text" | "image";
  content_text: string | null;
}

function clampBudget(value: unknown): number {
  const parsed =
    typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_CONTEXT_BUDGET_CHARS;
  return Math.min(Math.max(Math.floor(parsed), MIN_CONTEXT_BUDGET_CHARS), MAX_CONTEXT_BUDGET_CHARS);
}

export function resolveContextPolicy(
  options: ContextBuildOptions = {},
  env: Record<string, string | undefined> = process.env,
): ContextPolicy {
  const budgetChars = clampBudget(
    options.budgetChars ?? env.ATOMS_CONTEXT_BUDGET_CHARS ?? DEFAULT_CONTEXT_BUDGET_CHARS,
  );
  const requested = (options.priority ?? DEFAULT_PRIORITY).filter(
    (kind, index, list) => list.indexOf(kind) === index,
  );
  // 未列出的段按默认顺序补在后面，保证手动调整优先级不会丢掉其他段。
  const priority = [
    ...requested,
    ...DEFAULT_PRIORITY.filter((kind) => !requested.includes(kind)),
  ];
  const minimums = { ...DEFAULT_MINIMUMS, ...(options.minimums ?? {}) };
  return { budgetChars, priority, minimums };
}

/**
 * 按优先级分配预算：先给每个非空段保底，再按优先级分配剩余额度。
 * 这样显式引用不会被附件挤占；未使用的保底额度自动让给后续段。
 */
/** 解析并校验发送时传入手动优先级。 */
export function transitiveRefsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const value = env[TRANSITIVE_REFS_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export function parseContextPriority(value: unknown): ContextSectionKind[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const valid = value.filter(
    (item): item is ContextSectionKind =>
      typeof item === "string" &&
      (ALL_CONTEXT_SECTION_KINDS as string[]).includes(item),
  );
  const unique = valid.filter((kind, index) => valid.indexOf(kind) === index);
  return unique.length > 0 ? unique : undefined;
}

export function allocateSectionBudget(
  rawSections: Pick<RawSection, "kind" | "text">[],
  budgetChars: number,
  priority: ContextSectionKind[],
  minimums: Record<ContextSectionKind, number>,
): { allocations: Map<ContextSectionKind, number>; usedChars: number } {
  const lengths = new Map<ContextSectionKind, number>();
  for (const section of rawSections) {
    lengths.set(section.kind, section.text.length);
  }
  const allocations = new Map<ContextSectionKind, number>();
  let remaining = budgetChars;
  for (const kind of priority) {
    const length = lengths.get(kind);
    if (length === undefined) continue;
    const minimum = Math.min(Math.max(minimums[kind] ?? 0, 0), length);
    const allocated = Math.min(minimum, remaining);
    allocations.set(kind, allocated);
    remaining -= allocated;
  }
  for (const kind of priority) {
    const length = lengths.get(kind);
    if (length === undefined || remaining <= 0) continue;
    const current = allocations.get(kind) ?? 0;
    const extra = Math.min(length - current, remaining);
    allocations.set(kind, current + extra);
    remaining -= extra;
  }
  return {
    allocations,
    usedChars: [...allocations.values()].reduce((sum, value) => sum + value, 0),
  };
}

function attachmentSectionByIds(db: DB, attachmentIds: string[]): RawSection | null {
  if (attachmentIds.length === 0) return null;
  const placeholders = attachmentIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT * FROM attachment WHERE id IN (${placeholders}) AND status = 'ready'`,
    )
    .all(...attachmentIds) as ContextAttachmentRow[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const attachments = attachmentIds
    .map((id) => byId.get(id))
    .filter((row): row is ContextAttachmentRow => Boolean(row));
  if (attachments.length === 0) return null;

  const parts: string[] = [];
  const warnings: ContextWarning[] = [];
  let budget = MAX_INJECT_CHARS;
  for (const attachment of attachments) {
    if (attachment.kind === "image") {
      const line = `- 图片附件：${attachment.name}（${attachment.mime}，${attachment.size} B）`;
      if (line.length <= budget) {
        parts.push(line);
        budget -= line.length;
      }
      continue;
    }
    const text = attachment.content_text ?? "";
    const excerpt = text.slice(0, Math.min(MAX_ATTACHMENT_EXCERPT_CHARS, Math.max(0, budget)));
    if (text.length > excerpt.length) {
      warnings.push({
        code: "attachment_truncated",
        section: "attachments",
        message: `附件「${attachment.name}」内容已截断（保留 ${excerpt.length}/${text.length} 字符）`,
        severity: "info",
      });
    }
    const section = `### 附件：${attachment.name}\n${excerpt}${text.length > excerpt.length ? "\n（已截断）" : ""}`;
    const clipped = section.slice(0, Math.max(0, budget));
    parts.push(clipped);
    budget -= clipped.length;
    if (budget <= 0) {
      warnings.push({
        code: "context_budget_exceeded",
        section: "attachments",
        message: `附件内容合计超过 ${MAX_INJECT_CHARS} 字符，后续附件未注入`,
        severity: "warning",
      });
      break;
    }
  }
  if (parts.length === 0) return null;
  return {
    kind: "attachments",
    label: "附件",
    text: parts.join("\n\n"),
    sourceIds: attachments.map((attachment) => attachment.id),
    warnings,
  };
}

function explicitRefsSectionByIds(
  db: DB,
  refIds: string[],
  excludeMessageIds: string[] = [],
): RawSection | null {
  if (refIds.length === 0) return null;
  const placeholders = refIds.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT id, title FROM conversation WHERE id IN (${placeholders})`)
    .all(...refIds) as { id: string; title: string }[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (rows.length === 0 && refIds.length === 0) return null;

  const warnings: ContextWarning[] = [];
  const parts: string[] = [];
  const sourceIds: string[] = [];
  let budget = MAX_CONTEXT_CHARS;
  for (const refId of refIds) {
    const ref = byId.get(refId);
    if (!ref) {
      warnings.push({
        code: "ref_missing",
        section: "explicit_refs",
        message: "引用的任务已被删除，已忽略",
        severity: "warning",
      });
      continue;
    }
    if (budget <= 0) {
      warnings.push({
        code: "ref_limit_exceeded",
        section: "explicit_refs",
        message: `显式引用合计超过 ${MAX_CONTEXT_CHARS} 字符，后续引用未注入`,
        severity: "warning",
      });
      break;
    }
    const messages = db
      .prepare(
        `SELECT id, sender_type, sender_key, content_md FROM message
         WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?`,
      )
      .all(ref.id, MAX_REF_MESSAGES) as {
      id: string;
      sender_type: string;
      sender_key: string | null;
      content_md: string;
    }[];
    if (messages.length === 0) {
      warnings.push({
        code: "ref_empty",
        section: "explicit_refs",
        message: `引用的任务「${ref.title}」没有消息，已跳过`,
        severity: "info",
      });
      continue;
    }
    const excluded = new Set(excludeMessageIds);
    const filtered = messages.filter((item) => !excluded.has(item.id));
    if (filtered.length === 0) {
      warnings.push({
        code: "ref_deduped",
        section: "explicit_refs",
        message: `引用任务「${ref.title}」的消息已被其他段覆盖，已跳过`,
        severity: "info",
      });
      continue;
    }
    let refTruncated = false;
    const lines = filtered
      .reverse()
      .map((item) => {
        const who = item.sender_type === "user" ? "用户" : item.sender_key ?? "Agent";
        if (item.content_md.length > MAX_REF_MESSAGE_CHARS) refTruncated = true;
        return `${who}：${item.content_md.slice(0, MAX_REF_MESSAGE_CHARS)}`;
      })
      .join("\n");
    if (refTruncated) {
      warnings.push({
        code: "ref_truncated",
        section: "explicit_refs",
        message: `引用任务「${ref.title}」中超过 ${MAX_REF_MESSAGE_CHARS} 字符的消息已截断`,
        severity: "info",
      });
    }
    const section = `### 关联任务：${ref.title}\n${lines}`;
    if (section.length > budget) {
      warnings.push({
        code: "ref_limit_exceeded",
        section: "explicit_refs",
        message: `引用任务「${ref.title}」超出剩余引用预算，已截断`,
        severity: "warning",
      });
    }
    parts.push(section.slice(0, Math.max(0, budget)));
    budget -= Math.min(section.length, Math.max(0, budget));
    sourceIds.push(ref.id);
  }
  if (parts.length === 0) {
    return {
      kind: "explicit_refs",
      label: "显式引用",
      text: "",
      sourceIds,
      warnings,
    };
  }
  return {
    kind: "explicit_refs",
    label: "显式引用",
    text: parts.join("\n\n"),
    sourceIds,
    warnings,
  };
}

/** 构建当前 Run 的上下文；阶段 1 只装配附件与显式引用。 */

interface ContextTriggerMessage {
  id: string;
  rid: number;
  conversation_id: string;
  reply_to_message_id: string | null;
}

function senderLabel(senderType: string, senderKey: string | null): string {
  if (senderType === "user") return "用户";
  if (senderType === "agent") {
    const key = (senderKey ?? "macro") as AgentKey;
    return AGENTS[key]?.name ?? senderKey ?? "Agent";
  }
  return "系统";
}

interface ContextMessageRefRow {
  id: string;
  conversation_id: string;
  sender_type: string;
  sender_key: string | null;
  content_md: string;
  reply_to_message_id: string | null;
  conversation_title: string | null;
}

function loadMessageRef(
  db: DB,
  messageId: string,
): ContextMessageRefRow | undefined {
  return db
    .prepare(
      `SELECT m.id, m.conversation_id, m.sender_type, m.sender_key, m.content_md,
              m.reply_to_message_id, c.title AS conversation_title
       FROM message m LEFT JOIN conversation c ON c.id = m.conversation_id
       WHERE m.id = ?`,
    )
    .get(messageId) as ContextMessageRefRow | undefined;
}

function messageRefsSectionByIds(
  db: DB,
  refMessageIds: string[],
  excludeIds: string[],
): RawSection | null {
  if (refMessageIds.length === 0) return null;
  const excluded = new Set(excludeIds);
  const warnings: ContextWarning[] = [];
  const selected: ContextMessageRefRow[] = [];
  const visited = new Set<string>(excludeIds);

  for (const id of refMessageIds.slice(0, MAX_MESSAGE_CONTEXT_REFS)) {
    if (excluded.has(id) || visited.has(id)) {
      warnings.push({
        code: "ref_deduped",
        section: "message_refs",
        message: "重复或已被其他段覆盖的消息引用已跳过",
        severity: "info",
      });
      continue;
    }
    const row = loadMessageRef(db, id);
    if (!row) {
      warnings.push({
        code: "ref_message_missing",
        section: "message_refs",
        message: "引用的消息已被删除，已忽略",
        severity: "warning",
      });
      continue;
    }
    visited.add(id);
    selected.push(row);
  }
  if (refMessageIds.length > MAX_MESSAGE_CONTEXT_REFS) {
    warnings.push({
      code: "ref_message_limit_exceeded",
      section: "message_refs",
      message: `最多关联 ${MAX_MESSAGE_CONTEXT_REFS} 条消息，已忽略其余引用`,
      severity: "warning",
    });
  }

  const transitive = transitiveRefsEnabled();
  const expanded: ContextMessageRefRow[] = [];
  if (transitive && selected.length > 0) {
    for (const root of selected) {
      const candidateIds: string[] = [];
      if (root.reply_to_message_id) candidateIds.push(root.reply_to_message_id);
      const linked = db
        .prepare(
          "SELECT ref_message_id FROM message_context_ref_message WHERE message_id = ?",
        )
        .all(root.id) as { ref_message_id: string }[];
      candidateIds.push(...linked.map((item) => item.ref_message_id));
      for (const candidateId of candidateIds) {
        if (visited.has(candidateId)) {
          warnings.push({
            code: "ref_cycle_dropped",
            section: "message_refs",
            message: "传递引用形成重复/环，已跳过",
            severity: "info",
          });
          continue;
        }
        if (selected.length + expanded.length >= MAX_EXPANDED_MESSAGE_REFS) {
          warnings.push({
            code: "ref_message_limit_exceeded",
            section: "message_refs",
            message: `传递引用超过 ${MAX_EXPANDED_MESSAGE_REFS} 条，已截断`,
            severity: "warning",
          });
          break;
        }
        const row = loadMessageRef(db, candidateId);
        if (!row) {
          warnings.push({
            code: "ref_message_missing",
            section: "message_refs",
            message: "传递引用的消息已被删除，已忽略",
            severity: "warning",
          });
          continue;
        }
        visited.add(candidateId);
        expanded.push(row);
      }
    }
    if (expanded.length > 0) {
      warnings.push({
        code: "ref_transitive_expanded",
        section: "message_refs",
        message: `已展开 ${expanded.length} 条一层传递引用`,
        severity: "info",
      });
    }
  }

  const all = [...selected, ...expanded];
  if (all.length === 0) {
    return {
      kind: "message_refs",
      label: "消息引用",
      text: "",
      sourceIds: [],
      warnings,
      meta: { selectedCount: 0, expandedCount: 0, transitive },
    };
  }
  const parts = all.map((message, index) => {
    const expandedMark = index >= selected.length ? "（传递引用）" : "";
    return `#### 引用消息：${senderLabel(message.sender_type, message.sender_key)}${expandedMark} · ${message.conversation_title ?? "未知任务"}\n${message.content_md.slice(0, MAX_MESSAGE_REF_CHARS)}`;
  });
  return {
    kind: "message_refs",
    label: "消息引用",
    text: `### 消息引用\n${parts.join("\n\n")}`,
    sourceIds: all.map((message) => message.id),
    warnings,
    meta: {
      selectedCount: selected.length,
      expandedCount: expanded.length,
      transitive,
      messageIds: all.map((message) => message.id),
    },
  };
}

function quoteSectionById(
  db: DB,
  quoteMessageId: string | null,
  conversationId: string,
): { section: RawSection | null; warnings: ContextWarning[] } {
  if (!quoteMessageId) return { section: null, warnings: [] };
  const target = db
    .prepare(
      "SELECT id, conversation_id, sender_type, sender_key, content_md FROM message WHERE id = ?",
    )
    .get(quoteMessageId) as
    | {
        id: string;
        conversation_id: string;
        sender_type: string;
        sender_key: string | null;
        content_md: string;
      }
    | undefined;
  if (!target || target.conversation_id !== conversationId) {
    return {
      section: null,
      warnings: [
        {
          code: "quote_missing",
          section: "quote",
          message: "引用回复的目标消息不存在或不属于当前会话，已忽略",
          severity: "warning",
        },
      ],
    };
  }
  const warnings: ContextWarning[] = [];
  const content = target.content_md.trim();
  const excerpt = content.slice(0, MAX_QUOTE_CHARS);
  if (content.length > excerpt.length) {
    warnings.push({
      code: "quote_truncated",
      section: "quote",
      message: `引用回复内容已截断（保留 ${excerpt.length}/${content.length} 字符）`,
      severity: "info",
    });
  }
  return {
    section: {
      kind: "quote",
      label: "引用回复",
      text: `### 引用回复（${senderLabel(target.sender_type, target.sender_key)}）\n${excerpt}`,
      sourceIds: [target.id],
      warnings,
    },
    warnings,
  };
}

function historySectionBefore(
  db: DB,
  conversationId: string,
  beforeRid: number,
  quoteMessageId: string | null,
  excludedMessageIds: string[] = [],
): { sections: RawSection[]; warnings: ContextWarning[] } {
  const excluded = [...new Set([quoteMessageId, ...excludedMessageIds].filter(Boolean))] as string[];
  const params: unknown[] = [conversationId, beforeRid];
  let sql = `SELECT id, rowid AS rid, sender_type, sender_key, content_md FROM message
    WHERE conversation_id = ? AND rowid < ? AND sender_type IN ('user', 'agent')`;
  if (excluded.length > 0) {
    sql += ` AND id NOT IN (${excluded.map(() => "?").join(",")})`;
    params.push(...excluded);
  }
  sql += ` ORDER BY rowid DESC LIMIT ${RECENT_HISTORY_MESSAGES + 1}`;
  const rows = db.prepare(sql).all(...params) as {
    id: string;
    rid: number;
    sender_type: string;
    sender_key: string | null;
    content_md: string;
  }[];
  if (rows.length === 0) return { sections: [], warnings: [] };

  const warnings: ContextWarning[] = [];
  const enabled = historySummaryEnabled();
  const olderRows = rows.length > RECENT_HISTORY_MESSAGES;
  const recentRows = olderRows ? rows.slice(0, RECENT_HISTORY_MESSAGES) : rows;
  let historyRows = recentRows;
  let summarySection: RawSection | null = null;

  if (olderRows) {
    const olderEnd = rows[RECENT_HISTORY_MESSAGES];
    if (enabled) {
      const summary = readConversationSummary(db, conversationId);
      const valid =
        Boolean(summary) &&
        summary!.throughRowid >= olderEnd.rid &&
        summary!.throughRowid < beforeRid &&
        Boolean(summary!.summaryMd.trim());
      if (valid) {
        const summaryRecord = summary!;
        historyRows = recentRows.filter((row) => row.rid > summaryRecord.throughRowid);
        warnings.push({
          code: "history_summarized",
          section: "history_summary",
          message: `已用摘要压缩 ${summaryRecord.sourceCount} 条较早消息`,
          severity: "info",
        });
        summarySection = {
          kind: "history_summary",
          label: "历史摘要",
          text: `### 历史摘要（已压缩 ${summaryRecord.sourceCount} 条较早消息）\n${summaryRecord.summaryMd}`,
          sourceIds: [summaryRecord.throughMessageId],
          warnings: [
            {
              code: "history_summarized",
              section: "history_summary",
              message: `已用摘要压缩 ${summaryRecord.sourceCount} 条较早消息`,
              severity: "info",
            },
          ],
          meta: {
            compressedCount: summaryRecord.sourceCount,
            throughMessageId: summaryRecord.throughMessageId,
            throughRowid: summaryRecord.throughRowid,
            model: summaryRecord.model,
            createdAt: summaryRecord.createdAt,
            estimatedChars: summaryRecord.estimatedChars,
          },
        };
      } else {
        if (summary) {
          warnings.push({
            code: "summary_stale",
            section: "history_summary",
            message: "较早历史摘要已过期（新消息后未更新）",
            severity: "info",
          });
        }
        warnings.push({
          code: "summary_failed",
          section: "history_summary",
          message: "较早历史摘要不可用，已回退为截断",
          severity: "warning",
        });
        warnings.push({
          code: "history_limit_exceeded",
          section: "history",
          message: `会话历史超过 ${RECENT_HISTORY_MESSAGES} 条，仅包含最近 ${RECENT_HISTORY_MESSAGES} 条`,
          severity: "info",
        });
      }
    } else {
      warnings.push({
        code: "history_limit_exceeded",
        section: "history",
        message: `会话历史超过 ${RECENT_HISTORY_MESSAGES} 条，仅包含最近 ${RECENT_HISTORY_MESSAGES} 条`,
        severity: "info",
      });
    }
  }

  if (excluded.length > 0) {
    const placeholders = excluded.map(() => "?").join(",");
    const inWindow = db
      .prepare(
        `SELECT COUNT(*) AS count FROM message
         WHERE conversation_id = ? AND rowid < ? AND id IN (${placeholders})`,
      )
      .get(conversationId, beforeRid, ...excluded) as { count: number };
    if (inWindow.count > 0) {
      warnings.push({
        code: "history_deduped",
        section: "history",
        message: `已被引用/引用回复覆盖的 ${inWindow.count} 条历史消息已去重`,
        severity: "info",
      });
    }
  }

  let truncated = false;
  const lines = historyRows
    .reverse()
    .filter((row) => row.content_md.trim())
    .map((row) => {
      const content = row.content_md.trim();
      if (content.length > MAX_HISTORY_MESSAGE_CHARS) truncated = true;
      return `${senderLabel(row.sender_type, row.sender_key)}：${content.slice(0, MAX_HISTORY_MESSAGE_CHARS)}`;
    });
  if (truncated) {
    warnings.push({
      code: "history_truncated",
      section: "history",
      message: `部分历史消息超过 ${MAX_HISTORY_MESSAGE_CHARS} 字符，已截断`,
      severity: "info",
    });
  }

  const sections: RawSection[] = [];
  if (summarySection) sections.push(summarySection);
  if (lines.length > 0) {
    sections.push({
      kind: "history",
      label: "会话历史",
      text: `### 会话历史（最近 ${lines.length} 条）\n${lines.join("\n")}`,
      sourceIds: historyRows.map((row) => row.id),
      warnings: [],
    });
  }
  return { sections, warnings };
}

interface ContextSources {
  conversationId: string | null;
  beforeRid: number | null;
  quoteMessageId: string | null;
  attachmentIds: string[];
  refConversationIds: string[];
  messageRefIds: string[];
}

export interface ContextDraftInput {
  conversationId?: string | null;
  attachmentIds?: string[];
  refConversationIds?: string[];
  messageRefIds?: string[];
  quoteMessageId?: string | null;
}

function assembleContext(
  db: DB,
  sources: ContextSources,
  policy: ContextPolicy,
): ContextBundle {
  const extraWarnings: ContextWarning[] = [];
  const raw: RawSection[] = [];

  const quote = sources.conversationId
    ? quoteSectionById(db, sources.quoteMessageId, sources.conversationId)
    : { section: null, warnings: [] };
  if (quote.section?.text) raw.push(quote.section);
  else extraWarnings.push(...quote.warnings);

  const quoteIds = quote.section?.sourceIds ?? [];
  const messageRefs = messageRefsSectionByIds(
    db,
    sources.messageRefIds,
    quoteIds,
  );
  if (messageRefs?.text) raw.push(messageRefs);
  else if (messageRefs) extraWarnings.push(...messageRefs.warnings);
  const messageRefIds = messageRefs?.sourceIds ?? [];

  const attachment = attachmentSectionByIds(db, sources.attachmentIds);
  if (attachment && attachment.text) raw.push(attachment);
  const refs = explicitRefsSectionByIds(
    db,
    sources.refConversationIds,
    [...quoteIds, ...messageRefIds],
  );
  if (refs) raw.push(refs);

  const quoteMessageId = quote.section?.sourceIds[0] ?? null;
  const history =
    sources.conversationId && sources.beforeRid !== null
      ? historySectionBefore(
          db,
          sources.conversationId,
          sources.beforeRid,
          quoteMessageId,
          messageRefIds,
        )
      : { sections: [], warnings: [] };
  raw.push(...history.sections);
  extraWarnings.push(...history.warnings);

  // 渲染顺序与预算优先级保持一致：引用回复 → 显式引用 → 附件 → 历史/摘要。
  raw.sort(
    (left, right) =>
      policy.priority.indexOf(left.kind) - policy.priority.indexOf(right.kind),
  );

  const separatorOverhead = Math.max(0, raw.length - 1) * 2;
  const usableBudget = Math.max(0, policy.budgetChars - separatorOverhead);
  const { allocations } = allocateSectionBudget(
    raw,
    usableBudget,
    policy.priority,
    policy.minimums,
  );

  const warnings: ContextWarning[] = [...extraWarnings];
  const sections: ContextSection[] = raw.map((section) => {
    const allocation = allocations.get(section.kind) ?? 0;
    const text = section.text.slice(0, allocation);
    const truncated = section.text.length > text.length;
    const sectionWarnings = [...section.warnings];
    if (truncated) {
      sectionWarnings.push({
        code: "section_truncated",
        section: section.kind,
        message: `${section.label}超出上下文预算（保留 ${text.length}/${section.text.length} 字符）`,
        severity: "warning",
      });
    }
    warnings.push(...sectionWarnings);
    return {
      kind: section.kind,
      label: section.label,
      text,
      originalChars: section.text.length,
      usedChars: text.length,
      truncated,
      sourceIds: section.sourceIds,
      warnings: sectionWarnings,
      ...(section.meta ? { meta: section.meta } : {}),
    };
  });

  const renderedText = sections
    .map((section) => section.text)
    .filter(Boolean)
    .join("\n\n");
  const truncated = sections.some((section) => section.truncated);
  if (truncated) {
    warnings.unshift({
      code: "context_budget_exceeded",
      section: null,
      message: `上下文超出预算 ${policy.budgetChars} 字符，已按优先级截断`,
      severity: "warning",
    });
  }
  const uniqueWarnings = warnings.filter(
    (warning, index, list) =>
      list.findIndex(
        (item) => item.code === warning.code && item.message === warning.message,
      ) === index,
  );

  return {
    version: CONTEXT_VERSION,
    sourceMessageId: null,
    budgetChars: policy.budgetChars,
    usedChars: renderedText.length,
    truncated,
    policy,
    sections,
    warnings: uniqueWarnings,
    renderedText,
  };
}

function messageSources(db: DB, message: ContextTriggerMessage): ContextSources {
  const attachmentIds = (
    db
      .prepare(
        "SELECT attachment_id FROM message_attachment WHERE message_id = ? ORDER BY rowid ASC",
      )
      .all(message.id) as { attachment_id: string }[]
  ).map((row) => row.attachment_id);
  const refConversationIds = (
    db
      .prepare(
        "SELECT ref_conversation_id FROM message_context_ref WHERE message_id = ? ORDER BY rowid ASC",
      )
      .all(message.id) as { ref_conversation_id: string }[]
  ).map((row) => row.ref_conversation_id);
  const messageRefIds = (
    db
      .prepare(
        "SELECT ref_message_id FROM message_context_ref_message WHERE message_id = ? ORDER BY rowid ASC",
      )
      .all(message.id) as { ref_message_id: string }[]
  ).map((row) => row.ref_message_id);
  return {
    conversationId: message.conversation_id,
    beforeRid: message.rid,
    quoteMessageId: message.reply_to_message_id,
    attachmentIds,
    refConversationIds,
    messageRefIds,
  };
}

/** 按消息构建上下文（发送时快照 / 旧消息实时重建）。 */
export function buildContextBundleForMessage(
  db: DB,
  messageId: string,
  options: ContextBuildOptions = {},
): ContextBundle {
  const policy = resolveContextPolicy(options);
  const message = db
    .prepare(
      "SELECT id, rowid AS rid, conversation_id, reply_to_message_id FROM message WHERE id = ?",
    )
    .get(messageId) as ContextTriggerMessage | undefined;
  if (!message) {
    return {
      version: CONTEXT_VERSION,
      sourceMessageId: null,
      budgetChars: policy.budgetChars,
      usedChars: 0,
      truncated: false,
      policy,
      sections: [],
      warnings: [
        {
          code: "trigger_message_missing",
          section: null,
          message: "消息不存在，无法构建上下文",
          severity: "warning",
        },
      ],
      renderedText: "",
    };
  }
  const bundle = assembleContext(db, messageSources(db, message), policy);
  return { ...bundle, sourceMessageId: message.id };
}

/** 发送前预览：基于当前会话与草稿附件/引用/引用回复构建，不持久化。 */
export function buildDraftContext(
  db: DB,
  input: ContextDraftInput,
  options: ContextBuildOptions = {},
): ContextBundle {
  const policy = resolveContextPolicy(options);
  const conversationId = input.conversationId ?? null;
  let beforeRid: number | null = null;
  if (conversationId) {
    const row = db
      .prepare("SELECT MAX(rowid) AS rid FROM message WHERE conversation_id = ?")
      .get(conversationId) as { rid: number | null };
    beforeRid = (row.rid ?? 0) + 1;
  }
  return assembleContext(
    db,
    {
      conversationId,
      beforeRid,
      quoteMessageId: input.quoteMessageId ?? null,
      attachmentIds: input.attachmentIds ?? [],
      refConversationIds: input.refConversationIds ?? [],
      messageRefIds: input.messageRefIds ?? [],
    },
    policy,
  );
}

export function buildContextBundle(
  db: DB,
  runId: string,
  options: ContextBuildOptions = {},
): ContextBundle {
  const policy = resolveContextPolicy(options);
  const run = db
    .prepare(
      "SELECT conversation_id, trigger_type, trigger_message_id FROM run WHERE id = ?",
    )
    .get(runId) as
    | {
        conversation_id: string;
        trigger_type: string;
        trigger_message_id: string | null;
      }
    | undefined;

  const baseWarnings: ContextWarning[] = [];
  let message: ContextTriggerMessage | undefined;
  const messageSelect =
    "SELECT id, rowid AS rid, conversation_id, reply_to_message_id FROM message";
  if (run?.trigger_message_id) {
    message = db
      .prepare(
        `${messageSelect} WHERE id = ? AND conversation_id = ? AND sender_type = 'user'`,
      )
      .get(run.trigger_message_id, run.conversation_id) as
      | ContextTriggerMessage
      | undefined;
    if (!message) {
      baseWarnings.push({
        code: "trigger_message_missing",
        section: null,
        message: "trigger_message_id 指向的消息不存在，尝试按 run_id 回退",
        severity: "warning",
      });
    }
  }
  if (!message) {
    message = db
      .prepare(
        `${messageSelect} WHERE run_id = ? AND sender_type = 'user' ORDER BY rowid ASC LIMIT 1`,
      )
      .get(runId) as ContextTriggerMessage | undefined;
    if (message && run && !run.trigger_message_id) {
      baseWarnings.push({
        code: "legacy_trigger_fallback",
        section: null,
        message: "旧 Run 没有 trigger_message_id，已按 run_id 回退查找触发消息",
        severity: "info",
      });
    }
  }

  if (!message) {
    const warning: ContextWarning =
      run?.trigger_type === "schedule"
        ? {
            code: "scheduled_run_no_context",
            section: null,
            message: "定时任务没有用户触发消息，本 Run 上下文为空",
            severity: "warning",
          }
        : {
            code: "trigger_message_missing",
            section: null,
            message: "未找到触发消息，本 Run 没有可审计的上下文",
            severity: "info",
          };
    return {
      version: CONTEXT_VERSION,
      sourceMessageId: null,
      budgetChars: policy.budgetChars,
      usedChars: 0,
      truncated: false,
      policy,
      sections: [],
      warnings: [...baseWarnings.filter((item) => item.code !== "trigger_message_missing"), warning],
      renderedText: "",
    };
  }

  const bundle = assembleContext(db, messageSources(db, message), policy);
  return {
    ...bundle,
    sourceMessageId: message.id,
    warnings: [...baseWarnings, ...bundle.warnings],
  };
}

/** 兼容旧调用：只返回渲染文本与字符串 warnings。 */
export function buildRunContext(db: DB, runId: string): RunContext {
  const bundle = buildContextBundle(db, runId);
  return {
    text: bundle.renderedText,
    warnings: bundle.warnings.map((warning) => warning.message),
  };
}

export function saveRunContext(
  db: DB,
  runId: string,
  bundle: ContextBundle,
  source: string = "live",
): RunContextView {
  const createdAt = nowIso();
  const sectionsPayload = JSON.stringify({
    version: bundle.version,
    policy: bundle.policy,
    sections: bundle.sections,
  });
  db.prepare(
    `INSERT INTO run_context
      (run_id, source_message_id, source, version, budget_chars, used_chars, truncated,
       text, sections_json, warnings_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id) DO UPDATE SET
       source_message_id = excluded.source_message_id,
       source = excluded.source,
       version = excluded.version,
       budget_chars = excluded.budget_chars,
       used_chars = excluded.used_chars,
       truncated = excluded.truncated,
       text = excluded.text,
       sections_json = excluded.sections_json,
       warnings_json = excluded.warnings_json,
       created_at = excluded.created_at`,
  ).run(
    runId,
    bundle.sourceMessageId,
    source,
    bundle.version,
    bundle.budgetChars,
    bundle.usedChars,
    bundle.truncated ? 1 : 0,
    bundle.renderedText,
    sectionsPayload,
    JSON.stringify(bundle.warnings),
    createdAt,
  );
  return {
    version: bundle.version,
    source,
    sourceMessageId: bundle.sourceMessageId,
    budgetChars: bundle.budgetChars,
    usedChars: bundle.usedChars,
    truncated: bundle.truncated,
    sections: bundle.sections.map((section) => ({
      kind: section.kind,
      label: section.label,
      originalChars: section.originalChars,
      usedChars: section.usedChars,
      truncated: section.truncated,
      sourceIds: section.sourceIds,
      preview: section.text.slice(0, 160),
      ...(section.meta ? { meta: section.meta } : {}),
    })),
    warnings: bundle.warnings,
    text: bundle.renderedText,
    createdAt,
  };
}

interface RunContextRow {
  run_id: string;
  source_message_id: string | null;
  source: string | null;
  version: number;
  budget_chars: number;
  used_chars: number;
  truncated: number;
  text: string;
  sections_json: string;
  warnings_json: string;
  created_at: string;
}

/** 读取已持久化的快照，用于重试 Run 复用原始上下文。 */
export function loadRunContextBundle(db: DB, runId: string): ContextBundle | null {
  const row = db
    .prepare("SELECT * FROM run_context WHERE run_id = ?")
    .get(runId) as RunContextRow | undefined;
  if (!row) return null;
  try {
    const payload = JSON.parse(row.sections_json) as {
      version?: number;
      policy?: ContextPolicy;
      sections?: ContextSection[];
    };
    if (!Array.isArray(payload.sections)) return null;
    const warnings = JSON.parse(row.warnings_json) as ContextWarning[];
    return {
      version: CONTEXT_VERSION,
      sourceMessageId: row.source_message_id,
      budgetChars: row.budget_chars,
      usedChars: row.used_chars,
      truncated: row.truncated === 1,
      policy: payload.policy ?? resolveContextPolicy(),
      sections: payload.sections,
      warnings: Array.isArray(warnings) ? warnings : [],
      renderedText: row.text,
    };
  } catch {
    return null;
  }
}

export function contextBundleToView(
  bundle: ContextBundle,
  source: string,
  createdAt: string = nowIso(),
): RunContextView {
  return {
    version: bundle.version,
    source,
    sourceMessageId: bundle.sourceMessageId,
    budgetChars: bundle.budgetChars,
    usedChars: bundle.usedChars,
    truncated: bundle.truncated,
    sections: bundle.sections.map((section) => ({
      kind: section.kind,
      label: section.label,
      originalChars: section.originalChars,
      usedChars: section.usedChars,
      truncated: section.truncated,
      sourceIds: section.sourceIds,
      preview: section.text.slice(0, 160),
      ...(section.meta ? { meta: section.meta } : {}),
    })),
    warnings: bundle.warnings,
    text: bundle.renderedText,
    createdAt,
  };
}

interface MessageContextSnapshotRow {
  message_id: string;
  version: number;
  budget_chars: number;
  used_chars: number;
  truncated: number;
  text: string;
  sections_json: string;
  warnings_json: string;
  source: string;
  created_at: string;
}

/** 发送时固化上下文；Run/重试优先读取此快照。 */
export function saveMessageContextSnapshot(
  db: DB,
  messageId: string,
  bundle: ContextBundle,
  source = "send_snapshot",
): void {
  const sectionsPayload = JSON.stringify({
    version: bundle.version,
    policy: bundle.policy,
    sections: bundle.sections,
  });
  db.prepare(
    `INSERT INTO message_context_snapshot
      (message_id, version, budget_chars, used_chars, truncated, text,
       sections_json, warnings_json, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       version = excluded.version,
       budget_chars = excluded.budget_chars,
       used_chars = excluded.used_chars,
       truncated = excluded.truncated,
       text = excluded.text,
       sections_json = excluded.sections_json,
       warnings_json = excluded.warnings_json,
       source = excluded.source,
       created_at = excluded.created_at`,
  ).run(
    messageId,
    bundle.version,
    bundle.budgetChars,
    bundle.usedChars,
    bundle.truncated ? 1 : 0,
    bundle.renderedText,
    sectionsPayload,
    JSON.stringify(bundle.warnings),
    source,
    nowIso(),
  );
}

export function loadMessageContextBundle(db: DB, messageId: string): ContextBundle | null {
  const row = db
    .prepare("SELECT * FROM message_context_snapshot WHERE message_id = ?")
    .get(messageId) as MessageContextSnapshotRow | undefined;
  if (!row) return null;
  try {
    const payload = JSON.parse(row.sections_json) as {
      policy?: ContextPolicy;
      sections?: ContextSection[];
    };
    if (!Array.isArray(payload.sections)) return null;
    const warnings = JSON.parse(row.warnings_json) as ContextWarning[];
    return {
      version: CONTEXT_VERSION,
      sourceMessageId: messageId,
      budgetChars: row.budget_chars,
      usedChars: row.used_chars,
      truncated: row.truncated === 1,
      policy: payload.policy ?? resolveContextPolicy(),
      sections: payload.sections,
      warnings: Array.isArray(warnings) ? warnings : [],
      renderedText: row.text,
    };
  } catch {
    return null;
  }
}

export function getMessageContextView(db: DB, messageId: string): RunContextView | null {
  const row = db
    .prepare("SELECT * FROM message_context_snapshot WHERE message_id = ?")
    .get(messageId) as MessageContextSnapshotRow | undefined;
  if (!row) return null;
  try {
    const payload = JSON.parse(row.sections_json) as { sections?: ContextSection[] };
    const warnings = JSON.parse(row.warnings_json) as ContextWarning[];
    if (!Array.isArray(payload.sections)) return null;
    return {
      version: row.version,
      source: row.source,
      sourceMessageId: messageId,
      budgetChars: row.budget_chars,
      usedChars: row.used_chars,
      truncated: row.truncated === 1,
      sections: payload.sections.map((section) => ({
        kind: section.kind,
        label: section.label,
        originalChars: section.originalChars,
        usedChars: section.usedChars,
        truncated: section.truncated,
        sourceIds: section.sourceIds,
        preview: section.text.slice(0, 160),
        ...(section.meta ? { meta: section.meta } : {}),
      })),
      warnings: Array.isArray(warnings) ? warnings : [],
      text: row.text,
      createdAt: row.created_at,
    };
  } catch {
    return null;
  }
}

export function getRunContextView(db: DB, runId: string): RunContextView | null {
  const row = db
    .prepare("SELECT * FROM run_context WHERE run_id = ?")
    .get(runId) as RunContextRow | undefined;
  if (!row) return null;
  try {
    const payload = JSON.parse(row.sections_json) as {
      version?: number;
      sections?: ContextSection[];
    };
    const warnings = JSON.parse(row.warnings_json) as ContextWarning[];
    return {
      version: row.version,
      source: row.source ?? "legacy",
      sourceMessageId: row.source_message_id,
      budgetChars: row.budget_chars,
      usedChars: row.used_chars,
      truncated: row.truncated === 1,
      sections: (payload.sections ?? []).map((section) => ({
        kind: section.kind,
        label: section.label,
        originalChars: section.originalChars,
        usedChars: section.usedChars,
        truncated: section.truncated,
        sourceIds: section.sourceIds,
        preview: section.text.slice(0, 160),
        ...(section.meta ? { meta: section.meta } : {}),
      })),
      warnings,
      text: row.text,
      createdAt: row.created_at,
    };
  } catch {
    return null;
  }
}
