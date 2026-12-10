import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { collectMetrics } from "@/lib/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return ok(collectMetrics(getDb()));
  } catch (error) {
    console.error("metrics collection failed", error);
    return fail("metrics_unavailable", "指标暂时不可用", 500);
  }
}
