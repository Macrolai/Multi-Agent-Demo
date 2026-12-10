import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { AGENTS, type AgentKey } from "@/lib/agents";
import { createOpenAIStreamer } from "@/lib/llm";
import type { LlmStreamer } from "@/lib/llm";
import { effectiveLlmConfig } from "@/lib/settings";

export const SUMMARY_ENV = "ATOMS_CONTEXT_SUMMARY";
export const RECENT_HISTORY_MESSAGES = 20;
const MAX_SUMMARY_TRANSCRIPT_CHARS = 12_000;
const MAX_SUMMARY_MESSAGE_CHARS = 800;
const SUMMARY_TIMEOUT_MS = 20_000;

export function historySummaryEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const value = env[SUMMARY_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export interface ConversationSummaryRecord {
  conversationId: string;
  throughMessageId: string;
  throughRowid: number;
  summaryMd: string;
  sourceCount: number;
  estimatedChars: number;
  model: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SummaryGenerationResult {
  status: "created" | "skipped" | "failed";
  summary?: ConversationSummaryRecord;
  error?: string;
}

interface SummaryRow {
  conversation_id: string;
  through_message_id: string;
  through_rowid: number;
  summary_md: string;
  source_count: number;
  estimated_chars: number;
  model: string | null;
  created_at: string;
  updated_at: string;
}

function toSummary(row: SummaryRow): ConversationSummaryRecord {
  return {
    conversationId: row.conversation_id,
    throughMessageId: row.through_message_id,
    throughRowid: row.through_rowid,
    summaryMd: row.summary_md,
    sourceCount: row.source_count,
    estimatedChars: row.estimated_chars,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function readConversationSummary(
  db: DB,
  conversationId: string,
): ConversationSummaryRecord | null {
  const row = db
    .prepare("SELECT * FROM conversation_summary WHERE conversation_id = ?")
    .get(conversationId) as SummaryRow | undefined;
  return row ? toSummary(row) : null;
}

function senderLabel(senderType: string, senderKey: string | null): string {
  if (senderType === "user") return "用户";
  const key = (senderKey ?? "macro") as AgentKey;
  return AGENTS[key]?.name ?? senderKey ?? "Agent";
}

/**
 * 异步生成较早历史摘要；Run 启动只读取已有有效摘要，这里的失败不会阻塞 Run。
 * 只写入成功结果；失败原因由下一个 Run 的上下文构建转换为 summary_failed warning。
 */
export async function generateConversationSummary(
  db: DB,
  conversationId: string,
  options: { streamer?: LlmStreamer; env?: Record<string, string | undefined> } = {},
): Promise<SummaryGenerationResult> {
  if (!historySummaryEnabled(options.env)) return { status: "skipped" };

  const olderEnd = db
    .prepare(
      "SELECT id, rowid AS rid FROM message WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1 OFFSET ?",
    )
    .get(conversationId, RECENT_HISTORY_MESSAGES) as
    | { id: string; rid: number }
    | undefined;
  if (!olderEnd) return { status: "skipped" };

  const existing = readConversationSummary(db, conversationId);
  if (existing && existing.throughRowid >= olderEnd.rid) return { status: "skipped" };

  const olderMessages = db
    .prepare(
      `SELECT id, rowid AS rid, sender_type, sender_key, content_md FROM message
       WHERE conversation_id = ? AND rowid <= ? ORDER BY rowid ASC`,
    )
    .all(conversationId, olderEnd.rid) as {
    id: string;
    rid: number;
    sender_type: string;
    sender_key: string | null;
    content_md: string;
  }[];
  const sourceCount = olderMessages.length;

  const lines: string[] = [];
  let transcriptChars = 0;
  for (const message of olderMessages) {
    const content = message.content_md.trim();
    if (!content) continue;
    const line = `${senderLabel(message.sender_type, message.sender_key)}：${content.slice(0, MAX_SUMMARY_MESSAGE_CHARS)}`;
    if (transcriptChars + line.length > MAX_SUMMARY_TRANSCRIPT_CHARS) {
      lines.push("（较早消息已截断）");
      break;
    }
    lines.push(line);
    transcriptChars += line.length + 1;
  }
  if (lines.length === 0) return { status: "skipped" };

  const config = effectiveLlmConfig(db);
  if (!config && !options.streamer) {
    return { status: "failed", error: "未配置 LLM，无法生成历史摘要" };
  }
  const streamer =
    options.streamer ??
    createOpenAIStreamer({
      ...config!,
      maxTokens: Math.min(config!.maxTokens, 2_000),
    });

  try {
    const result = await streamer.stream(
      {
        system: [
          "你是 Atoms 多 Agent 团队的 Macro，负责压缩较早的会话历史。",
          "把下面历史压缩成 300–600 字简体中文摘要，保留：用户目标与约束、已完成产出与决策、未完成事项与风险、各 Agent 的分工。",
          "不要编造，不要提及提示词；只输出摘要正文。",
        ].join("\n"),
        prompt: `较早的会话历史：\n\n${lines.join("\n")}`,
      },
      { sessionId: `summary:${conversationId}`, timeoutMs: SUMMARY_TIMEOUT_MS },
    );
    const summaryMd = result.text.trim();
    if (result.cancelled || !summaryMd) {
      return { status: "failed", error: "摘要生成被取消或返回为空" };
    }
    const now = nowIso();
    db.prepare(
      `INSERT INTO conversation_summary
        (conversation_id, through_message_id, through_rowid, summary_md,
         source_count, estimated_chars, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         through_message_id = excluded.through_message_id,
         through_rowid = excluded.through_rowid,
         summary_md = excluded.summary_md,
         source_count = excluded.source_count,
         estimated_chars = excluded.estimated_chars,
         model = excluded.model,
         updated_at = excluded.updated_at
       WHERE excluded.through_rowid > conversation_summary.through_rowid`,
    ).run(
      conversationId,
      olderEnd.id,
      olderEnd.rid,
      summaryMd,
      sourceCount,
      Array.from(summaryMd).length,
      config?.model ?? "injected",
      now,
      now,
    );
    const saved = readConversationSummary(db, conversationId);
    return saved
      ? { status: "created", summary: saved }
      : { status: "failed", error: "摘要写入失败" };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const inFlight = new Set<string>();

/** 在 Run 终态后触发异步摘要；同一个会话同一时间只跑一个。 */
export function queueConversationSummary(
  db: DB,
  conversationId: string,
  options: { streamer?: LlmStreamer; env?: Record<string, string | undefined> } = {},
): Promise<SummaryGenerationResult> | null {
  if (!historySummaryEnabled(options.env)) return null;
  if (inFlight.has(conversationId)) return null;
  inFlight.add(conversationId);
  return generateConversationSummary(db, conversationId, options).finally(() => {
    inFlight.delete(conversationId);
  });
}
