import { describe, expect, it, vi } from "vitest";
import { createDatabase } from "@/lib/db";
import { LlmRequestError } from "@/lib/llm";
import type { LlmStreamer } from "@/lib/llm";
import {
  MAX_MAX_TOKENS,
  clearLlmSettings,
  effectiveLlmConfig,
  publicLlmSettings,
  readLlmSettings,
  resolveTestConfig,
  saveLlmSettings,
  testLlmConnection,
} from "@/lib/settings";

const ENV = {
  ATOMS_LLM_BASE_URL: "https://env.example.com/v1",
  ATOMS_LLM_API_KEY: "env-secret-key",
  ATOMS_LLM_MODEL: "env-model",
  ATOMS_LLM_MAX_TOKENS: "4096",
};

describe("LLM settings persistence", () => {
  it("saves normalized settings and keeps the key out of the public payload", () => {
    const db = createDatabase(":memory:");
    const saved = saveLlmSettings(db, {
      baseUrl: "https://gateway.example.com/v1/",
      apiKey: "oc_very_secret_key_123456",
      model: "deepseek-chat",
      maxTokens: 12000,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const stored = readLlmSettings(db)!;
    expect(stored.baseUrl).toBe("https://gateway.example.com/v1");
    expect(stored.model).toBe("deepseek-chat");
    expect(stored.maxTokens).toBe(12000);
    expect(stored.apiKey).toBe("oc_very_secret_key_123456");

    const publicSettings = publicLlmSettings(db, {});
    expect(publicSettings.source).toBe("database");
    expect(publicSettings.hasApiKey).toBe(true);
    expect(publicSettings.apiKeyMasked).not.toContain("very_secret");
    expect(JSON.stringify(publicSettings)).not.toContain("oc_very_secret_key_123456");
    expect(Object.prototype.hasOwnProperty.call(publicSettings, "apiKey")).toBe(false);
  });

  it("validates base URL, model and max tokens", () => {
    const db = createDatabase(":memory:");
    expect(
      saveLlmSettings(db, { baseUrl: "not-a-url", model: "m", maxTokens: 8000 }),
    ).toMatchObject({ ok: false, code: "invalid_base_url" });
    expect(
      saveLlmSettings(db, {
        baseUrl: "https://gateway.example.com/v1",
        model: " ",
        maxTokens: 8000,
      }),
    ).toMatchObject({ ok: false, code: "invalid_model" });
    expect(
      saveLlmSettings(db, {
        baseUrl: "https://gateway.example.com/v1",
        model: "m",
        maxTokens: "not-a-number",
      }),
    ).toMatchObject({ ok: false, code: "invalid_max_tokens" });
  });

  it("clamps max tokens to the supported range", () => {
    const db = createDatabase(":memory:");
    const high = saveLlmSettings(db, {
      baseUrl: "https://gateway.example.com/v1",
      model: "m",
      maxTokens: 9_999_999,
    });
    expect(high.ok && high.settings.maxTokens).toBe(MAX_MAX_TOKENS);
    const low = saveLlmSettings(db, {
      baseUrl: "https://gateway.example.com/v1",
      model: "m",
      maxTokens: 10,
    });
    expect(low.ok && low.settings.maxTokens).toBe(512);
  });

  it("keeps the saved key when an update leaves the key blank", () => {
    const db = createDatabase(":memory:");
    saveLlmSettings(db, {
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "saved-key",
      model: "m1",
      maxTokens: 8000,
    });
    const updated = saveLlmSettings(db, {
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "",
      model: "m2",
      maxTokens: 8000,
    });
    expect(updated.ok).toBe(true);
    expect(readLlmSettings(db)?.apiKey).toBe("saved-key");
    expect(readLlmSettings(db)?.model).toBe("m2");
  });
});

describe("LLM settings priority", () => {
  it("prefers page settings over environment variables", () => {
    const db = createDatabase(":memory:");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });

    expect(effectiveLlmConfig(db, ENV)).toEqual({
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });
    expect(publicLlmSettings(db, ENV).source).toBe("database");
  });

  it("falls back to env and then to offline when no page settings exist", () => {
    const db = createDatabase(":memory:");
    expect(effectiveLlmConfig(db, ENV)).toEqual({
      baseUrl: "https://env.example.com/v1",
      apiKey: "env-secret-key",
      model: "env-model",
      maxTokens: 4096,
    });
    expect(publicLlmSettings(db, ENV)).toMatchObject({
      source: "env",
      baseUrl: "https://env.example.com/v1",
      model: "env-model",
      hasApiKey: true,
    });

    expect(effectiveLlmConfig(db, {})).toBeNull();
    expect(publicLlmSettings(db, {})).toMatchObject({ source: "none", hasApiKey: false });
  });

  it("returns to env fallback after clearing page settings", () => {
    const db = createDatabase(":memory:");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      model: "page-model",
      maxTokens: 8000,
    });
    clearLlmSettings(db);
    expect(publicLlmSettings(db, ENV).source).toBe("env");
    expect(effectiveLlmConfig(db, ENV)?.model).toBe("env-model");
  });

  it("reflects a newly saved configuration without a restart", () => {
    const db = createDatabase(":memory:");
    saveLlmSettings(db, {
      baseUrl: "https://one.example.com/v1",
      model: "model-one",
      maxTokens: 8000,
    });
    expect(effectiveLlmConfig(db, {})?.model).toBe("model-one");
    saveLlmSettings(db, {
      baseUrl: "https://two.example.com/v1",
      model: "model-two",
      maxTokens: 8000,
    });
    expect(effectiveLlmConfig(db, {})).toEqual({
      baseUrl: "https://two.example.com/v1",
      apiKey: "",
      model: "model-two",
      maxTokens: 8000,
    });
  });
});

