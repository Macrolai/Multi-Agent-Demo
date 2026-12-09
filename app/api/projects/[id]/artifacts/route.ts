import { listArtifacts } from "@/lib/artifacts";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { getProject } from "@/lib/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getProject(db, id)) return fail("project_not_found", "项目不存在", 404);
  const runId = new URL(request.url).searchParams.get("run_id");
  return ok(listArtifacts(db, id, { runId }));
}
