import { getArtifact } from "@/lib/artifacts";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const artifact = getArtifact(getDb(), id);
  if (!artifact) return fail("artifact_not_found", "产出不存在", 404);
  return ok(artifact);
}
