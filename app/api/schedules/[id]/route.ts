import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";
import {
  deleteSchedule,
  getSchedule,
  listScheduleRuns,
  updateSchedule,
} from "@/lib/schedules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  const { id } = await params;
  const db = getDb();
  const schedule = getSchedule(db, id);
  if (!schedule) return fail("schedule_not_found", "定时任务不存在", 404);
  return ok({ schedule, runs: listScheduleRuns(db, id) });
}

export async function PATCH(request: Request, { params }: Context) {
  const { id } = await params;
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");
  const result = updateSchedule(getDb(), id, body);
  if (!result.ok) return fail(result.error.code, result.error.message, result.error.status);
  return ok(result.schedule);
}

export async function DELETE(_request: Request, { params }: Context) {
  const { id } = await params;
  if (!deleteSchedule(getDb(), id)) {
    return fail("schedule_not_found", "定时任务不存在", 404);
  }
  return ok({ deleted: true });
}
