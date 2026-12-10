import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import { collectMetrics } from "@/lib/observability";
import { metricsToPrometheus } from "@/lib/prometheus";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const metrics = collectMetrics(getDb());
    const format = new URL(request.url).searchParams.get("format");
    if (format === "prometheus") {
      return new Response(metricsToPrometheus(metrics), {
        status: 200,
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }
    return ok(metrics);
  } catch (error) {
    console.error("metrics collection failed", error);
    return fail("metrics_unavailable", "指标暂时不可用", 500);
  }
}
