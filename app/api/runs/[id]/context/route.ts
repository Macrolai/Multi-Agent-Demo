import { getRunContextView } from "@/lib/context";
import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { getRun } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  const db = getDb();
  if (!getRun(db, id)) return fail("run_not_found", "执行不存在", 404);
  const context = getRunContextView(db, id);
  if (!context) return fail("context_not_found", "该 Run 没有上下文快照", 404);
  return ok(context);
}
