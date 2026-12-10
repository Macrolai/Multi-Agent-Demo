import { getDb } from "@/lib/db";
import { fail, ok } from "@/lib/http";
import {
  currentPeriod,
  getTenant,
  getTenantUsage,
  listTenants,
  usagePercent,
} from "@/lib/tenants";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 阶段 4：租户配额与成本用量。 */
export async function GET(request: Request) {
  const db = getDb();
  const url = new URL(request.url);
  const tenantId = url.searchParams.get("tenant_id");
  if (tenantId) {
    const tenant = getTenant(db, tenantId);
    if (!tenant) return fail("tenant_not_found", "租户不存在", 404);
    const usage = getTenantUsage(db, tenantId, currentPeriod());
    return ok({ tenant, usage, usagePercent: usagePercent(usage, tenant) });
  }
  return ok({
    period: currentPeriod(),
    tenants: listTenants(db).map((tenant) => {
      const usage = getTenantUsage(db, tenant.id, currentPeriod());
      return { tenant, usage, usagePercent: usagePercent(usage, tenant) };
    }),
  });
}
