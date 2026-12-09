import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { getProject, verifyProject } from "@/lib/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const status = verifyProject(db, id);
  if (status === null) return fail("project_not_found", "项目不存在", 404);
  const project = getProject(db, id);
  return ok({
    folder_status: status,
    last_verified_at: project?.lastVerifiedAt ?? null,
  });
}
