import dns from "node:dns";
import https from "node:https";
import { isIP } from "node:net";
import type { EgressPolicy } from "@/lib/security/policy-engine";

/**
 * T7：统一出口代理（纯策略 + 可注入传输）。
 *
 * 强制的边界：
 * - 只允许 https、白名单域名、端口、方法和路径前缀；
 * - 每次请求（含每一次重定向）都重新解析 DNS 并校验全部地址，
 *   拦截回环、私网、链路本地、云元数据与保留地址；
 * - 请求固定到已校验的 IP，避免 DNS 重绑定；TLS 使用默认校验；
 * - 限制响应大小、超时与重定向次数。
 *
 * 测试通过注入 lookup/request 验证策略，不依赖真实网络。
 */
export type EgressErrorCode =
  | "invalid_url"
  | "scheme_not_allowed"
  | "host_not_allowed"
  | "port_not_allowed"
  | "method_not_allowed"
  | "path_not_allowed"
  | "credentials_in_url"
  | "dns_failed"
  | "blocked_address"
  | "too_many_redirects"
  | "response_too_large"
  | "request_failed"
  | "missing_location";

export class EgressPolicyError extends Error {
  readonly code: EgressErrorCode;

  constructor(code: EgressErrorCode, message: string) {
    super(message);
    this.name = "EgressPolicyError";
    this.code = code;
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type EgressLookup = (hostname: string) => Promise<ResolvedAddress[]>;

export interface EgressTransportRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  address: ResolvedAddress;
  timeoutMs: number;
  maxBytes: number;
}

export interface EgressTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type EgressTransport = (
  request: EgressTransportRequest,
) => Promise<EgressTransportResponse>;

export interface EgressDeps {
  lookup?: EgressLookup;
  transport?: EgressTransport;
}

export interface EgressResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  finalUrl: string;
  redirects: number;
}

const PRIVATE_V4_RANGES: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function v4ToInt(address: string): number {
  return address.split(".").reduce((value, part) => (value << 8) + Number(part), 0) >>> 0;
}

function isBlockedV4(address: string): boolean {
  const value = v4ToInt(address);
  return PRIVATE_V4_RANGES.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (v4ToInt(base) & mask);
  });
}

function isBlockedV6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  // IPv4-mapped（::ffff:127.0.0.1）按内嵌 IPv4 判定。
  const mapped = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedV4(mapped[1]);
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true; // unique local fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true; // link local fe80::/10
  if (/^2001:db8:/.test(normalized)) return true; // documentation
  return false;
}

/** 回环、私网、链路本地、云元数据与保留地址一律拒绝。 */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedV4(address);
  if (family === 6) return isBlockedV6(address);
  return true;
}

function hostMatchesAllowlist(host: string, allowedHosts: string[]): boolean {
  const normalized = host.toLowerCase();
  return allowedHosts.some((entry) => {
    const allowed = entry.toLowerCase();
    if (allowed.startsWith("*.")) {
      return normalized.endsWith(allowed.slice(1)) && normalized !== allowed.slice(2);
    }
    return normalized === allowed;
  });
}

/** 只做 URL/白名单校验；DNS 与地址校验在请求阶段完成。 */
export function validateEgressUrl(
  rawUrl: string | URL,
  policy: EgressPolicy,
  method = "GET",
): URL {
  let url: URL;
  try {
    url = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl);
  } catch {
    throw new EgressPolicyError("invalid_url", "URL 格式不合法");
  }
  if (url.protocol !== "https:") {
    throw new EgressPolicyError("scheme_not_allowed", "只允许 https 请求");
  }
  if (url.username || url.password) {
    throw new EgressPolicyError("credentials_in_url", "URL 不得内嵌凭据");
  }
  if (policy.allowedHosts.length === 0) {
    throw new EgressPolicyError("host_not_allowed", "出口白名单为空，禁止联网");
  }
  if (!hostMatchesAllowlist(url.hostname, policy.allowedHosts)) {
    throw new EgressPolicyError(
      "host_not_allowed",
      `域名 ${url.hostname} 不在出口白名单内`,
    );
  }
  const port = url.port ? Number.parseInt(url.port, 10) : 443;
  if (!policy.allowedPorts.includes(port)) {
    throw new EgressPolicyError("port_not_allowed", `端口 ${port} 不在出口白名单内`);
  }
  if (!policy.allowedMethods.includes(method.toUpperCase())) {
    throw new EgressPolicyError("method_not_allowed", `方法 ${method} 不在白名单内`);
  }
  if (
    policy.allowedPathPrefixes.length > 0 &&
    !policy.allowedPathPrefixes.some((prefix) => url.pathname.startsWith(prefix))
  ) {
    throw new EgressPolicyError(
      "path_not_allowed",
      `路径 ${url.pathname} 不在允许的路径前缀内`,
    );
  }
  return url;
}

