import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chatCompletionsUrl,
  createOpenAIStreamer,
  generateWorkerOutput,
} from "@/lib/llm";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function data(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

const CONFIG = {
  apiKey: "secret-key",
  baseUrl: "https://gateway.example.com/v1",
  model: "test-model",
  maxTokens: 1234,
};

describe("OpenAI-compatible streamer", () => {
  it("streams reasoning and content into the unified result", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        data({ choices: [{ delta: { reasoning_content: "先分析目标" } }] }),
        data({ choices: [{ delta: { content: "## 结论\n" } }] }),
        data({ choices: [{ delta: { content: [{ type: "text", text: "正文" }] } }] }),
        "data: [DONE]\n\n",
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const thinking: string[] = [];
    const deltas: string[] = [];

    const result = await createOpenAIStreamer(CONFIG).stream(
      { system: "SYS", prompt: "PROMPT" },
      {
        onThinking: (text) => thinking.push(text),
        onDelta: (text) => deltas.push(text),
        sessionId: "conv_test_1",
      },
    );

    expect(result).toEqual({
      text: "## 结论\n正文",
      thinking: "先分析目标",
      cancelled: false,
    });
    expect(thinking).toEqual(["先分析目标"]);
    expect(deltas).toEqual(["## 结论\n", "正文"]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://gateway.example.com/v1/chat/completions");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer secret-key",
    );
    expect((init.headers as Record<string, string>)["x-opencode-session"]).toBe(
      "conv_test_1",
    );
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "test-model",
      stream: true,
      max_tokens: 1234,
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "PROMPT" },
      ],
    });
  });

  it("accepts alternate reasoning fields and keyless local endpoints", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        data({ choices: [{ delta: { reasoning: "另一种思考字段" } }] }),
        data({ choices: [{ delta: { content: "正文" } }] }),
        "data: [DONE]\n\n",
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createOpenAIStreamer({
      ...CONFIG,
      apiKey: "",
      baseUrl: "http://127.0.0.1:11434/v1/",
    }).stream({ system: "SYS", prompt: "PROMPT" }, {});

    expect(result.thinking).toBe("另一种思考字段");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("stops the stream when the run is cancelled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          data({ choices: [{ delta: { content: "第一段" } }] }),
          data({ choices: [{ delta: { content: "第二段" } }] }),
          "data: [DONE]\n\n",
        ]),
      ),
    );
    let checks = 0;

    const result = await createOpenAIStreamer(CONFIG).stream(
      { system: "SYS", prompt: "PROMPT" },
      {
        isCancelled: () => {
          checks += 1;
          return checks > 1;
        },
      },
    );

    expect(result.cancelled).toBe(true);
    expect(result.text).toBe("第一段");
  });

  it("stops promptly when cancellation arrives during a pending stream read", async () => {
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              data({ choices: [{ delta: { reasoning_content: "先分析" } }] }) +
                data({ choices: [{ delta: { content: "第一段" } }] }),
            ),
          );
        },
        pull() {
          return new Promise<void>(() => {});
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    let cancelled = false;
    setTimeout(() => {
      cancelled = true;
    }, 50);

    const result = await Promise.race([
      createOpenAIStreamer(CONFIG).stream(
        { system: "SYS", prompt: "PROMPT" },
        { isCancelled: () => cancelled },
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("stream cancellation timed out")), 1_000);
      }),
    ]);

    expect(result).toEqual({
      text: "第一段",
      thinking: "先分析",
      cancelled: true,
    });
  });

  it("rejects with a typed error when the gateway returns an error payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([data({ error: { message: "quota exceeded" } })]),
      ),
    );

    await expect(
      createOpenAIStreamer(CONFIG).stream({ system: "SYS", prompt: "PROMPT" }, {}),
    ).rejects.toMatchObject({ name: "LlmRequestError", message: "quota exceeded" });
  });

  it("maps HTTP auth failures onto the offline fallback", async () => {
    vi.stubEnv("ATOMS_LLM_API_KEY", "bad-key");
    vi.stubEnv("ATOMS_LLM_MODEL", "test-model");
    vi.stubEnv("ATOMS_LLM_BASE_URL", "https://gateway.example.com/v1");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const reply = await generateWorkerOutput({
      agent: "mark",
      goal: "优化登录页",
      project: null,
    });

    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://gateway.example.com/v1/chat/completions",
    );
    expect(reply.source).toBe("fallback");
    expect(reply.error).toContain("鉴权失败");
    expect(reply.text).toContain("## 需求说明");
    errorSpy.mockRestore();
  });
  it("forwards the conversation session id through the generation wrapper", async () => {
    vi.stubEnv("ATOMS_LLM_BASE_URL", "https://gateway.example.com/v1");
    vi.stubEnv("ATOMS_LLM_API_KEY", "test-key");
    vi.stubEnv("ATOMS_LLM_MODEL", "test-model");
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        data({ choices: [{ delta: { content: "正文" } }] }),
        "data: [DONE]\n\n",
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const reply = await generateWorkerOutput(
      { agent: "mark", goal: "优化登录页", project: null },
      { sessionId: "conv_abc" },
    );

    expect(reply.source).toBe("llm");
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)["x-opencode-session"]).toBe(
      "conv_abc",
    );
  });
});

describe("chat completions URL", () => {
  it("normalizes base URLs and keeps full endpoints intact", () => {
    expect(chatCompletionsUrl("https://api.openai.com/v1/")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(chatCompletionsUrl("https://gw.example.com/chat/completions")).toBe(
      "https://gw.example.com/chat/completions",
    );
    expect(chatCompletionsUrl(null)).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
  });
});
