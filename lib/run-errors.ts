/**
 * 阶段 1 错误分类与重试策略：错误类别必须来自共享边界，
 * 页面和恢复逻辑都读同一份分类，而不是猜自然语言错误。
 */
import { LlmRequestError } from "@/lib/llm/errors";

export type ErrorClass = "transient" | "validation" | "policy" | "permanent";

export interface ClassifiedError {
  errorClass: ErrorClass;
  code: string;
  message: string;
  retryable: boolean;
}

export interface RetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitter: boolean;
  retryOn: ErrorClass[];
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 250,
  maxDelayMs: 4_000,
  multiplier: 2,
  jitter: true,
  retryOn: ["transient", "validation"],
};

const TRANSIENT_PATTERN =
  /请求过于频繁|429|超时|timed?\s*out|timeout|operation was aborted|暂时不可用|不可用|5\d\d|fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|network|socket|连接|gateway|bad gateway|服务响应/i;
const POLICY_PATTERN = /鉴权|无权限|权限不足|API Key|forbidden|unauthorized|策略|policy|401|403/i;
const VALIDATION_PATTERN = /为空|空内容|schema|校验|不合法|invalid|validation|参数无效|422/i;

function statusOf(error: unknown): number | undefined {
  if (error instanceof LlmRequestError) return error.status;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error ?? "");
}

function classifyByStatus(status: number): ClassifiedError | null {
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return {
      errorClass: "transient",
      code: status === 429 ? "rate_limited" : "upstream_unavailable",
      message: status === 429 ? "模型服务请求过于频繁" : `模型服务暂时不可用（HTTP ${status}）`,
      retryable: true,
    };
  }
  if (status === 401 || status === 403) {
    return {
      errorClass: "policy",
      code: "model_auth_failed",
      message: "模型服务鉴权失败（API Key 无效或无权限）",
      retryable: false,
    };
  }
  if (status === 422) {
    return {
      errorClass: "validation",
      code: "invalid_output",
      message: "模型输出未通过校验",
      retryable: true,
    };
  }
  if (status >= 400) {
    return {
      errorClass: "permanent",
      code: "upstream_rejected",
      message: `模型服务拒绝了请求（HTTP ${status}）`,
      retryable: false,
    };
  }
  return null;
}

/** 把异常归一为稳定的错误类别、错误码与处置依据。 */
export function classifyError(error: unknown): ClassifiedError {
  const status = statusOf(error);
  if (status !== undefined) {
    const byStatus = classifyByStatus(status);
    if (byStatus) return byStatus;
  }
  const message = messageOf(error) || "任务执行失败";
  return classifyErrorMessage(message);
}

/** 适配层回退时只保留可读消息，因此按稳定文案二次归类。 */
export function classifyErrorMessage(message: string): ClassifiedError {
  if (VALIDATION_PATTERN.test(message)) {
    return {
      errorClass: "validation",
      code: "invalid_output",
      message,
      retryable: true,
    };
  }
  if (POLICY_PATTERN.test(message)) {
    return {
      errorClass: "policy",
      code: "policy_denied",
      message,
      retryable: false,
    };
  }
  if (/请求过于频繁|429/.test(message)) {
    return {
      errorClass: "transient",
      code: "rate_limited",
      message,
      retryable: true,
    };
  }
  if (/超时|timed?\s*out|timeout|operation was aborted/i.test(message)) {
    return {
      errorClass: "transient",
      code: "timeout",
      message,
      retryable: true,
    };
  }
  if (TRANSIENT_PATTERN.test(message)) {
    return {
      errorClass: "transient",
      code: "upstream_unavailable",
      message,
      retryable: true,
    };
  }
  return {
    errorClass: "permanent",
    code: "task_failed",
    message,
    retryable: false,
  };
}

/** 演示注入的失败是确定性永久失败，不参与自动重试。 */
export function demoInjectedFailure(): ClassifiedError {
  return {
    errorClass: "permanent",
    code: "demo_injected_failure",
    message: "演示注入的失败",
    retryable: false,
  };
}

export function leaseExpiredFailure(): ClassifiedError {
  return {
    errorClass: "transient",
    code: "lease_expired",
    message: "执行租约过期，尝试已丢失",
    retryable: true,
  };
}

export function shouldRetry(
  policy: RetryPolicy,
  error: ClassifiedError,
  attemptNo: number,
): boolean {
  return error.retryable && policy.retryOn.includes(error.errorClass) && attemptNo < policy.maxAttempts;
}

export function retryDelayMs(policy: RetryPolicy, attemptNo: number): number {
  const base = Math.min(
    policy.maxDelayMs,
    policy.initialDelayMs * Math.pow(policy.multiplier, Math.max(0, attemptNo - 1)),
  );
  if (!policy.jitter || base <= 0) return Math.round(base);
  return Math.round(base * (0.5 + Math.random() * 0.5));
}

export function mergeRetryPolicy(overrides?: Partial<RetryPolicy>): RetryPolicy {
  return { ...DEFAULT_RETRY_POLICY, ...overrides };
}
