import { LlmRequestError } from "./errors";
import type { LlmConfig, LlmStreamer, LlmStreamResult } from "./types";

const REQUEST_TIMEOUT_MS = 120_000;

export function chatCompletionsUrl(baseUrl: string | null): string {
  const base = (baseUrl?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  return /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
}

/** 兼容 OpenAI Chat Completions 的供应商把思考放在不同的 delta 字段里。 */
export function extractReasoning(delta: Record<string, unknown>): string {
  for (const key of ["reasoning_content", "reasoning", "thinking"]) {
    const value = delta[key];
    if (typeof value === "string" && value) return value;
    if (value && typeof value === "object") {
      const content = (value as { content?: unknown }).content;
      if (typeof content === "string" && content) return content;
    }
  }
  return "";
}

function extractContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string") return text;
      }
      return "";
    })
    .join("");
}

async function safeBodyText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  } catch {
    return "";
  }
}

/** OpenAI-compatible Chat Completions 适配器（流式 SSE）。 */
export function createOpenAIStreamer(config: LlmConfig): LlmStreamer {
  return {
    async stream(request, hooks): Promise<LlmStreamResult> {
      const url = chatCompletionsUrl(config.baseUrl);
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, hooks.timeoutMs ?? REQUEST_TIMEOUT_MS);

      let text = "";
      let thinking = "";
      let cancelled = false;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      const stop = () => {
        cancelled = true;
        controller.abort();
        void reader?.cancel().catch(() => {});
      };

      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
            // OpenCode Go 等网关要求稳定的会话 ID；普通兼容服务会忽略该头。
            ...(hooks.sessionId ? { "x-opencode-session": hooks.sessionId } : {}),
          },
          body: JSON.stringify({
            model: config.model,
            stream: true,
            max_tokens: config.maxTokens,
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.prompt },
            ],
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          const detail = await safeBodyText(response);
          throw new LlmRequestError(detail || `HTTP ${response.status}`, {
            status: response.status,
          });
        }
        if (!response.body) {
          throw new LlmRequestError("模型服务未返回流式响应");
        }

        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finished = false;

        while (!finished) {
          if (hooks.isCancelled?.()) {
            stop();
            break;
          }

          let cancellationTimer: ReturnType<typeof setTimeout> | undefined;
          const read = reader.read().then((result) => ({ kind: "read" as const, result }));
          const cancellation = new Promise<{ kind: "cancelled" }>((resolve) => {
            const poll = () => {
              if (hooks.isCancelled?.()) {
                resolve({ kind: "cancelled" });
                return;
              }
              cancellationTimer = setTimeout(poll, 25);
            };
            cancellationTimer = setTimeout(poll, 25);
          });

          try {
            const next = await Promise.race([read, cancellation]);
            if (next.kind === "cancelled") {
              stop();
              break;
            }
            if (next.result.done) break;
            const { value } = next.result;
            buffer += decoder.decode(value, { stream: true });
          } finally {
            clearTimeout(cancellationTimer);
          }

          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            for (const rawLine of block.split(/\r?\n/)) {
              if (!rawLine.startsWith("data:")) continue;
              const data = rawLine.slice(5).trim();
              if (!data) continue;
              if (data === "[DONE]") {
                finished = true;
                break;
              }
              let payload: Record<string, unknown>;
              try {
                payload = JSON.parse(data) as Record<string, unknown>;
              } catch {
                continue;
              }
              const error = payload.error as
                | { message?: unknown; type?: unknown }
                | undefined;
              if (error) {
                throw new LlmRequestError(
                  typeof error.message === "string" ? error.message : "模型服务返回错误",
                );
              }
              const choice = (
                payload.choices as
                  | { delta?: Record<string, unknown> }[]
                  | undefined
              )?.[0];
              const delta = choice?.delta;
              if (!delta) continue;

              const reasoning = extractReasoning(delta);
              if (reasoning) {
                thinking += reasoning;
                hooks.onThinking?.(reasoning);
              }
              const content = extractContent(delta.content);
              if (content) {
                text += content;
                hooks.onDelta?.(content);
              }
            }
            if (finished) break;
          }
        }
      } catch (error) {
        if (cancelled || hooks.isCancelled?.()) {
          return { text, thinking, cancelled: true };
        }
        if (timedOut) {
          throw new LlmRequestError("模型服务响应超时", { cause: error });
        }
        if (error instanceof LlmRequestError) throw error;
        throw new LlmRequestError(
          error instanceof Error ? error.message : String(error),
          { cause: error },
        );
      } finally {
        clearTimeout(timer);
        try {
          reader?.releaseLock?.();
        } catch {
          // A cancelled stream may still have a pending read when cleanup runs.
        }
      }

      return { text, thinking, cancelled };
    },
  };
}
