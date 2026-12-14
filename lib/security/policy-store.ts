import type { DB } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";
import {
  resolvePolicySnapshot,
  snapshotDigest,
  type PolicySnapshot,
} from "@/lib/security/policy-engine";

/**
 * Run 级策略快照存储（只追加）。
 * 第一个写入者即冻结者；之后的读取不会重新解析环境变量。
 */
export interface RunPolicySnapshotRecord {
  runId: string;
  preset: string;
  snapshot: PolicySnapshot;
  digest: string;
  createdAt: string;
}

interface SnapshotRow {
  run_id: string;
  preset: string;
  snapshot_json: string;
  digest: string;
  created_at: string;
}

function toRecord(row: SnapshotRow): RunPolicySnapshotRecord {
  return {
    runId: row.run_id,
    preset: row.preset,
    snapshot: JSON.parse(row.snapshot_json) as PolicySnapshot,
    digest: row.digest,
    createdAt: row.created_at,
  };
}

export function getRunPolicySnapshot(
  db: DB,
  runId: string,
): RunPolicySnapshotRecord | null {
  const row = db
    .prepare("SELECT * FROM run_policy_snapshot WHERE run_id = ?")
    .get(runId) as SnapshotRow | undefined;
  return row ? toRecord(row) : null;
}

/**
 * 冻结 Run 的策略快照。幂等：已有快照时原样返回，绝不用新配置覆盖。
 * 首次冻结写入 policy.resolved 审计事件。
 */
export function freezeRunPolicy(
  db: DB,
  runId: string,
  options: {
    snapshot?: PolicySnapshot;
    env?: Record<string, string | undefined>;
    now?: Date;
  } = {},
): RunPolicySnapshotRecord {
  const existing = getRunPolicySnapshot(db, runId);
  if (existing) return existing;
  const snapshot =
    options.snapshot ?? resolvePolicySnapshot(options.env ?? process.env, options.now);
  const digest = snapshotDigest(snapshot);
  const createdAt = (options.now ?? new Date()).toISOString();
  try {
    db.prepare(
      `INSERT INTO run_policy_snapshot (run_id, preset, snapshot_json, digest, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(runId, snapshot.preset, JSON.stringify(snapshot), digest, createdAt);
  } catch {
    // 并发冻结：另一个执行者已写入，复用它的快照。
    const raced = getRunPolicySnapshot(db, runId);
    if (raced) return raced;
    throw new Error(`failed to freeze policy snapshot for run ${runId}`);
  }
  return { runId, preset: snapshot.preset, snapshot, digest, createdAt };
}

/** 在执行开始时写入 policy.resolved（幂等）；冻结本身不产生事件，便于保持事件顺序。 */
export function emitPolicyResolved(
  db: DB,
  record: RunPolicySnapshotRecord,
): void {
  const existing = db
    .prepare("SELECT 1 AS value FROM run_event WHERE run_id = ? AND type = 'policy.resolved' LIMIT 1")
    .get(record.runId);
  if (existing) return;
  appendEvent(db, record.runId, "policy.resolved", {
    payload: {
      preset: record.snapshot.preset,
      source: record.snapshot.source,
      digest: record.digest,
      capabilities: record.snapshot.capabilities,
      egress: {
        allowedHosts: record.snapshot.egress.allowedHosts,
        allowedMethods: record.snapshot.egress.allowedMethods,
        allowedPorts: record.snapshot.egress.allowedPorts,
        maxRedirects: record.snapshot.egress.maxRedirects,
      },
      approvalTtlMs: record.snapshot.approvalTtlMs,
      frozenAt: record.createdAt,
    },
  });
}

/** 执行入口使用：旧 Run 没有快照时补冻结，已有快照时只读取。 */
export function ensureRunPolicySnapshot(
  db: DB,
  runId: string,
  env: Record<string, string | undefined> = process.env,
): RunPolicySnapshotRecord {
  return getRunPolicySnapshot(db, runId) ?? freezeRunPolicy(db, runId, { env });
}
