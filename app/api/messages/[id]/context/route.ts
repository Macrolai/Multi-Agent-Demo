import {
  buildContextBundleForMessage,
  contextBundleToView,
  getMessageContextView,
} from "@/lib/context";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  const db = getDb();
  const message = db.prepare("SELECT id FROM message WHERE id = ?").get(id) as
    | { id: string }
    | undefined;
  if (!message) return fail("message_not_found", "消息不存在", 404);

  const snapshot = getMessageContextView(db, id);
  if (snapshot) {
    return ok({ messageId: id, snapshot: true, context: snapshot });
  }

  // 旧消息没有发送时快照：实时重建用于审计，明确标记来源。
  const live = contextBundleToView(buildContextBundleForMessage(db, id), "live");
  return ok({ messageId: id, snapshot: false, context: live });
}
