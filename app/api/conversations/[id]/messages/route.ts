import {
  getConversation,
  listRecentMessages,
} from "@/lib/conversations";
import {
  listMessageAttachments,
  listMessageContextRefs,
} from "@/lib/attachments";
import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";
import { startRunForConversation } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  const { id } = await params;
  const db = getDb();
  if (!getConversation(db, id)) {
    return fail("conversation_not_found", "任务不存在", 404);
  }
  const url = new URL(request.url);
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "10", 10);
  const before = url.searchParams.get("before");
  const page = listRecentMessages(db, id, {
    limit: Number.isFinite(limit) ? limit : 10,
    before,
  });
  const ids = page.items.map((message) => message.id);
  const attachments = listMessageAttachments(db, ids);
  const contextRefs = listMessageContextRefs(db, ids);
  const items = page.items.map((message) => ({
    ...message,
    attachments: attachments.get(message.id) ?? [],
    contextRefs: contextRefs.get(message.id) ?? [],
  }));
  return ok({ items, has_more: page.hasMore, total_before: page.totalBefore });
}

export async function POST(request: Request, { params }: Context) {
  const { id } = await params;
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const content = typeof body.content === "string" ? body.content : "";
  const rawAttachmentIds = Array.isArray(body.attachment_ids)
    ? body.attachment_ids.filter((value): value is string => typeof value === "string")
    : [];
  if (rawAttachmentIds.length > 5) {
    return fail("too_many_files", "单条消息最多 5 个附件", 400);
  }
  if (rawAttachmentIds.length > 0) {
    const placeholders = rawAttachmentIds.map(() => "?").join(",");
    const rows = getDb()
      .prepare(`SELECT size FROM attachment WHERE id IN (${placeholders})`)
      .all(...rawAttachmentIds) as { size: number }[];
    const total = rows.reduce((sum, row) => sum + row.size, 0);
    if (total > 10 * 1024 * 1024) {
      return fail("too_large_total", "附件总大小不能超过 10MB", 400);
    }
  }
  const result = startRunForConversation(getDb(), id, content, {
    attachmentIds: body.attachment_ids,
    contextRefIds: body.context_ref_ids,
    contextRefMessageIds: body.context_ref_message_ids,
    replyToMessageId: body.reply_to_message_id,
    contextPriority: body.context_priority,
    traceparent: request.headers.get("traceparent"),
  });
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok(
    {
      message_id: result.value.messageId,
      run_id: result.value.run.id,
      conversation: result.value.conversation,
      warnings: result.value.warnings,
    },
    201,
  );
}
