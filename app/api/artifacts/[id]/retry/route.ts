import { rebuildProjectReadme, retryArtifact } from "@/lib/artifacts";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const artifact = await retryArtifact(db, id);
  if (!artifact) return fail("artifact_not_found", "产出不存在", 404);
  // 普通会话产出存于服务端，没有项目 README 需要重建。
  if (artifact.projectId) rebuildProjectReadme(db, artifact.projectId);
  return ok(artifact);
}
