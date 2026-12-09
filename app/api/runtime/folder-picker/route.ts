import { fail, ok } from "@/lib/http";
import { pickFolder } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const result = await pickFolder();
  if (result.kind === "cancelled") {
    return new Response(null, { status: 204 });
  }
  if (result.kind === "unavailable") {
    return fail("picker_unavailable", result.message, 501);
  }
  return ok({ path: result.path });
}
