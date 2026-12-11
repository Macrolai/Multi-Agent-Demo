import {
  abandonCompensation,
  getCompensation,
  retryCompensation,
  runCompensations,
} from "@/lib/compensation";
import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";
import { getRun } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * T5：补偿失败/未知后的人工处置。
 * action=retry 重置重试预算并立即执行一次；action=abandon 保留现场并标记放弃。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; compensationId: string }> },
) {
  const { id, compensationId } = await params;
  const db = getDb();
  if (!getRun(db, id)) return fail("run_not_found", "执行不存在", 404);
  const action = getCompensation(db, compensationId);
  if (!action || action.runId !== id) {
    return fail("compensation_not_found", "补偿动作不存在", 404);
  }
  const body = (await readJson(request)) ?? {};
  const note = typeof body.note === "string" ? body.note : null;

  if (body.action === "retry") {
    const retried = retryCompensation(db, compensationId, { note });
    const result = await runCompensations(db, id);
    return ok({ action: retried, result });
  }
  if (body.action === "abandon") {
    const abandoned = abandonCompensation(db, compensationId, { note });
    return ok({ action: abandoned });
  }
  return fail("invalid_action", "action 必须是 retry 或 abandon", 400);
}
