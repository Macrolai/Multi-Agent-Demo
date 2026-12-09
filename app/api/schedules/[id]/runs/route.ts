import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { getSchedule, listScheduleRuns } from "@/lib/schedules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getSchedule(db, id)) return fail("schedule_not_found", "定时任务不存在", 404);
  return ok(listScheduleRuns(db, id));
}
