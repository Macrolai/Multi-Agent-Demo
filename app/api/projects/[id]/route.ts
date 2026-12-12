import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";
import { deleteProject, getProject, setProjectArchived, updateProject } from "@/lib/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  const project = getProject(getDb(), id);
  if (!project) return fail("project_not_found", "项目不存在", 404);
  return ok(project);
}

export async function PATCH(request: Request, { params }: Context) {
  const { id } = await params;
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");
  if (body.archived !== undefined && typeof body.archived !== "boolean") {
    return fail("invalid_archived", "归档状态格式不正确", 400);
  }

  const result = updateProject(getDb(), id, {
    name: body.name,
    description: body.description,
  });
  if (!result.ok) return fail(result.code, result.message, result.status);
  if (body.archived !== undefined) {
    const archived = setProjectArchived(getDb(), id, body.archived);
    if (!archived.ok) return fail(archived.code, archived.message, archived.status);
    return ok(archived.project);
  }
  return ok(result.project);
}

export async function DELETE(_request: Request, { params }: Context) {
  const { id } = await params;
  const result = deleteProject(getDb(), id);
  if (!result.ok) {
    return fail(result.code ?? "project_not_found", result.message ?? "删除失败", result.status ?? 404);
  }
  return ok({ deleted: true });
}
