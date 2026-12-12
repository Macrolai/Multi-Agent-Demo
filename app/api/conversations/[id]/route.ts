import {
  deleteConversation,
  getConversation,
  setConversationArchived,
  updateConversationTitle,
} from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  const conversation = getConversation(getDb(), id);
  if (!conversation) return fail("conversation_not_found", "任务不存在", 404);
  return ok(conversation);
}

export async function PATCH(request: Request, { params }: Context) {
  const { id } = await params;
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");
  if (Object.prototype.hasOwnProperty.call(body, "project_id")) {
    return fail("immutable_field", "任务归属创建后不可变更", 400);
  }
  if (body.title !== undefined && typeof body.title !== "string") {
    return fail("invalid_title", "任务标题格式不正确", 400);
  }
  if (body.archived !== undefined && typeof body.archived !== "boolean") {
    return fail("invalid_archived", "归档状态格式不正确", 400);
  }
  const result = updateConversationTitle(getDb(), id, body.title as string | undefined);
  if (!result.ok) return fail(result.code, result.message, result.status);
  if (body.archived !== undefined) {
    const archived = setConversationArchived(getDb(), id, body.archived);
    if (!archived.ok) return fail(archived.code, archived.message, archived.status);
    return ok(archived.conversation);
  }
  return ok(result.conversation);
}

export async function DELETE(_request: Request, { params }: Context) {
  const { id } = await params;
  const result = deleteConversation(getDb(), id);
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok({ deleted: true });
}
