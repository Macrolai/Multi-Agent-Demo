import {
  getConversation,
  listRecentMessages,
} from "@/lib/conversations";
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
  return ok({ items: page.items, has_more: page.hasMore, total_before: page.totalBefore });
}

export async function POST(request: Request, { params }: Context) {
  const { id } = await params;
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const content = typeof body.content === "string" ? body.content : "";
  const result = startRunForConversation(getDb(), id, content);
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok(
    {
      message_id: result.value.messageId,
      run_id: result.value.run.id,
      conversation: result.value.conversation,
      warnings: [],
    },
    201,
  );
}
