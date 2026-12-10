import { randomBytes } from "node:crypto";

/**
 * 阶段 4：W3C Trace Context 传播（最小实现）。
 * Run 创建时接受上游 traceparent，持久化 trace_id；trace 约定为 run 的 trace。
 * 不引入 OTel SDK/导出器依赖，Collector 可通过 traceparent 与本文档约定接入。
 */
export interface TraceContext {
  traceId: string;
  spanId: string;
  sampled: boolean;
}

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export function generateTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function generateSpanId(): string {
  return randomBytes(8).toString("hex");
}

export function parseTraceparent(header: string | null | undefined): TraceContext | null {
  if (!header) return null;
  const match = TRACEPARENT_PATTERN.exec(header.trim().toLowerCase());
  if (!match) return null;
  const [, version, traceId, spanId, flags] = match;
  if (version === "ff") return null;
  if (traceId === "0".repeat(32) || spanId === "0".repeat(16)) return null;
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 0x01) === 1 };
}

export function buildTraceparent(
  traceId: string,
  spanId: string = generateSpanId(),
  sampled = true,
): string {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
}

/** 优先复用上游 trace；缺失或非法时生成新的 trace。 */
export function resolveTrace(header: string | null | undefined): {
  traceId: string;
  traceparent: string;
  sampled: boolean;
  inherited: boolean;
} {
  const parsed = parseTraceparent(header);
  if (parsed) {
    return {
      traceId: parsed.traceId,
      traceparent: buildTraceparent(parsed.traceId, parsed.spanId, parsed.sampled),
      sampled: parsed.sampled,
      inherited: true,
    };
  }
  const traceId = generateTraceId();
  return {
    traceId,
    traceparent: buildTraceparent(traceId),
    sampled: true,
    inherited: false,
  };
}
