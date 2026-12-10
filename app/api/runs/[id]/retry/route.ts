import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { createRun, executeRun, getRun, getRunDetail } from "@/lib/runs";
import { RunQuotaExceededError } from "@/lib/tenants";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  const original = getRun(db, id);
  if (!original) return fail("run_not_found", "执行不存在", 404);

  const legacyTrigger = db
    .prepare(
      "SELECT id FROM message WHERE run_id = ? AND sender_type = 'user' ORDER BY rowid ASC LIMIT 1",
    )
    .get(id) as { id: string } | undefined;
  const triggerMessageId = original.triggerMessageId ?? legacyTrigger?.id ?? null;
  let run;
  try {
    run = createRun(db, original.conversationId, original.userInput, {
      triggerType: "user",
      mode: original.mode,
      triggerMessageId,
    });
  } catch (error) {
    // T2：重试入口与正常发送使用同一配额/预算检查，不再绕过。
    if (error instanceof RunQuotaExceededError) {
      return fail(error.code, error.message, error.status);
    }
    throw error;
  }
  if (process.env.ATOMS_EXECUTOR_DISABLED !== "1") {
    void executeRun(db, run.id, { reuseContextFromRunId: id }).catch(() => {
      db.prepare("UPDATE run SET status = 'failed', finished_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        run.id,
      );
    });
  }
  return ok({ run, detail: getRunDetail(db, run.id) }, 201);
}
