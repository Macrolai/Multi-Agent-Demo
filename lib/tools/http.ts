import { appendEvent } from "@/lib/run-events";
import { requestViaEgress, type EgressDeps } from "@/lib/network/egress-proxy";
import type { ToolCallContext, ToolDefinition } from "@/lib/tools/registry";

/**
 * T7：受控联网工具。只允许经过出口代理的 https 请求；
 * 域名/端口/方法/路径白名单、SSRF 防护、重定向复检与响应大小限制在代理层强制。
 * 凭据只以 handle 传入，执行时由 broker 解析，事件与返回值均先脱敏。
 */
export interface HttpToolInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | null;
  /** cred://name；代理在发请求前注入 Authorization，不进入事件或提示词。 */
  credentialHandle?: string;
}

export interface HttpToolResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  bodyBytes: number;
  truncated: boolean;
  finalUrl: string;
  redirects: number;
}

export function createHttpTool(options: {
  deps?: EgressDeps;
  maxBodyChars?: number;
} = {}): ToolDefinition<HttpToolInput, HttpToolResult> {
  const maxBodyChars = options.maxBodyChars ?? 20_000;
  return {
    name: "network.http",
    capability: "network.http",
    operation: "request",
    resource: (input) => {
      try {
        return `egress:${new URL(input.url).hostname}`;
      } catch {
        return "egress:invalid";
      }
    },
    execute: async (context: ToolCallContext, input: HttpToolInput) => {
      const headers: Record<string, string> = { ...(input.headers ?? {}) };
      if (input.credentialHandle) {
        const secret = context.broker.resolve(input.credentialHandle);
        headers.authorization = `Bearer ${secret}`;
      }
      appendEvent(context.db, context.runId, "network.request", {
        taskId: context.taskId,
        attemptId: context.attemptId,
        correlationId: context.correlationId,
        payload: {
          method: input.method ?? "GET",
          url: input.url,
          hasCredential: Boolean(input.credentialHandle),
          headerNames: Object.keys(headers),
          policyDigest: context.policy.digest,
        },
      });
      try {
        const response = await requestViaEgress(
          {
            url: input.url,
            method: input.method,
            headers,
            body: input.body ?? null,
          },
          context.policy.snapshot.egress,
          options.deps,
        );
        const text = context.broker.redact(response.body.toString("utf8"));
        const truncated = text.length > maxBodyChars;
        appendEvent(context.db, context.runId, "network.response", {
          taskId: context.taskId,
          attemptId: context.attemptId,
          payload: {
            method: input.method ?? "GET",
            url: input.url,
            finalUrl: response.finalUrl,
            status: response.status,
            redirects: response.redirects,
            bodyBytes: response.body.length,
            truncated,
          },
        });
        return {
          status: response.status,
          headers: response.headers,
          body: truncated ? text.slice(0, maxBodyChars) : text,
          bodyBytes: response.body.length,
          truncated,
          finalUrl: response.finalUrl,
          redirects: response.redirects,
        };
      } catch (error) {
        appendEvent(context.db, context.runId, "network.failed", {
          taskId: context.taskId,
          attemptId: context.attemptId,
          payload: {
            method: input.method ?? "GET",
            url: input.url,
            message: context.broker.redact(
              error instanceof Error ? error.message : String(error),
            ),
            code:
              error && typeof error === "object" && "code" in error
                ? String((error as { code: unknown }).code)
                : null,
          },
        });
        throw error;
      }
    },
  };
}
