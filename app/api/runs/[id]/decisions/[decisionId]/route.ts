import { getDb } from "@/lib/db";
import { decideRun, getDecision } from "@/lib/decisions";
import { fail, ok, readJson } from "@/lib/http";
import { executeRun, getRun, getRunDetail } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 阶段 4：审批/策略决策。批准或拒绝后恢复执行器整理终态。 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; decisionId: string }> },
) {
  const { id, decisionId } = await params;
  const db = getDb();
  const run = getRun(db, id);
  if (!run) return fail("run_not_found", "执行不存在", 404);
  const decision = getDecision(db, decisionId);
  if (!decision || decision.runId !== id) {
    return fail("decision_not_found", "决策不存在", 404);
  }
  const body = (await readJson(request)) ?? {};
  const status = body.status;
  if (status !== "approved" && status !== "rejected") {
    return fail("invalid_status", "status 必须是 approved 或 rejected", 400);
  }
  const note = typeof body.note === "string" ? body.note : null;
  const result = decideRun(db, decisionId, {
    status,
    decidedBy: typeof body.decided_by === "string" ? body.decided_by : "human",
    note,
  });
  if (!result.ok) return fail(result.code, result.message, 409);

  if (process.env.ATOMS_EXECUTOR_DISABLED !== "1") {
    void executeRun(db, id).catch((error) => {
      console.error("decision resume failed", id, error);
    });
  }
  return ok({ decision: result.decision, run: getRun(db, id), detail: getRunDetail(db, id) });
}
