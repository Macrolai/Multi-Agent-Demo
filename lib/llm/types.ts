export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens: number;
}

export interface LlmStreamHooks {
  onThinking?: (text: string) => void;
  onDelta?: (text: string) => void;
  /** 返回 true 时中止流式请求；调用方负责把 Run 标记为 cancelled。 */
  isCancelled?: () => boolean;
  /** 稳定的会话标识，用于网关路由/缓存；会以 x-opencode-session 头发送。 */
  sessionId?: string;
  /** 单次请求超时；默认 120s，连通性测试会用更短的值。 */
  timeoutMs?: number;
}

export interface LlmStreamRequest {
  system: string;
  prompt: string;
}

export interface LlmStreamResult {
  text: string;
  thinking: string;
  cancelled: boolean;
}

export interface LlmStreamer {
  stream(request: LlmStreamRequest, hooks: LlmStreamHooks): Promise<LlmStreamResult>;
}

export interface AgentReply {
  text: string;
  thinking: string;
  source: "llm" | "fallback";
  error?: string;
  /** 阶段 3 执行适配层给出的结构化结果；缺省按正文/错误推导。 */
  status?: "succeeded" | "failed" | "cancelled";
}
