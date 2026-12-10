// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsView } from "@/components/settings-view";

const SAVED = {
  source: "database" as const,
  baseUrl: "https://gateway.example.com/v1",
  model: "deepseek-chat",
  maxTokens: 8000,
  hasApiKey: true,
  apiKeyMasked: "oc_••••56",
  envConfigured: false,
};

function response(data: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => data,
  } as Response;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("settings view", () => {
  it("loads settings, saves without echoing the key, and tests connectivity", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/settings/llm" && (!init?.method || init.method === "GET")) {
        return response({ data: SAVED });
      }
      if (url === "/api/settings/llm" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response({ data: { ...SAVED, model: body.model, baseUrl: body.baseUrl } });
      }
      if (url === "/api/settings/llm/test") {
        return response({ data: { ok: true, latencyMs: 42, model: "deepseek-chat" } });
      }
      return response({ error: { message: "unexpected" } }, false, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<SettingsView />);

    expect(await screen.findByDisplayValue("https://gateway.example.com/v1")).toBeInTheDocument();
    const keyInput = screen.getByLabelText(/API Key/) as HTMLInputElement;
    expect(keyInput.value).toBe("");
    expect(keyInput).toHaveAttribute("type", "password");
    expect(screen.getByText(/已保存：oc_/)).toBeInTheDocument();

    const model = screen.getByLabelText("模型");
    await user.clear(model);
    await user.type(model, "deepseek-reasoner");
    await user.click(screen.getByRole("button", { name: "保存配置" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("配置已保存"),
    );
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(putCall).toBeTruthy();
    const putBody = JSON.parse(String(putCall?.[1]?.body)) as Record<string, unknown>;
    expect(putBody).toMatchObject({
      baseUrl: "https://gateway.example.com/v1",
      model: "deepseek-reasoner",
      maxTokens: 8000,
    });
    expect(putBody.apiKey).toBeUndefined();
    expect((screen.getByLabelText(/API Key/) as HTMLInputElement).value).toBe("");

    await user.click(screen.getByRole("button", { name: "测试连通性" }));
    expect(await screen.findByText("连接成功 · 42ms · deepseek-chat")).toBeInTheDocument();
    const testCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/test"));
    const testBody = JSON.parse(String(testCall?.[1]?.body)) as Record<string, unknown>;
    expect(testBody.apiKey).toBeUndefined();
    expect(testBody.model).toBe("deepseek-reasoner");
  });

  it("shows an actionable test failure without the key", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/settings/llm") return response({ data: SAVED });
      if (url === "/api/settings/llm/test") {
        return response({
          data: {
            ok: false,
            latencyMs: 15,
            model: "deepseek-chat",
            error: "模型服务鉴权失败（API Key 无效或无权限）",
          },
        });
      }
      return response({ error: { message: "unexpected" } }, false, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<SettingsView />);

    await screen.findByDisplayValue("https://gateway.example.com/v1");
    await user.click(screen.getByRole("button", { name: "测试连通性" }));

    expect(
      await screen.findByText("连接失败：模型服务鉴权失败（API Key 无效或无权限）"),
    ).toBeInTheDocument();
    expect((screen.getByLabelText(/API Key/) as HTMLInputElement).value).toBe("");
    expect(screen.queryByText(/oc_very/)).not.toBeInTheDocument();
  });
});
