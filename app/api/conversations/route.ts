import { createConversation, listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "20", 10);
  const projectId = url.searchParams.get("project_id");
  const excludeId = url.searchParams.get("exclude_id");
  const archivedParam = url.searchParams.get("archived");
  const archived =
    archivedParam === "only" || archivedParam === "all" ? archivedParam : "active";
  const conversations = listConversations(getDb(), {
    limit: Number.isFinite(limit) ? limit : 20,
    projectId,
    excludeId,
    archived,
  });
  return ok(conversations);
}

export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const result = createConversation(getDb(), {
    project_id: body.project_id,
    title: body.title,
  });
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok(result.conversation, 201);
}
