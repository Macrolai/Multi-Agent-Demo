import { addUserMessage, getConversation, listMessages } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";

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
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
  return ok(listMessages(db, id, Number.isFinite(limit) ? limit : 100));
}

export async function POST(request: Request, { params }: Context) {
  const { id } = await params;
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const result = addUserMessage(getDb(), id, body.content);
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok({ message: result.message, conversation: result.conversation }, 201);
}
