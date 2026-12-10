/** 统一的模型调用错误：适配层把供应商失败归一成状态码 + 可读消息。 */
export class LlmRequestError extends Error {
  readonly status?: number;

  constructor(message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "LlmRequestError";
    this.status = options.status;
  }
}

export function httpStatusMessage(status: number): string {
  if (status === 401 || status === 403) {
    return "模型服务鉴权失败（API Key 无效或无权限）";
  }
  if (status === 404) {
    return "模型或接口地址不存在，请检查 ATOMS_LLM_MODEL / ATOMS_LLM_BASE_URL";
  }
  if (status === 408 || status === 504) {
    return "模型服务响应超时";
  }
  if (status === 429) {
    return "模型服务请求过于频繁，请稍后重试";
  }
  if (status >= 500) {
    return "模型服务暂时不可用";
  }
  if (status === 400 || status === 422) {
    return "模型请求参数无效，请检查模型名称与输出上限";
  }
  return `模型服务返回错误（HTTP ${status}）`;
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function classifyMessage(message: string): string | null {
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|network/i.test(message)) {
    return "无法连接模型服务，请检查 ATOMS_LLM_BASE_URL";
  }
  if (/timed?\s*out|operation was aborted/i.test(message)) {
    return "模型服务响应超时";
  }
  return null;
}

/** 把 fetch / SSE 异常映射成稳定的中文提示。 */
export function describeLlmError(error: unknown): string {
  if (error instanceof LlmRequestError) {
    if (error.status !== undefined) return httpStatusMessage(error.status);
    return classifyMessage(error.message) ?? error.message;
  }
  const status = statusOf(error);
  if (status !== undefined) return httpStatusMessage(status);

  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/abort|timeout/i.test(name)) return "模型服务响应超时";
  const classified = classifyMessage(message);
  if (classified) return classified;
  return message || "模型调用失败";
}
