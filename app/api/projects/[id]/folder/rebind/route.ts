import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";
import { rebindProject } from "@/lib/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const result = rebindProject(getDb(), id, {
    folder_path: body.folder_path,
    migrate: body.migrate,
  });
  if (!result.ok) {
    const first = result.errors[0];
    return fail(first.code, first.message, result.status);
  }
  return ok({
    project: result.project,
    migration: result.migration,
    warning: result.warning ?? null,
  });
}
