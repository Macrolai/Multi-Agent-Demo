import { createHash } from "node:crypto";

/**
 * T7：能力 × 资源范围 × 操作类型 × 审批方式 × 有效期的确定性策略引擎。
 *
 * 策略快照在 Run 启动时冻结并落库（见 policy-store），运行期只读取快照，
 * 修改环境变量或页面设置不会扩大已经开始的 Run 的权限。
 *
 * 两个硬边界：
 * 1. 所有预设都不会把不可逆操作设为“自动允许”，只能要求人工审批；
 * 2. 未授予的能力一律拒绝，调用方不得把拒绝降级为成功。
 */
export const CAPABILITIES = [
  "fs.read",
  "fs.write",
  "command.exec",
  "network.http",
  "artifact.read",
  "artifact.write",
  "git.commit",
  "external.deploy",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const POLICY_PRESETS = ["observe", "develop", "autonomous", "custom"] as const;
export type PolicyPreset = (typeof POLICY_PRESETS)[number];

export type CapabilityMode = "allow" | "approval";

export interface CapabilityGrant {
  mode: CapabilityMode;
  /** 资源范围前缀，例如 workspace / egress / host:example.com。 */
  scopes: string[];
}

export interface EgressPolicy {
  allowedHosts: string[];
  allowedMethods: string[];
  allowedPorts: number[];
  /** 允许请求的路径前缀；空数组表示不限制路径。 */
  allowedPathPrefixes: string[];
  maxResponseBytes: number;
  timeoutMs: number;
  maxRedirects: number;
}

export interface PolicySnapshot {
  version: 1;
  preset: PolicyPreset;
  source: "default" | "env";
  capabilities: Record<Capability, CapabilityGrant | null>;
  egress: EgressPolicy;
  approvalTtlMs: number;
  createdAt: string;
}

export interface PolicyRequest {
  capability: Capability;
  /** 资源标识；省略时不校验范围（仅用于内部元数据操作）。 */
  resource?: string;
  /** 操作类型，例如 read / write / push / deploy；用于不可逆操作判定。 */
  operation?: string;
}

export type PolicyDecisionValue = "allow" | "approval" | "deny";

export interface PolicyDecision {
  decision: PolicyDecisionValue;
  capability: Capability;
  operation: string | null;
  resource: string | null;
  reason: string;
  rule:
    | "granted"
    | "sensitive_operation"
    | "approval_required"
    | "capability_not_granted"
    | "resource_out_of_scope";
}

const OBSERVE: Partial<Record<Capability, CapabilityGrant>> = {
  "fs.read": { mode: "allow", scopes: ["workspace"] },
  "artifact.read": { mode: "allow", scopes: ["workspace"] },
};

const DEVELOP: Partial<Record<Capability, CapabilityGrant>> = {
  ...OBSERVE,
  "fs.write": { mode: "allow", scopes: ["workspace"] },
  "artifact.write": { mode: "allow", scopes: ["workspace"] },
  "command.exec": { mode: "allow", scopes: ["workspace"] },
  "git.commit": { mode: "allow", scopes: ["workspace"] },
};

const AUTONOMOUS: Partial<Record<Capability, CapabilityGrant>> = {
  ...DEVELOP,
  "network.http": { mode: "allow", scopes: ["egress"] },
  // 生产部署永远只能人工审批，不会被自动化预设直接放行。
  "external.deploy": { mode: "approval", scopes: ["deploy"] },
};

const PRESET_GRANTS: Record<Exclude<PolicyPreset, "custom">, Partial<Record<Capability, CapabilityGrant>>> = {
  observe: OBSERVE,
  develop: DEVELOP,
  autonomous: AUTONOMOUS,
};

/** 不可逆操作：无论能力以 allow 还是 approval 授予，都必须人工审批。 */
const SENSITIVE_OPERATIONS: Record<Capability, RegExp[]> = {
  "fs.read": [],
  "fs.write": [/^(delete|remove|rm|unlink|truncate)$/i],
  "command.exec": [/^(deploy|publish|release|send-mail|payment)$/i],
  "network.http": [/^(send-external-message|webhook|payment|post-external)$/i],
  "artifact.read": [],
  "artifact.write": [/^(delete|remove|rm|overwrite-production)$/i],
  "git.commit": [/^(push|force-push|push-main|merge|merge-main|tag-release)$/i],
  "external.deploy": [/.*/],
};

export function isCapability(value: unknown): value is Capability {
  return typeof value === "string" && (CAPABILITIES as readonly string[]).includes(value);
}

export function isPolicyPreset(value: unknown): value is PolicyPreset {
  return typeof value === "string" && (POLICY_PRESETS as readonly string[]).includes(value);
}

function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseCustomGrants(value: string | undefined): Record<Capability, CapabilityGrant | null> {
  const grants = emptyGrants();
  for (const item of parseList(value)) {
    const [rawCapability, rawMode] = item.split(":");
    const capability = rawCapability.trim();
    if (!isCapability(capability)) continue;
    const mode: CapabilityMode =
      rawMode?.trim().toLowerCase() === "approval" ? "approval" : "allow";
    grants[capability] = {
      mode,
      scopes: capability === "network.http" ? ["egress"] : capability === "external.deploy" ? ["deploy"] : ["workspace"],
    };
  }
  return grants;
}

function emptyGrants(): Record<Capability, CapabilityGrant | null> {
  return Object.fromEntries(CAPABILITIES.map((item) => [item, null])) as Record<
    Capability,
    CapabilityGrant | null
  >;
}

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

/** 解析策略：仅在 Run 启动时调用；运行期必须读取已冻结的快照。 */
export function resolvePolicySnapshot(
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): PolicySnapshot {
  const rawPreset = env.ATOMS_POLICY_PRESET?.trim().toLowerCase();
  const preset: PolicyPreset = isPolicyPreset(rawPreset) ? rawPreset : "develop";
  const source: PolicySnapshot["source"] = isPolicyPreset(rawPreset) ? "env" : "default";
  const grants =
    preset === "custom"
      ? parseCustomGrants(env.ATOMS_POLICY_CAPABILITIES)
      : {
          ...emptyGrants(),
          ...PRESET_GRANTS[preset],
        };
  return deepFreeze({
    version: 1 as const,
    preset,
    source,
    capabilities: grants,
    egress: {
      allowedHosts: parseList(env.ATOMS_EGRESS_ALLOWLIST).map((item) => item.toLowerCase()),
      allowedMethods: (parseList(env.ATOMS_EGRESS_METHODS).length > 0
        ? parseList(env.ATOMS_EGRESS_METHODS)
        : ["GET", "HEAD"]
      ).map((item) => item.toUpperCase()),
      allowedPorts: (parseList(env.ATOMS_EGRESS_PORTS).length > 0
        ? parseList(env.ATOMS_EGRESS_PORTS)
        : ["443"]
      )
        .map((item) => Number.parseInt(item, 10))
        .filter((item) => Number.isFinite(item)),
      allowedPathPrefixes: parseList(env.ATOMS_EGRESS_PATH_PREFIXES),
      maxResponseBytes: clampInt(
        env.ATOMS_EGRESS_MAX_BYTES,
        2 * 1024 * 1024,
        1024,
        16 * 1024 * 1024,
      ),
      timeoutMs: clampInt(env.ATOMS_EGRESS_TIMEOUT_MS, 10_000, 100, 120_000),
      maxRedirects: clampInt(env.ATOMS_EGRESS_MAX_REDIRECTS, 3, 0, 10),
    },
    approvalTtlMs: clampInt(
      env.ATOMS_APPROVAL_GRANT_TTL_MS,
      5 * 60_000,
      1_000,
      60 * 60_000,
    ),
    createdAt: now.toISOString(),
  });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) {
      deepFreeze(item);
    }
  }
  return value;
}