/** 解析并对全部地址做安全检查；任一地址被拦截即失败。 */
export async function resolveSafeAddresses(
  hostname: string,
  lookup: EgressLookup,
): Promise<ResolvedAddress[]> {
  const literalFamily = isIP(hostname);
  const addresses: ResolvedAddress[] = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await lookup(hostname).catch(() => {
        throw new EgressPolicyError("dns_failed", `DNS 解析失败：${hostname}`);
      });
  if (addresses.length === 0) {
    throw new EgressPolicyError("dns_failed", `DNS 没有返回地址：${hostname}`);
  }
  for (const item of addresses) {
    if (isBlockedAddress(item.address)) {
      throw new EgressPolicyError(
        "blocked_address",
        `${hostname} 解析到受限地址 ${item.address}`,
      );
    }
  }
  return addresses;
}

const defaultLookup: EgressLookup = async (hostname) => {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((item) => ({ address: item.address, family: item.family }));
};

const defaultTransport: EgressTransport = (request) =>
  new Promise((resolve, reject) => {
    const req = https.request(
      request.url,
      {
        method: request.method,
        headers: { ...request.headers, host: request.url.host },
        servername: request.url.hostname,
        // 固定到已校验地址，TLS 仍按 hostname 校验，杜绝 DNS 重绑定。
        lookup: (_hostname, _options, callback) => {
          callback(null, request.address.address, request.address.family);
        },
        timeout: request.timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > request.maxBytes) {
            req.destroy(
              new EgressPolicyError(
                "response_too_large",
                `响应超过 ${request.maxBytes} 字节上限`,
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
        response.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new EgressPolicyError("request_failed", "出口请求超时"));
    });
    req.on("error", (error) => {
      reject(error instanceof EgressPolicyError ? error : new EgressPolicyError("request_failed", error.message));
    });
    if (request.body) req.write(request.body);
    req.end();
  });

export interface EgressRequestInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | null;
}

/**
 * 经代理发起一次请求；每一跳都重新校验 URL 与 DNS。
 * 重定向只跟随 Location，不自动转发 Authorization 之外的隐式状态。
 */
export async function requestViaEgress(
  input: EgressRequestInput,
  policy: EgressPolicy,
  deps: EgressDeps = {},
): Promise<EgressResponse> {
  const lookup = deps.lookup ?? defaultLookup;
  const transport = deps.transport ?? defaultTransport;
  const method = (input.method ?? "GET").toUpperCase();
  let url = validateEgressUrl(input.url, policy, method);
  let redirects = 0;
  let body = input.body === undefined || input.body === null
    ? null
    : Buffer.isBuffer(input.body)
      ? input.body
      : Buffer.from(input.body, "utf8");

  while (true) {
    const addresses = await resolveSafeAddresses(url.hostname, lookup);
    const response = await transport({
      url,
      method,
      headers: input.headers ?? {},
      body,
      address: addresses[0],
      timeoutMs: policy.timeoutMs,
      maxBytes: policy.maxResponseBytes,
    });
    const location = response.headers.location;
    const locationValue = Array.isArray(location) ? location[0] : location;
    if (
      response.status >= 300 &&
      response.status < 400 &&
      typeof locationValue === "string" &&
      locationValue
    ) {
      if (redirects >= policy.maxRedirects) {
        throw new EgressPolicyError(
          "too_many_redirects",
          `重定向次数超过上限 ${policy.maxRedirects}`,
        );
      }
      let next: URL;
      try {
        next = new URL(locationValue, url);
      } catch {
        throw new EgressPolicyError("invalid_url", "重定向 Location 不合法");
      }
      url = validateEgressUrl(next, policy, method);
      redirects += 1;
      // 重定向后不再重放请求体，避免把凭据/数据发送到另一目标。
      body = null;
      continue;
    }
    return {
      status: response.status,
      headers: response.headers,
      body: response.body,
      finalUrl: url.toString(),
      redirects,
    };
  }
}
