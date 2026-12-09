import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { requestStop } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const run = requestStop(getDb(), id);
  if (!run) return fail("run_not_found", "执行不存在", 404);
  return ok({ run });
}
