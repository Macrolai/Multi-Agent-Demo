import { getConversation } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { listRunsForConversation } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getConversation(db, id)) return fail("conversation_not_found", "任务不存在", 404);
  return ok(listRunsForConversation(db, id));
}
