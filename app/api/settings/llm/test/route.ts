import { getDb } from "@/lib/db";
import { ok, readJson } from "@/lib/http";
import {
  resolveTestConfig,
  testLlmConnection,
  type TestLlmInput,
} from "@/lib/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function readTextField(
  body: Record<string, unknown>,
  camel: string,
  snake: string,
): string | undefined {
  const value = body[camel] ?? body[snake];
  return typeof value === "string" ? value : undefined;
}

export async function POST(request: Request) {
  const body = (await readJson(request)) ?? {};
  const rawMax = body.maxTokens ?? body.max_tokens;
  const input: TestLlmInput = {
    baseUrl: readTextField(body, "baseUrl", "base_url"),
    apiKey: readTextField(body, "apiKey", "api_key"),
    model: readTextField(body, "model", "model"),
    maxTokens:
      typeof rawMax === "number"
        ? rawMax
        : typeof rawMax === "string" && rawMax.trim()
          ? Number(rawMax)
          : undefined,
  };

  const resolved = resolveTestConfig(getDb(), input);
  if (!resolved.ok) {
    return ok({
      ok: false,
      latencyMs: 0,
      model: input.model?.trim() ?? "",
      error: resolved.message,
    });
  }

  const result = await testLlmConnection(resolved.config);
  return ok(result);
}
