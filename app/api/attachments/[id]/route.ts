import { deleteAttachment, getAttachment } from "@/lib/attachments";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  const attachment = getAttachment(getDb(), id);
  if (!attachment) return fail("attachment_not_found", "附件不存在", 404);
  return ok(attachment);
}

export async function DELETE(_request: Request, { params }: Context) {
  const { id } = await params;
  const result = deleteAttachment(getDb(), id);
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok({ deleted: true });
}
