import { getDb } from "@/lib/db";
import {
  applyRunAcceptanceGate,
  applyTaskAcceptanceGate,
  EvidenceValidationError,
  getEvidenceChain,
  recordEvidence,
  type EvidenceKind,
  type EvidenceResult,
  type EvidenceSourceLevel,
} from "@/lib/evidence";
import { fail, ok, readJson } from "@/lib/http";
import { getRun } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** T4：按 Run → Task → Attempt 查询证据链，同时返回门禁结果与摘要校验。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const chain = getEvidenceChain(getDb(), id);
  if (!chain) return fail("run_not_found", "执行不存在", 404);
  return ok(chain);
}

/**
 * 记录一条外部事实（测试/构建/截图/独立验证）。证据只追加，不覆盖；
 * evidence_key 相同的重放返回原记录。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getRun(db, id)) return fail("run_not_found", "执行不存在", 404);

  const body = (await readJson(request)) ?? {};
  const kind = body.kind;
  const sourceLevel = body.source_level;
  const collector = body.collector;
  if (typeof kind !== "string" || typeof sourceLevel !== "string") {
    return fail("invalid_evidence", "kind 与 source_level 为必填字段", 400);
  }
  if (typeof collector !== "string" || collector.trim().length === 0) {
    return fail("invalid_evidence", "collector 为必填字段", 400);
  }

  try {
    const record = recordEvidence(db, {
      runId: id,
      taskId: typeof body.task_id === "string" ? body.task_id : null,
      attemptId: typeof body.attempt_id === "string" ? body.attempt_id : null,
      kind: kind as EvidenceKind,
      sourceLevel: sourceLevel as EvidenceSourceLevel,
      result:
        typeof body.result === "string" ? (body.result as EvidenceResult) : undefined,
      collector,
      command: typeof body.command === "string" ? body.command : null,
      exitCode: typeof body.exit_code === "number" ? body.exit_code : null,
      summary: typeof body.summary === "string" ? body.summary : null,
      content: typeof body.content === "string" ? body.content : null,
      uri: typeof body.uri === "string" ? body.uri : null,
      metadata:
        body.metadata && typeof body.metadata === "object"
          ? (body.metadata as Record<string, unknown>)
          : {},
      evidenceKey: typeof body.evidence_key === "string" ? body.evidence_key : null,
      correlationId:
        typeof body.correlation_id === "string" ? body.correlation_id : null,
      collectedAt: typeof body.collected_at === "string" ? body.collected_at : null,
    });

    const taskGate =
      record.taskId !== null ? applyTaskAcceptanceGate(db, record.taskId) : null;
    const runGate = applyRunAcceptanceGate(db, id);
    return ok({ record, taskGate, runGate });
  } catch (error) {
    if (error instanceof EvidenceValidationError) {
      return fail(error.code, error.message, 400, { issues: error.issues });
    }
    throw error;
  }
}
