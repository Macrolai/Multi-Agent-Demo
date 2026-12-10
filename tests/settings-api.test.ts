import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DELETE as clearLlmSettingsRoute,
  GET as getLlmSettingsRoute,
  PUT as saveLlmSettingsRoute,
} from "@/app/api/settings/llm/route";
import { POST as testLlmSettingsRoute } from "@/app/api/settings/llm/test/route";
import { resetDbForTests } from "@/lib/db";
import { cleanupTempRoots, makeTempRoot } from "./helpers";

let dbRoot = "";
const originalEnv = { ...process.env };

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const MANAGED_ENV = [
  "ATOMS_DB_PATH",
  "ATOMS_LLM_API_KEY",
  "ATOMS_LLM_BASE_URL",
  "ATOMS_LLM_MODEL",
  "ATOMS_LLM_MAX_TOKENS",
] as const;

beforeAll(() => {
  dbRoot = makeTempRoot("atoms-settings-api-");
  process.env.ATOMS_DB_PATH = path.join(dbRoot, "test.db");
  delete process.env.ATOMS_LLM_API_KEY;
  delete process.env.ATOMS_LLM_BASE_URL;
  delete process.env.ATOMS_LLM_MODEL;
  delete process.env.ATOMS_LLM_MAX_TOKENS;
});

afterAll(() => {
  for (const key of MANAGED_ENV) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetDbForTests();
  cleanupTempRoots();
});

describe("settings API", () => {
  it("saves and reads settings without returning the key", async () => {
    const saved = await saveLlmSettingsRoute(
      jsonRequest("http://localhost/api/settings/llm", "PUT", {
        baseUrl: "https://gateway.example.com/v1/",
        apiKey: "oc_super_secret_key",
        model: "deepseek-chat",
        maxTokens: 9000,
      }),
    );
    expect(saved.status).toBe(200);
    const payload = await saved.json();
    expect(payload.data).toMatchObject({
      source: "database",
      baseUrl: "https://gateway.example.com/v1",
      model: "deepseek-chat",
      maxTokens: 9000,
      hasApiKey: true,
    });
    expect(JSON.stringify(payload)).not.toContain("oc_super_secret_key");

    const read = await getLlmSettingsRoute();
    const readPayload = await read.json();
    expect(readPayload.data.hasApiKey).toBe(true);
    expect(JSON.stringify(readPayload)).not.toContain("oc_super_secret_key");
  });

  it("rejects invalid settings", async () => {
    const response = await saveLlmSettingsRoute(
      jsonRequest("http://localhost/api/settings/llm", "PUT", {
        baseUrl: "ftp://gateway.example.com/v1",
        model: "m",
      }),
    );
    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error.code).toBe("invalid_base_url");
  });

  it("returns actionable test failures without a configuration", async () => {
    const cleared = await clearLlmSettingsRoute();
    expect((await cleared.json()).data.source).toBe("none");

    const response = await testLlmSettingsRoute(
      jsonRequest("http://localhost/api/settings/llm/test", "POST", {}),
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data).toMatchObject({ ok: false, error: "请先填写 Base URL" });
    expect(JSON.stringify(payload)).not.toContain("secret");
  });

  it("rejects malformed test drafts before calling a provider", async () => {
    const response = await testLlmSettingsRoute(
      jsonRequest("http://localhost/api/settings/llm/test", "POST", {
        baseUrl: "not-a-url",
        model: "m",
      }),
    );
    const payload = await response.json();
    expect(payload.data).toMatchObject({
      ok: false,
      error: "Base URL 需为 http(s) 绝对地址",
    });
  });
});
