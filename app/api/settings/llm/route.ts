import { getDb } from "@/lib/db";
import { fail, ok, readJson } from "@/lib/http";
import {
  clearLlmSettings,
  publicLlmSettings,
  saveLlmSettings,
} from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return ok(publicLlmSettings(getDb()));
}

export async function PUT(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");
  const result = saveLlmSettings(getDb(), body);
  if (!result.ok) return fail(result.code, result.message, result.status);
  return ok(publicLlmSettings(getDb()));
}

export async function DELETE() {
  clearLlmSettings(getDb());
  return ok(publicLlmSettings(getDb()));
}
