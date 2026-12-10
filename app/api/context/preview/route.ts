import { getConversation } from "@/lib/conversations";
import {
  buildDraftContext,
  contextBundleToView,
  parseContextPriority,
  type ContextDraftInput,
} from "@/lib/context";
import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");
  const db = getDb();

  const conversationId =
    typeof body.conversation_id === "string" && body.conversation_id.trim()
      ? body.conversation_id.trim()
      : null;
  if (conversationId && !getConversation(db, conversationId)) {
    return fail("conversation_not_found", "任务不存在", 404);
  }

  const attachmentIds = Array.isArray(body.attachment_ids)
    ? body.attachment_ids
        .filter((value): value is string => typeof value === "string")
        .slice(0, 5)
    : [];
  if (attachmentIds.length > 0) {
    const placeholders = attachmentIds.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT id, conversation_id, message_id, status FROM attachment WHERE id IN (${placeholders})`,
      )
      .all(...attachmentIds) as {
      id: string;
      conversation_id: string | null;
      message_id: string | null;
      status: string;
    }[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of attachmentIds) {
      const row = byId.get(id);
      if (!row || row.status !== "ready" || row.message_id) {
        return fail("invalid_attachment", `附件不可用于预览：${id}`, 400);
      }
      if (conversationId && row.conversation_id && row.conversation_id !== conversationId) {
        return fail("invalid_attachment", `附件不属于当前任务：${id}`, 400);
      }
    }
  }

  const refConversationIds = Array.isArray(body.context_ref_ids)
    ? body.context_ref_ids
        .filter((value): value is string => typeof value === "string")
        .filter((id) => id !== conversationId)
        .slice(0, 3)
    : [];
  for (const refId of refConversationIds) {
    if (!getConversation(db, refId)) {
      return fail("ref_not_found", "引用的任务不存在", 400);
    }
  }

  const messageRefIds = Array.isArray(body.context_ref_message_ids)
    ? body.context_ref_message_ids
        .filter((value): value is string => typeof value === "string")
        .slice(0, 10)
    : [];
  for (const refId of messageRefIds) {
    if (!db.prepare("SELECT 1 FROM message WHERE id = ?").get(refId)) {
      return fail("ref_message_not_found", "引用的消息不存在", 400);
    }
  }

  const quoteMessageId =
    typeof body.reply_to_message_id === "string" && body.reply_to_message_id.trim()
      ? body.reply_to_message_id.trim()
      : null;
  if (quoteMessageId && conversationId) {
    const target = db
      .prepare("SELECT conversation_id FROM message WHERE id = ?")
      .get(quoteMessageId) as { conversation_id: string } | undefined;
    if (!target || target.conversation_id !== conversationId) {
      return fail("quote_not_found", "引用回复的目标消息不属于当前任务", 400);
    }
  }

  const input: ContextDraftInput = {
    conversationId,
    attachmentIds,
    refConversationIds,
    messageRefIds,
    quoteMessageId,
  };
  const bundle = buildDraftContext(db, input, {
    priority: parseContextPriority(body.context_priority),
  });
  return ok(contextBundleToView(bundle, "preview"));
}