/** 稳定 JSON（对象键排序），用于快照与审批绑定的摘要。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(",")}}`;
}

export function digestValue(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function snapshotDigest(snapshot: PolicySnapshot): string {
  return digestValue(snapshot);
}

function scopeMatches(scopes: string[], resource: string): boolean {
  return scopes.some((scope) => {
    if (scope === "*") return true;
    return resource === scope || resource.startsWith(`${scope}:`) || resource.startsWith(`${scope}/`);
  });
}

function sensitiveReason(capability: Capability, operation: string | null): string | null {
  if (!operation) return null;
  const patterns = SENSITIVE_OPERATIONS[capability] ?? [];
  return patterns.some((pattern) => pattern.test(operation))
    ? `${capability} 的 ${operation} 属于不可逆或对外操作，必须人工审批`
    : null;
}

/**
 * 纯函数：根据冻结快照判定一次能力请求。
 * 不读取环境变量，也不信任调用方自行扩大的能力。
 */
export function evaluateCapability(
  snapshot: PolicySnapshot,
  request: PolicyRequest,
): PolicyDecision {
  const operation = request.operation?.trim() || null;
  const resource = request.resource?.trim() || null;
  const grant = snapshot.capabilities[request.capability];
  if (!grant) {
    return {
      decision: "deny",
      capability: request.capability,
      operation,
      resource,
      reason: `策略预设 ${snapshot.preset} 未授予 ${request.capability}`,
      rule: "capability_not_granted",
    };
  }
  if (resource && grant.scopes.length > 0 && !scopeMatches(grant.scopes, resource)) {
    return {
      decision: "deny",
      capability: request.capability,
      operation,
      resource,
      reason: `${request.capability} 的资源范围 ${grant.scopes.join("/")} 不包含 ${resource}`,
      rule: "resource_out_of_scope",
    };
  }
  const sensitive = sensitiveReason(request.capability, operation);
  if (sensitive) {
    return {
      decision: "approval",
      capability: request.capability,
      operation,
      resource,
      reason: sensitive,
      rule: "sensitive_operation",
    };
  }
  if (grant.mode === "approval") {
    return {
      decision: "approval",
      capability: request.capability,
      operation,
      resource,
      reason: `${request.capability} 在当前预设下需要人工审批`,
      rule: "approval_required",
    };
  }
  return {
    decision: "allow",
    capability: request.capability,
    operation,
    resource,
    reason: `${request.capability} 已由策略预设 ${snapshot.preset} 授予`,
    rule: "granted",
  };
}

/** Worker 的默认能力：用于未显式声明 required_capabilities 的历史/离线计划。 */
export function defaultCapabilitiesForAgent(agentKey: string): Capability[] {
  switch (agentKey) {
    case "martin":
      return ["fs.read", "fs.write", "command.exec", "artifact.write", "artifact.read"];
    case "max":
      return ["fs.read", "command.exec", "artifact.read"];
    case "mark":
    case "michael":
      return ["fs.read", "artifact.write", "artifact.read"];
    default:
      return ["fs.read", "artifact.read"];
  }
}
