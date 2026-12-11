import { getDb } from "@/lib/db";
import { getRunGovernance } from "@/lib/governance";
import { fail, ok } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** T5：Run 治理视图（风险、升级、审批状态机、补偿、门禁）。 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const governance = getRunGovernance(getDb(), id);
  if (!governance) return fail("run_not_found", "执行不存在", 404);
  return ok(governance);
}
