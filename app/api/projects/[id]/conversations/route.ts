import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { getProject } from "@/lib/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getProject(db, id)) return fail("project_not_found", "项目不存在", 404);
  const conversations = listConversations(db, { projectId: id, limit: 500 });
  return ok(conversations);
}
