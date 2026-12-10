import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { createOpenAIStreamer, describeLlmError, llmConfig } from "@/lib/llm";
import type { LlmConfig, LlmStreamer } from "@/lib/llm";

export const LLM_SETTINGS_KEY = "llm_config";
export const DEFAULT_MAX_TOKENS = 8000;
export const MIN_MAX_TOKENS = 512;
export const MAX_MAX_TOKENS = 32_000;

export interface LlmSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: number;
  updatedAt: string;
}

export interface PublicLlmSettings {
  source: "database" | "env" | "none";
  baseUrl: string | null;
  model: string | null;
  maxTokens: number;
  hasApiKey: boolean;
  apiKeyMasked: string | null;
  envConfigured: boolean;
}

export type SaveLlmSettingsResult =
  | { ok: true; settings: LlmSettings }
  | { ok: false; code: string; message: string; status: number };

type EnvLike = Record<string, string | undefined>;

export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function validBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function clampMaxTokens(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), MIN_MAX_TOKENS), MAX_MAX_TOKENS);
}

export function readLlmSettings(db: DB): LlmSettings | null {
  const row = db
    .prepare("SELECT value, updated_at FROM app_setting WHERE key = ?")
    .get(LLM_SETTINGS_KEY) as { value: string; updated_at: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<LlmSettings>;
    if (
      typeof parsed.baseUrl !== "string" ||
      typeof parsed.apiKey !== "string" ||
      typeof parsed.model !== "string" ||
      typeof parsed.maxTokens !== "number"
    ) {
      return null;
    }
    return {
      baseUrl: parsed.baseUrl,
      apiKey: parsed.apiKey,
      model: parsed.model,
      maxTokens: parsed.maxTokens,
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

function readString(
  input: Record<string, unknown>,
  camel: string,
  snake: string,
): string | undefined {
  const value = input[camel] ?? input[snake];
  return typeof value === "string" ? value : undefined;
}

export function saveLlmSettings(
  db: DB,
  input: Record<string, unknown>,
): SaveLlmSettingsResult {
  const existing = readLlmSettings(db);
  const rawBaseUrl = readString(input, "baseUrl", "base_url") ?? existing?.baseUrl ?? "";
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  if (!validBaseUrl(baseUrl)) {
    return {
      ok: false,
      code: "invalid_base_url",
      message: "Base URL 需为 http(s) 绝对地址",
      status: 400,
    };
  }

  const model = (readString(input, "model", "model") ?? existing?.model ?? "").trim();
  if (!model || Array.from(model).length > 200) {
    return {
      ok: false,
      code: "invalid_model",
      message: "模型名称需为 1–200 个字符",
      status: 400,
    };
  }

  const rawKey = readString(input, "apiKey", "api_key");
  if (rawKey !== undefined && rawKey.length > 500) {
    return {
      ok: false,
      code: "invalid_api_key",
      message: "API Key 长度不能超过 500 个字符",
      status: 400,
    };
  }
  const apiKey = (rawKey?.trim() ?? "") || existing?.apiKey || "";

  const rawMax = input.maxTokens ?? input.max_tokens;
  let maxTokens = existing?.maxTokens ?? DEFAULT_MAX_TOKENS;
  if (rawMax !== undefined && rawMax !== null && rawMax !== "") {
    const parsed = typeof rawMax === "number" ? rawMax : Number(rawMax);
    if (!Number.isFinite(parsed)) {
      return {
        ok: false,
        code: "invalid_max_tokens",
        message: `Max Tokens 需为 ${MIN_MAX_TOKENS}–${MAX_MAX_TOKENS} 的整数`,
        status: 400,
      };
    }
    maxTokens = clampMaxTokens(parsed, DEFAULT_MAX_TOKENS);
  }

  const updatedAt = nowIso();
  const settings: LlmSettings = { baseUrl, apiKey, model, maxTokens, updatedAt };
  db.prepare(
    `INSERT INTO app_setting (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(LLM_SETTINGS_KEY, JSON.stringify(settings), updatedAt);
  return { ok: true, settings };
}

export function clearLlmSettings(db: DB): void {
  db.prepare("DELETE FROM app_setting WHERE key = ?").run(LLM_SETTINGS_KEY);
}

function maskApiKey(key: string): string {
  if (key.length <= 8) return "••••••";
  return `${key.slice(0, 3)}••••${key.slice(-2)}`;
}

export function publicLlmSettings(db: DB, env: EnvLike = process.env): PublicLlmSettings {
  const page = readLlmSettings(db);
  const envConfig = llmConfig(env);
  if (page) {
    return {
      source: "database",
      baseUrl: page.baseUrl,
      model: page.model,
      maxTokens: page.maxTokens,
      hasApiKey: Boolean(page.apiKey),
      apiKeyMasked: page.apiKey ? maskApiKey(page.apiKey) : null,
      envConfigured: Boolean(envConfig),
    };
  }
  if (envConfig) {
    return {
      source: "env",
      baseUrl: envConfig.baseUrl,
      model: envConfig.model,
      maxTokens: envConfig.maxTokens,
      hasApiKey: Boolean(envConfig.apiKey),
      apiKeyMasked: null,
      envConfigured: true,
    };
  }
  return {
    source: "none",
    baseUrl: null,
    model: null,
    maxTokens: DEFAULT_MAX_TOKENS,
    hasApiKey: false,
    apiKeyMasked: null,
    envConfigured: false,
  };
}

/** 页面配置优先；页面未配置时回退 ATOMS_LLM_* 环境变量。 */
export function effectiveLlmConfig(db: DB, env: EnvLike = process.env): LlmConfig | null {
  const page = readLlmSettings(db);
  if (page) {
    return {
      apiKey: page.apiKey,
      baseUrl: page.baseUrl,
      model: page.model,
      maxTokens: page.maxTokens,
    };
  }
  return llmConfig(env);
}

export interface TestLlmInput {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  maxTokens?: number;
}

export type ResolveTestResult =
  | { ok: true; config: LlmConfig }
  | { ok: false; message: string };

/** 连通性测试可测试表单草稿；未填 Key 时复用同一 Base URL 的已保存/环境密钥。 */
export function resolveTestConfig(
  db: DB,
  input: TestLlmInput,
  env: EnvLike = process.env,
): ResolveTestResult {
  const page = readLlmSettings(db);
  const envConfig = llmConfig(env);
  const baseUrl = normalizeBaseUrl(
    input.baseUrl?.trim() || page?.baseUrl || envConfig?.baseUrl || "",
  );
  const model = (input.model?.trim() || page?.model || envConfig?.model || "").trim();
  if (!baseUrl) return { ok: false, message: "请先填写 Base URL" };
  if (!validBaseUrl(baseUrl)) {
    return { ok: false, message: "Base URL 需为 http(s) 绝对地址" };
  }
  if (!model) return { ok: false, message: "请先填写模型名称" };

  let apiKey = input.apiKey?.trim() ?? "";
  if (!apiKey) {
    if (page && baseUrl === normalizeBaseUrl(page.baseUrl)) apiKey = page.apiKey;
    else if (envConfig && baseUrl === normalizeBaseUrl(envConfig.baseUrl)) {
      apiKey = envConfig.apiKey;
    }
  }
  const rawMax = input.maxTokens ?? page?.maxTokens ?? envConfig?.maxTokens ?? DEFAULT_MAX_TOKENS;
  return {
    ok: true,
    config: {
      apiKey,
      baseUrl,
      model,
      maxTokens: clampMaxTokens(rawMax, DEFAULT_MAX_TOKENS),
    },
  };
}

export interface LlmConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  error?: string;
}

/** 真实发起一次流式 Chat Completions，复用现有错误映射；错误信息不含密钥。 */
export async function testLlmConnection(
  config: LlmConfig,
  options: { streamer?: LlmStreamer } = {},
): Promise<LlmConnectionTestResult> {
  const testConfig: LlmConfig = {
    ...config,
    maxTokens: Math.min(config.maxTokens, 256),
  };
  const startedAt = Date.now();
  try {
    const streamer = options.streamer ?? createOpenAIStreamer(testConfig);
    await streamer.stream(
      { system: "你是连接测试助手。", prompt: "只回复 OK 两个字符。" },
      { sessionId: "settings-connectivity-test", timeoutMs: 20_000 },
    );
    return { ok: true, latencyMs: Date.now() - startedAt, model: testConfig.model };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      model: testConfig.model,
      error: describeLlmError(error),
    };
  }
}