describe("connectivity test resolution", () => {
  it("uses the draft, saved and environment key for the matching base URL", () => {
    const db = createDatabase(":memory:");
    saveLlmSettings(db, {
      baseUrl: "https://page.example.com/v1",
      apiKey: "page-key",
      model: "page-model",
      maxTokens: 8000,
    });

    expect(
      resolveTestConfig(
        db,
        { baseUrl: "https://page.example.com/v1", model: "draft-model" },
        ENV,
      ),
    ).toMatchObject({ ok: true, config: { apiKey: "page-key", model: "draft-model" } });

    expect(
      resolveTestConfig(db, { baseUrl: "https://env.example.com/v1", model: "env-model" }, ENV),
    ).toMatchObject({ ok: true, config: { apiKey: "env-secret-key" } });

    expect(
      resolveTestConfig(
        db,
        {
          baseUrl: "https://other.example.com/v1",
          model: "m",
          apiKey: "draft-key",
        },
        ENV,
      ),
    ).toMatchObject({ ok: true, config: { apiKey: "draft-key" } });
  });

  it("explains missing or invalid fields", () => {
    const db = createDatabase(":memory:");
    expect(resolveTestConfig(db, {}, {})).toMatchObject({ ok: false });
    expect(resolveTestConfig(db, { baseUrl: "nope", model: "m" }, {})).toMatchObject({
      ok: false,
      message: "Base URL 需为 http(s) 绝对地址",
    });
    expect(
      resolveTestConfig(db, { baseUrl: "https://x.example.com/v1", model: "" }, {}),
    ).toMatchObject({ ok: false, message: "请先填写模型名称" });
  });
});

describe("connectivity test", () => {
  it("reports success with latency and model", async () => {
    const streamer: LlmStreamer = {
      async stream() {
        return { text: "OK", thinking: "", cancelled: false };
      },
    };
    const result = await testLlmConnection(
      {
        baseUrl: "https://gateway.example.com/v1",
        apiKey: "secret",
        model: "test-model",
        maxTokens: 8000,
      },
      { streamer },
    );
    expect(result.ok).toBe(true);
    expect(result.model).toBe("test-model");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toBeUndefined();
  });

  it("maps gateway failures without exposing the key", async () => {
    const streamer: LlmStreamer = {
      async stream() {
        throw new LlmRequestError("bad key", { status: 401 });
      },
    };
    const result = await testLlmConnection(
      {
        baseUrl: "https://gateway.example.com/v1",
        apiKey: "super-secret-key",
        model: "test-model",
        maxTokens: 8000,
      },
      { streamer },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("鉴权失败");
    expect(result.error).not.toContain("super-secret-key");
  });
});
