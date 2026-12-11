import { runCompensations, enqueueRunCompensations } from "@/lib/compensation";
import { getDb } from "@/lib/db";
import { loadRunContextBundle } from "@/lib/context";
import { fail, ok, readJson } from "@/lib/http";
import { createRunPlan } from "@/lib/planning";
import { replacePlan } from "@/lib/plans";
import { executeRun, getRun, getRunDetail } from "@/lib/runs";
import { effectiveLlmConfig } from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 阶段 4：有界重规划。生成新计划版本并替换未开始任务，随后恢复执行。 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const run = getRun(db, id);
  if (!run) return fail("run_not_found", "执行不存在", 404);
  if (run.status === "done" || run.status === "cancelled") {
    return fail("run_not_replannable", "已完成或已取消的执行不能重规划", 409);
  }
  if (run.cancelRequested) {
    return fail("run_cancelled", "执行已被用户停止", 409);
  }

  const body = (await readJson(request)) ?? {};
  const feedback = typeof body.feedback === "string" ? body.feedback : "";
  const contextText = loadRunContextBundle(db, id)?.renderedText;
  const plan = await createRunPlan(run.userInput, {
    config: effectiveLlmConfig(db),
    contextText,
    feedback: feedback || undefined,
  });
  if (plan.kind !== "decompose") {
    return fail("replan_not_decomposable", "重新规划没有产生可执行任务", 422);
  }

  const replaced = replacePlan(db, {
    runId: id,
    plan,
    reason: feedback.trim() || "手动重规划",
  });
  if (!replaced.ok) {
    // T3：任务信封不合规属于请求内容问题，不是状态冲突。
    return fail(
      replaced.code,
      replaced.message,
      replaced.code === "task_envelope_invalid" ? 422 : 409,
      replaced.issues,
    );
  }

  if (process.env.ATOMS_EXECUTOR_DISABLED !== "1") {
    // T5：重规划替换的未完成任务也走同一补偿账本。
    try {
      enqueueRunCompensations(db, { runId: id, reason: "plan_replaced" });
      await runCompensations(db, id);
    } catch (error) {
      console.error("replan compensation failed", id, error);
    }
    void executeRun(db, id).catch((error) => {
      console.error("replanned run execution failed", id, error);
    });
  }
  return ok({
    run: getRun(db, id),
    detail: getRunDetail(db, id),
    planVersion: replaced.version,
  });
}
