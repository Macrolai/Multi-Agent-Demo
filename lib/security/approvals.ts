import { randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import { digestValue, type Capability } from "@/lib/security/policy-engine";

/**
 * T7：一次性、短期、参数绑定的审批令牌。
 *
 * 令牌绑定 Run、能力、目标、参数摘要、策略快照摘要与最大使用次数：
 * - 参数或目标变化后，摘要不匹配，必须重新审批；
 * - 默认只能使用一次，过期自动失效；
 * - 消费在单条 UPDATE 中完成，避免并发复用。
 */
export interface ApprovalGrant {
  id: string;
  runId: string;
  taskId: string | null;
  capability: Capability;
  target: string;
  argDigest: string;
  policyDigest: string;
  maxUses: number;
  uses: number;
  expiresAt: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface GrantRow {
  id: string;
  run_id: string;
  task_id: string | null;
  capability: string;
  target: string;
  arg_digest: string;
  policy_digest: string;
  max_uses: number;
  uses: number;
  expires_at: string;
  created_by: string;
  created_at: string;
  last_used_at: string | null;
}

function toGrant(row: GrantRow): ApprovalGrant {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    capability: row.capability as Capability,
    target: row.target,
    argDigest: row.arg_digest,
    policyDigest: row.policy_digest,
    maxUses: row.max_uses,
    uses: row.uses,
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

export function getApprovalGrant(db: DB, id: string): ApprovalGrant | null {
  const row = db.prepare("SELECT * FROM approval_grant WHERE id = ?").get(id) as
    | GrantRow
    | undefined;
  return row ? toGrant(row) : null;
}

export interface IssueApprovalGrantInput {
  runId: string;
  taskId?: string | null;
  capability: Capability;
  target: string;
  args: unknown;
  policyDigest: string;
  ttlMs: number;
  maxUses?: number;
  createdBy: string;
  now?: Date;
}

/** 记录一次人工审批。调用方必须先确认批准人身份；本函数只负责持久化与绑定。 */
export function issueApprovalGrant(
  db: DB,
  input: IssueApprovalGrantInput,
): ApprovalGrant {
  const now = input.now ?? new Date();
  const id = `approval_${randomUUID()}`;
  const maxUses = Math.min(Math.max(Math.trunc(input.maxUses ?? 1), 1), 10);
  const expiresAt = new Date(now.getTime() + Math.max(input.ttlMs, 1_000)).toISOString();
  db.prepare(
    `INSERT INTO approval_grant
      (id, run_id, task_id, capability, target, arg_digest, policy_digest,
       max_uses, uses, expires_at, created_by, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL)`,
  ).run(
    id,
    input.runId,
    input.taskId ?? null,
    input.capability,
    input.target,
    digestValue(input.args ?? null),
    input.policyDigest,
    maxUses,
    expiresAt,
    input.createdBy,
    now.toISOString(),
  );
  appendEvent(db, input.runId, "approval.granted", {
    taskId: input.taskId ?? null,
    payload: {
      grantId: id,
      capability: input.capability,
      target: input.target,
      argDigest: digestValue(input.args ?? null),
      policyDigest: input.policyDigest,
      maxUses,
      expiresAt,
      createdBy: input.createdBy,
    },
  });
  return getApprovalGrant(db, id)!;
}

export interface ConsumeApprovalGrantInput {
  grantId: string;
  runId: string;
  capability: Capability;
  target: string;
  args: unknown;
  policyDigest: string;
  correlationId?: string | null;
  now?: Date;
}

export type ConsumeApprovalGrantResult =
  | { ok: true; grant: ApprovalGrant }
  | {
      ok: false;
      code:
        | "approval_not_found"
        | "approval_run_mismatch"
        | "approval_capability_mismatch"
        | "approval_target_mismatch"
        | "approval_args_changed"
        | "approval_policy_changed"
        | "approval_expired"
        | "approval_exhausted";
      message: string;
    };

/** 校验并消费一次审批；任何绑定字段变化都必须重新审批。 */
export function consumeApprovalGrant(
  db: DB,
  input: ConsumeApprovalGrantInput,
): ConsumeApprovalGrantResult {
  const now = input.now ?? new Date();
  const grant = getApprovalGrant(db, input.grantId);
  if (!grant) {
    return { ok: false, code: "approval_not_found", message: "审批令牌不存在" };
  }
  if (grant.runId !== input.runId) {
    return { ok: false, code: "approval_run_mismatch", message: "审批令牌不属于当前 Run" };
  }
  if (grant.capability !== input.capability) {
    return {
      ok: false,
      code: "approval_capability_mismatch",
      message: "审批令牌与请求的能力不一致",
    };
  }
  if (grant.target !== input.target) {
    return {
      ok: false,
      code: "approval_target_mismatch",
      message: "目标已变化，原审批令牌失效",
    };
  }
  if (grant.argDigest !== digestValue(input.args ?? null)) {
    return {
      ok: false,
      code: "approval_args_changed",
      message: "参数已变化，必须重新审批",
    };
  }
  if (grant.policyDigest !== input.policyDigest) {
    return {
      ok: false,
      code: "approval_policy_changed",
      message: "策略快照已变化，原审批令牌失效",
    };
  }
  if (new Date(grant.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, code: "approval_expired", message: "审批令牌已过期" };
  }
  const claimed = db
    .prepare(
      `UPDATE approval_grant
       SET uses = uses + 1, last_used_at = ?
       WHERE id = ? AND uses < max_uses AND expires_at > ?`,
    )
    .run(now.toISOString(), grant.id, now.toISOString());
  if (claimed.changes === 0) {
    return {
      ok: false,
      code: "approval_exhausted",
      message: "审批令牌已被用完或已过期",
    };
  }
  appendEvent(db, input.runId, "approval.used", {
    taskId: grant.taskId,
    correlationId: input.correlationId ?? null,
    payload: {
      grantId: grant.id,
      capability: grant.capability,
      target: grant.target,
      argDigest: grant.argDigest,
      use: grant.uses + 1,
      maxUses: grant.maxUses,
    },
  });
  return { ok: true, grant: getApprovalGrant(db, grant.id)! };
}

/** 列出 Run 的有效令牌数，用于审计/排障，不包含任何秘密。 */
export function countActiveApprovalGrants(
  db: DB,
  runId: string,
  now: Date = new Date(),
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS value FROM approval_grant
       WHERE run_id = ? AND uses < max_uses AND expires_at > ?`,
    )
    .get(runId, now.toISOString()) as { value: number };
  return row.value;
}
