import { getDb } from "@/lib/db";
import { createProject, listProjects } from "@/lib/projects";
import { fail, ok, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request?: Request) {
  const archivedParam = request
    ? new URL(request.url).searchParams.get("archived")
    : null;
  const archived =
    archivedParam === "only" || archivedParam === "all" ? archivedParam : "active";
  const projects = listProjects(getDb(), { archived });
  return ok(projects);
}

export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const result = createProject(getDb(), body);
  if (!result.ok) {
    const first = result.errors[0];
    const status = first.code === "duplicate_name" ? 409 : 400;
    return fail(first.code, first.message, status);
  }
  return ok(result.project, 201);
}
