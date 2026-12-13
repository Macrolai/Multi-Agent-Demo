import { getArtifact } from "@/lib/artifacts";
import { getDb } from "@/lib/db";
import { parseFileBlocks } from "@/lib/file-blocks";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 会话内查看产出文件：内容来自已持久化的产物，项目与普通会话行为一致。 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const artifact = getArtifact(getDb(), id);
  if (!artifact) return fail("artifact_not_found", "产出不存在", 404);

  const requested = new URL(request.url).searchParams.get("path");
  if (!requested) return fail("invalid_path", "缺少文件路径", 400);

  const block = parseFileBlocks(artifact.contentMd).blocks.find(
    (item) => item.path === requested,
  );
  if (!block) return fail("file_not_found", "文件不存在", 404);

  return ok({
    path: block.path,
    content: block.content,
    size: Buffer.byteLength(block.content, "utf8"),
    storage: artifact.storage,
  });
}
