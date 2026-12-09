import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { runSchedule } from "@/lib/schedules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const result = await runSchedule(getDb(), id);
  if (!result) return fail("schedule_not_found", "定时任务不存在", 404);
  return ok(result);
}
