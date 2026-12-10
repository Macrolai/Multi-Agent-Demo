import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { countArchivedEvents, listArchivedRunEvents } from "@/lib/archive";
import { getRun } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 归档审计：不带 run_id 返回归档计数；带 run_id 返回该 Run 的归档事件。 */
export async function GET(request: Request) {
  const db = getDb();
  const url = new URL(request.url);
  const runId = url.searchParams.get("run_id");
  if (!runId) return ok({ archivedEvents: countArchivedEvents(db) });
  if (!getRun(db, runId)) return fail("run_not_found", "执行不存在", 404);
  return ok({
    runId,
    archivedEvents: countArchivedEvents(db),
    events: listArchivedRunEvents(db, runId),
  });
}
