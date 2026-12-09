import { saveAttachment } from "@/lib/attachments";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail("invalid_body", "请使用 multipart/form-data 上传附件");
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return fail("file_required", "缺少文件字段", 400);
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  const projectId = form.get("project_id");
  const conversationId = form.get("conversation_id");

  const result = saveAttachment(getDb(), {
    name: file.name,
    mime: file.type,
    buffer,
    projectId: typeof projectId === "string" && projectId ? projectId : null,
    conversationId: typeof conversationId === "string" && conversationId ? conversationId : null,
  });
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok(result.attachment, 201);
}
