import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";
import { createSchedule, listSchedules } from "@/lib/schedules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return ok(listSchedules(getDb()));
}

export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");
  const result = createSchedule(getDb(), body);
  if (!result.ok) return fail(result.error.code, result.error.message, result.error.status);
  return ok(result.schedule, 201);
}
