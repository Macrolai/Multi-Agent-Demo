import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { getRun, getRunDetail } from "@/lib/runs";
import { buildTraceparent } from "@/lib/tracing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 阶段 4：单次 Run 的 trace 视图，OTel/Collector 可按 trace_id 关联。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  const { runId } = await params;
  const db = getDb();
  const run = getRun(db, runId);
  if (!run) return fail("run_not_found", "执行不存在", 404);
  const detail = getRunDetail(db, runId)!;
  return ok({
    traceId: run.traceId,
    traceparent: buildTraceparent(run.traceId),
    run: {
      id: run.id,
      status: run.status,
      tenantId: run.tenantId,
      planVersion: run.planVersion,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    },
    tasks: detail.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      assigneeKey: task.assigneeKey,
      planVersion: task.planVersion,
      requiresApproval: task.requiresApproval,
      attemptCount: task.attemptCount,
    })),
    attempts: detail.attempts.map((attempt) => ({
      id: attempt.id,
      taskId: attempt.taskId,
      attemptNo: attempt.attemptNo,
      status: attempt.status,
      errorClass: attempt.errorClass,
      workerId: attempt.workerId,
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt,
    })),
    messages: detail.messages,
    decisions: detail.decisions,
    compensations: detail.compensations,
    events: detail.events.slice(-200),
  });
}
