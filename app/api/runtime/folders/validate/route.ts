import { getDb } from "@/lib/db";
import { allowedRootsFromEnv, validateFolderPath } from "@/lib/folders";
import { fail, ok, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const rawPath = typeof body.path === "string" ? body.path : "";
  const check = validateFolderPath(rawPath, {
    db: getDb(),
    allowedRoots: allowedRootsFromEnv(),
  });
  return ok({
    ok: check.ok,
    path: check.realPath ?? check.path,
    writable: check.writable,
    inside_allowed_root: check.insideAllowedRoot,
    marker: { exists: check.marker.exists, project_id: check.marker.projectId },
    errors: check.errors,
  });
}
