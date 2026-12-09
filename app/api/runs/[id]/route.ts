import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { getRunDetail } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const detail = getRunDetail(getDb(), id);
  if (!detail) return fail("run_not_found", "执行不存在", 404);
  return ok(detail);
}
