import { deleteMessage } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 删除普通任务的一条消息，并级联清理其关联的云端产出。 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const result = deleteMessage(getDb(), id);
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok({ deleted_artifacts: result.deletedArtifacts });
}
