import { createHash, randomUUID } from "node:crypto";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import {
  parseRiskReasons,
  RISK_LEVEL_RANK,
  riskRequiresApproval,
  riskRequiredEvidenceLevel,
  type RiskLevel,
  type RiskReason,
} from "@/lib/risk";
import { appendEvent } from "@/lib/run-events";
import { columnExists } from "@/lib/snapshots";

/**
 * T4：统一证据账本与完成门禁。
 *
 * 证据只追加、不覆盖。每条记录都带来源等级（agent_claim / platform_fact /
 * independently_verified）、采集者、时间、命令、退出码与内容摘要，可通过
 * Run → Task → Attempt 追溯。完成门禁只认平台事实或独立验证，Agent 自述
 * 永远不能单独让任务进入可人工验收状态；冲突的证据全部保留并阻断完成。
 */
export const EVIDENCE_SOURCE_LEVELS = [
  "agent_claim",
  "platform_fact",
  "independently_verified",
] as const;
export type EvidenceSourceLevel = (typeof EVIDENCE_SOURCE_LEVELS)[number];

export const EVIDENCE_KINDS = [
  "claim",
  "commit",
  "diff",
  "test_output",
  "build_output",
  "screenshot",
  "approval",
  "artifact",
  "other",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_RESULTS = ["passed", "failed", "info", "unknown"] as const;
export type EvidenceResult = (typeof EVIDENCE_RESULTS)[number];

export type TaskAcceptanceStatus = "pending" | "ready" | "blocked";
export type RunAcceptanceStatus = "pending" | "ready" | "blocked" | "not_required";

export const SOURCE_LEVEL_RANK: Record<EvidenceSourceLevel, number> = {
  agent_claim: 0,
  platform_fact: 1,
  independently_verified: 2,
};

/** 能证明“产出/验证确实发生”的证据类型；审批是执行前门禁，不证明产出本身。 */
const VERIFICATION_KINDS: ReadonlySet<EvidenceKind> = new Set([
  "commit",
  "diff",
  "test_output",
  "build_output",
  "screenshot",
  "artifact",
]);

/** 证据内容最多保留 32K 字符；摘要按实际保留内容计算，重启后可校验。 */
export const EVIDENCE_MAX_CONTENT_CHARS = 32_000;

export interface EvidenceRecord {
  id: string;
  runId: string;
  taskId: string | null;
  attemptId: string | null;
  kind: EvidenceKind;
  sourceLevel: EvidenceSourceLevel;
  result: EvidenceResult;
  collector: string;
  command: string | null;
  exitCode: number | null;
  summary: string | null;
  content: string | null;
  contentDigest: string;
  uri: string | null;
  metadata: Record<string, unknown>;
  evidenceKey: string | null;
  correlationId: string | null;
  collectedAt: string;
  createdAt: string;
}

export interface EvidenceView extends EvidenceRecord {
  /** 重算 content 的 sha256 并与落库摘要比对。 */
  digestValid: boolean;
}

interface EvidenceRow {
  id: string;
  run_id: string;
  task_id: string | null;
  attempt_id: string | null;
  kind: EvidenceKind;
  source_level: EvidenceSourceLevel;
  result: EvidenceResult;
  collector: string;
  command: string | null;
  exit_code: number | null;
  summary: string | null;
  content: string | null;
  content_digest: string;
  uri: string | null;
  metadata_json: string;
  evidence_key: string | null;
  correlation_id: string | null;
  collected_at: string;
  created_at: string;
}

export class EvidenceValidationError extends Error {
  readonly code = "evidence_invalid";
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`证据记录不合法：${issues.join(", ")}`);
    this.name = "EvidenceValidationError";
    this.issues = issues;
  }
}

export interface RecordEvidenceInput {
  runId: string;
  taskId?: string | null;
  attemptId?: string | null;
  kind: EvidenceKind;
  sourceLevel: EvidenceSourceLevel;
  result?: EvidenceResult;
  collector: string;
  command?: string | null;
  exitCode?: number | null;
  summary?: string | null;
  content?: string | null;
  uri?: string | null;
  metadata?: Record<string, unknown>;
  /** 幂等键：重放同一事实时不重复入账，也不覆盖原记录。 */
  evidenceKey?: string | null;
  correlationId?: string | null;
  collectedAt?: string | null;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeContent(content: string | null | undefined): string {
  if (typeof content !== "string") return "";
  return content.slice(0, EVIDENCE_MAX_CONTENT_CHARS);
}

export function evidenceDigest(content: string | null): string {
  return sha256(normalizeContent(content));
}

function toRecord(row: EvidenceRow): EvidenceRecord {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    kind: row.kind,
    sourceLevel: row.source_level,
    result: row.result,
    collector: row.collector,
    command: row.command,
    exitCode: row.exit_code,
    summary: row.summary,
    content: row.content,
    contentDigest: row.content_digest,
    uri: row.uri,
    metadata,
    evidenceKey: row.evidence_key,
    correlationId: row.correlation_id,
    collectedAt: row.collected_at,
    createdAt: row.created_at,
  };
}

export function verifyEvidenceDigest(record: EvidenceRecord): boolean {
  return evidenceDigest(record.content) === record.contentDigest;
}

function toView(record: EvidenceRecord): EvidenceView {
  return { ...record, digestValid: verifyEvidenceDigest(record) };
}

function validateEvidenceInput(db: DB, input: RecordEvidenceInput): string[] {
  const issues: string[] = [];
  if (!input.runId || typeof input.runId !== "string") issues.push("run_id_missing");
  if (!EVIDENCE_KINDS.includes(input.kind)) issues.push("kind_invalid");
  if (!EVIDENCE_SOURCE_LEVELS.includes(input.sourceLevel)) issues.push("source_level_invalid");
  if (input.result !== undefined && !EVIDENCE_RESULTS.includes(input.result)) {
    issues.push("result_invalid");
  }
  if (typeof input.collector !== "string" || input.collector.trim().length === 0) {
    issues.push("collector_missing");
  }
  if (
    input.exitCode !== undefined &&
    input.exitCode !== null &&
    !Number.isInteger(input.exitCode)
  ) {
    issues.push("exit_code_invalid");
  }
  if (issues.length > 0) return issues;

  const run = db.prepare("SELECT id FROM run WHERE id = ?").get(input.runId) as
    | { id: string }
    | undefined;
  if (!run) issues.push("run_not_found");

  if (input.taskId) {
    const task = db
      .prepare("SELECT run_id FROM task WHERE id = ?")
      .get(input.taskId) as { run_id: string } | undefined;
    if (!task || task.run_id !== input.runId) issues.push("task_not_in_run");
  }
  if (input.attemptId) {
    const attempt = db
      .prepare("SELECT run_id, task_id FROM task_attempt WHERE id = ?")
      .get(input.attemptId) as { run_id: string; task_id: string } | undefined;
    if (!attempt || attempt.run_id !== input.runId) {
      issues.push("attempt_not_in_run");
    } else if (input.taskId && attempt.task_id !== input.taskId) {
      issues.push("attempt_task_mismatch");
    }
  }
  return issues;
}

/** 追加一条证据；同一 evidenceKey 的重放返回原记录，不覆盖、不重复计数。 */
export function recordEvidence(db: DB, input: RecordEvidenceInput): EvidenceRecord {
  const issues = validateEvidenceInput(db, input);
  if (issues.length > 0) throw new EvidenceValidationError(issues);

  const content = normalizeContent(input.content);
  const contentDigest = evidenceDigest(content);
  const collectedAt = input.collectedAt ?? nowIso();
  const result: EvidenceResult = input.result ?? "info";

  const insert = db.transaction((): EvidenceRecord => {
    if (input.evidenceKey) {
      const existing = db
        .prepare("SELECT * FROM evidence_record WHERE evidence_key = ?")
        .get(input.evidenceKey) as EvidenceRow | undefined;
      if (existing) return toRecord(existing);
    }
    const id = `evidence_${randomUUID()}`;
    db.prepare(
      `INSERT INTO evidence_record
        (id, run_id, task_id, attempt_id, kind, source_level, result, collector,
         command, exit_code, summary, content, content_digest, uri, metadata_json,
         evidence_key, correlation_id, collected_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.taskId ?? null,
      input.attemptId ?? null,
      input.kind,
      input.sourceLevel,
      result,
      input.collector,
      input.command ?? null,
      input.exitCode ?? null,
      input.summary ?? null,
      content,
      contentDigest,
      input.uri ?? null,
      JSON.stringify(input.metadata ?? {}),
      input.evidenceKey ?? null,
      input.correlationId ?? null,
      collectedAt,
      nowIso(),
    );
    return toRecord(
      db.prepare("SELECT * FROM evidence_record WHERE id = ?").get(id) as EvidenceRow,
    );
  });
  return insert.immediate();
}

function listEvidence(
  db: DB,
  where: { column: string; value: string },
): EvidenceRecord[] {
  const rows = db
    .prepare(`SELECT * FROM evidence_record WHERE ${where.column} = ? ORDER BY rowid ASC`)
    .all(where.value) as EvidenceRow[];
  return rows.map(toRecord);
}

export function listEvidenceForRun(db: DB, runId: string): EvidenceRecord[] {
  return listEvidence(db, { column: "run_id", value: runId });
}

export function listEvidenceForTask(db: DB, taskId: string): EvidenceRecord[] {
  return listEvidence(db, { column: "task_id", value: taskId });
}

export function listEvidenceForAttempt(db: DB, attemptId: string): EvidenceRecord[] {
  return listEvidence(db, { column: "attempt_id", value: attemptId });
}

export interface EvidenceGateIssue {
  code: string;
  message: string;
  taskId?: string;
  evidenceIds?: string[];
}

export interface EvidenceConflict {
  kind: string;
  results: string[];
  evidenceIds: string[];
  message: string;
}

export interface TaskCompletionGate {
  taskId: string;
  runId: string;
  status: string;
  passed: boolean;
  acceptanceStatus: TaskAcceptanceStatus;
  requiredLevel: EvidenceSourceLevel;
  /** T5：风险等级与判定原因参与完成门禁。 */
  riskLevel: RiskLevel;
  riskReasons: RiskReason[];
  issues: EvidenceGateIssue[];
  conflicts: EvidenceConflict[];
  evidenceCounts: Record<EvidenceSourceLevel, number>;
}

interface GateTaskRow {
  id: string;
  run_id: string;
  status: string;
  requires_approval: number;
  acceptance_status: string | null;
  expected_artifacts: string | null;
  test_command?: string | null;
  risk_level?: string | null;
  risk_reasons_json?: string | null;
}

/** 默认 requirement 为 platform_fact；可用 ATOMS_EVIDENCE_MIN_LEVEL 提高到独立验证。 */
export function resolveEvidenceMinLevel(
  env: Record<string, string | undefined> = process.env,
): EvidenceSourceLevel {
  return env.ATOMS_EVIDENCE_MIN_LEVEL === "independently_verified"
    ? "independently_verified"
    : "platform_fact";
}

function resultPasses(result: EvidenceResult): boolean {
  return result === "passed" || result === "info";
}

/**
 * 冲突保留策略：同一类证据同时出现 passed/failed，或 Agent 声称完成但存在
 * 失败的验证证据时，两个原始记录都保留，只标记冲突并阻断门禁。
 */
export function detectEvidenceConflicts(records: EvidenceRecord[]): EvidenceConflict[] {
  const conflicts: EvidenceConflict[] = [];
  const decisive = records.filter(
    (record) =>
      record.kind !== "claim" &&
      record.kind !== "approval" &&
      (record.result === "passed" || record.result === "failed"),
  );
  const byKind = new Map<string, EvidenceRecord[]>();
  for (const record of decisive) {
    const list = byKind.get(record.kind) ?? [];
    list.push(record);
    byKind.set(record.kind, list);
  }
  for (const [kind, list] of byKind) {
    const results = Array.from(new Set(list.map((record) => record.result))).sort();
    if (results.includes("passed") && results.includes("failed")) {
      conflicts.push({
        kind,
        results,
        evidenceIds: list.map((record) => record.id),
        message: `${kind} 证据结果冲突：${results.join(" / ")}`,
      });
    }
  }

  const claims = records.filter((record) => record.kind === "claim" && record.result === "passed");
  const failedVerdicts = records.filter(
    (record) =>
      record.kind !== "claim" &&
      record.kind !== "approval" &&
      record.sourceLevel !== "agent_claim" &&
      record.result === "failed",
  );
  if (claims.length > 0 && failedVerdicts.length > 0) {
    conflicts.push({
      kind: "claim",
      results: ["passed", "failed"],
      evidenceIds: [...claims, ...failedVerdicts].map((record) => record.id),
      message: "Agent 声称完成，但平台事实或独立验证结果为失败",
    });
  }
  return conflicts;
}

/** 纯计算：任务完成门禁，不写库。 */
export function evaluateTaskCompletionGate(
  db: DB,
  taskId: string,
  options: { minLevel?: EvidenceSourceLevel } = {},
): TaskCompletionGate | null {
  const riskColumns = columnExists(db, "task", "risk_level")
    ? ", risk_level, risk_reasons_json"
    : "";
  const testColumn = columnExists(db, "task", "test_command") ? ", test_command" : "";
  const task = db
    .prepare(
      `SELECT id, run_id, status, requires_approval, acceptance_status,
              expected_artifacts${testColumn}${riskColumns}
       FROM task WHERE id = ?`,
    )
    .get(taskId) as GateTaskRow | undefined;
  if (!task) return null;

  const riskLevel = (task.risk_level ?? "low") as RiskLevel;
  const riskReasons = parseRiskReasons(task.risk_reasons_json);
  const baseLevel = options.minLevel ?? resolveEvidenceMinLevel();
  const riskLevelRequirement = riskRequiredEvidenceLevel(riskLevel);
  const requiredLevel: EvidenceSourceLevel =
    SOURCE_LEVEL_RANK[riskLevelRequirement] > SOURCE_LEVEL_RANK[baseLevel]
      ? riskLevelRequirement
      : baseLevel;
  const records = listEvidenceForTask(db, taskId);
  const evidenceCounts: Record<EvidenceSourceLevel, number> = {
    agent_claim: 0,
    platform_fact: 0,
    independently_verified: 0,
  };
  for (const record of records) evidenceCounts[record.sourceLevel] += 1;

  const issues: EvidenceGateIssue[] = [];
  const digestMismatch = records.filter((record) => !verifyEvidenceDigest(record));
  if (digestMismatch.length > 0) {
    issues.push({
      code: "evidence_digest_mismatch",
      message: "证据内容摘要不可校验，证据可能被篡改或损坏",
      evidenceIds: digestMismatch.map((record) => record.id),
    });
  }

  const minRank = SOURCE_LEVEL_RANK[requiredLevel];
  const nonClaim = records.filter((record) => record.sourceLevel !== "agent_claim");
  const qualifying = nonClaim.filter(
    (record) =>
      VERIFICATION_KINDS.has(record.kind) &&
      SOURCE_LEVEL_RANK[record.sourceLevel] >= minRank &&
      resultPasses(record.result),
  );
  if (records.length > 0 && nonClaim.length === 0) {
    issues.push({
      code: "claim_only",
      message: "只有 Agent 自述，没有平台事实或独立验证证据",
      evidenceIds: records.map((record) => record.id),
    });
  } else if (qualifying.length === 0) {
    issues.push({
      code: "missing_verification_evidence",
      message: `缺少至少一项来源等级不低于 ${requiredLevel} 的验证证据`,
    });
  }

  if (
    requiredLevel === "independently_verified" &&
    !records.some(
      (record) =>
        record.sourceLevel === "independently_verified" &&
        VERIFICATION_KINDS.has(record.kind) &&
        resultPasses(record.result),
    )
  ) {
    issues.push({
      code: "independent_evidence_required",
      message: "验收要求独立验证证据，但账本中没有独立验证记录",
    });
  }

  // T7：只有真实执行的测试/构建记录才算验证；Agent 自述与内容非空检查都不算。
  const platformTestRecords = records.filter(
    (record) =>
      (record.kind === "test_output" || record.kind === "build_output") &&
      record.sourceLevel !== "agent_claim",
  );
  if (task.test_command && platformTestRecords.length === 0) {
    issues.push({
      code: "missing_test_evidence",
      message: `任务声明了测试命令「${task.test_command}」，但没有真实执行记录`,
    });
  }
  const deliveredFileBlocks = records
    .filter((record) => record.kind === "artifact")
    .reduce((max, record) => {
      const value = record.metadata.fileBlocks;
      return typeof value === "number" && value > max ? value : max;
    }, 0);
  if (!task.test_command && deliveredFileBlocks > 0 && platformTestRecords.length === 0) {
    issues.push({
      code: "code_delivered_without_tests",
      message: `任务交付了 ${deliveredFileBlocks} 个文件，但没有任何真实测试/构建证据`,
    });
  }

  // T5：高风险任务除验证证据外必须有人工通过的审批；风险来源写入门禁结果。
  const riskNeedsApproval = riskRequiresApproval(riskLevel);
  if (
    (task.requires_approval === 1 || riskNeedsApproval) &&
    !records.some((record) => record.kind === "approval" && record.result === "passed")
  ) {
    issues.push({
      code: riskNeedsApproval ? "risk_approval_missing" : "approval_evidence_missing",
      message: riskNeedsApproval
        ? `风险等级 ${riskLevel} 要求审批，但账本中没有通过的审批记录`
        : "任务要求审批，但账本中没有通过的审批记录",
    });
  }

  // T5：高风险任务声明的关键产物必须实际落入产物证据。
  const expectedArtifacts = parseJsonStringArray(task.expected_artifacts);
  if (riskNeedsApproval && expectedArtifacts.length > 0) {
    const artifactPassed = records.some(
      (record) => record.kind === "artifact" && resultPasses(record.result),
    );
    if (!artifactPassed) {
      issues.push({
        code: "risk_artifact_missing",
        message: `风险等级 ${riskLevel} 要求关键产物证据，但没有通过的 artifact 记录`,
      });
    }
  }

  const failedVerdicts = nonClaim.filter(
    (record) => VERIFICATION_KINDS.has(record.kind) && record.result === "failed",
  );
  if (failedVerdicts.length > 0) {
    issues.push({
      code: "verification_failed",
      message: "存在失败的验证证据，完成门禁不能通过",
      evidenceIds: failedVerdicts.map((record) => record.id),
    });
  }

  const conflicts = detectEvidenceConflicts(records);
  if (conflicts.length > 0) {
    issues.push({
      code: "evidence_conflict",
      message: "证据之间存在冲突，原始记录均保留，需人工裁决",
      evidenceIds: conflicts.flatMap((conflict) => conflict.evidenceIds),
    });
  }

  const isDone = task.status === "done";
  const passed = isDone && issues.length === 0;
  return {
    taskId,
    runId: task.run_id,
    status: task.status,
    passed,
    acceptanceStatus: isDone ? (passed ? "ready" : "blocked") : "pending",
    requiredLevel,
    riskLevel,
    riskReasons,
    issues,
    conflicts,
    evidenceCounts,
  };
}

function parseJsonStringArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

/** 计算并落库任务门禁状态；只有状态变化时才写审计事件。 */
export function applyTaskAcceptanceGate(
  db: DB,
  taskId: string,
  options: { minLevel?: EvidenceSourceLevel } = {},
): TaskCompletionGate | null {
  const gate = evaluateTaskCompletionGate(db, taskId, options);
  if (!gate) return null;
  const previous = db
    .prepare("SELECT acceptance_status FROM task WHERE id = ?")
    .get(taskId) as { acceptance_status: string | null } | undefined;
  db.prepare("UPDATE task SET acceptance_status = ? WHERE id = ?").run(
    gate.acceptanceStatus,
    taskId,
  );
  const before = previous?.acceptance_status ?? "pending";
  if (before !== gate.acceptanceStatus && gate.status === "done") {
    const type =
      gate.acceptanceStatus === "blocked"
        ? "task.acceptance_blocked"
        : gate.acceptanceStatus === "ready"
          ? "task.acceptance_ready"
          : null;
    if (type) {
      const latestAttempt = db
        .prepare(
          "SELECT id FROM task_attempt WHERE task_id = ? ORDER BY attempt_no DESC LIMIT 1",
        )
        .get(taskId) as { id: string } | undefined;
      appendEvent(db, gate.runId, type, {
        taskId,
        attemptId: latestAttempt?.id ?? null,
        correlationId: `${gate.runId}:${taskId}`,
        payload: {
          acceptanceStatus: gate.acceptanceStatus,
          requiredLevel: gate.requiredLevel,
          issues: gate.issues,
          conflicts: gate.conflicts,
          evidenceCounts: gate.evidenceCounts,
        },
      });
    }
  }
  return gate;
}

export interface RunCompletionGate {
  runId: string;
  runStatus: string | null;
  acceptanceStatus: RunAcceptanceStatus;
  passed: boolean;
  requiredLevel: EvidenceSourceLevel;
  riskLevel: RiskLevel;
  issues: EvidenceGateIssue[];
  tasks: TaskCompletionGate[];
}

/** 纯计算：Run 级门禁汇总所有已完成任务。 */
export function evaluateRunCompletionGate(
  db: DB,
  runId: string,
  options: { minLevel?: EvidenceSourceLevel } = {},
): RunCompletionGate {
  const run = db
    .prepare("SELECT id, status FROM run WHERE id = ?")
    .get(runId) as { id: string; status: string } | undefined;
  const requiredLevel = options.minLevel ?? resolveEvidenceMinLevel();
  if (!run) {
    return {
      runId,
      runStatus: null,
      acceptanceStatus: "pending",
      passed: false,
      requiredLevel,
      riskLevel: "low",
      issues: [{ code: "run_not_found", message: "执行不存在" }],
      tasks: [],
    };
  }

  const runRiskRow = columnExists(db, "run", "risk_level")
    ? (db.prepare("SELECT risk_level FROM run WHERE id = ?").get(runId) as
        | { risk_level: string | null }
        | undefined)
    : undefined;
  const runRiskLevel = (runRiskRow?.risk_level ?? "low") as RiskLevel;

  const taskIds = (
    db
      .prepare("SELECT id FROM task WHERE run_id = ? AND status = 'done' ORDER BY sort_order ASC")
      .all(runId) as { id: string }[]
  ).map((row) => row.id);
  const tasks = taskIds
    .map((taskId) => evaluateTaskCompletionGate(db, taskId, { minLevel: requiredLevel }))
    .filter((gate): gate is TaskCompletionGate => Boolean(gate));
  const blocked = tasks.filter((gate) => gate.acceptanceStatus === "blocked");
  const unfinished = (
    db
      .prepare(
        "SELECT COUNT(*) AS value FROM task WHERE run_id = ? AND status NOT IN ('done', 'skipped')",
      )
      .get(runId) as { value: number }
  ).value;

  let acceptanceStatus: RunAcceptanceStatus;
  if (run.status === "degraded") {
    // 降级完成（LLM 超时/规划回退）不是正常成功，不允许进入可人工验收状态。
    acceptanceStatus = "blocked";
  } else if (run.status === "failed" || run.status === "cancelled") {
    acceptanceStatus = "not_required";
  } else if (run.status !== "done") {
    acceptanceStatus = "pending";
  } else if (unfinished > 0) {
    acceptanceStatus = "blocked";
  } else if (tasks.length === 0) {
    acceptanceStatus = "not_required";
  } else {
    acceptanceStatus = blocked.length > 0 ? "blocked" : "ready";
  }

  const issues: EvidenceGateIssue[] = [];
  if (run.status === "degraded") {
    issues.push({
      code: "run_degraded",
      message: "执行在 LLM 超时或回退下降级完成，不能视为成功",
    });
  }
  if (
    run.status !== "done" &&
    run.status !== "degraded" &&
    run.status !== "failed" &&
    run.status !== "cancelled"
  ) {
    issues.push({ code: "run_not_terminal", message: "执行尚未结束，完成门禁待评估" });
  }
  if (run.status === "done" && unfinished > 0) {
    issues.push({
      code: "tasks_unfinished",
      message: `Run 已结束但仍有 ${unfinished} 个任务未完成，不能进入可人工验收状态`,
    });
  }
  for (const gate of blocked) {
    issues.push({
      code: "task_acceptance_blocked",
      taskId: gate.taskId,
      message: `任务 ${gate.taskId} 未提供满足验收要求的证据`,
      evidenceIds: gate.issues.flatMap((issue) => issue.evidenceIds ?? []),
    });
  }

  return {
    runId,
    runStatus: run.status,
    acceptanceStatus,
    passed: acceptanceStatus === "ready" || acceptanceStatus === "not_required",
    requiredLevel,
    riskLevel: maxGateRiskLevel(runRiskLevel, tasks.map((gate) => gate.riskLevel)),
    issues,
    tasks,
  };
}

function maxGateRiskLevel(current: RiskLevel, levels: RiskLevel[]): RiskLevel {
  return levels.reduce<RiskLevel>(
    (max, level) => (RISK_LEVEL_RANK[level] > RISK_LEVEL_RANK[max] ? level : max),
    current,
  );
}

/** 计算并落库 Run 门禁状态；blocked/ready 变化时写审计事件。 */
export function applyRunAcceptanceGate(
  db: DB,
  runId: string,
  options: { minLevel?: EvidenceSourceLevel } = {},
): RunCompletionGate {
  const gate = evaluateRunCompletionGate(db, runId, options);
  const previous = db
    .prepare("SELECT acceptance_status FROM run WHERE id = ?")
    .get(runId) as { acceptance_status: string | null } | undefined;
  db.prepare("UPDATE run SET acceptance_status = ? WHERE id = ?").run(
    gate.acceptanceStatus,
    runId,
  );
  const before = previous?.acceptance_status ?? "pending";
  if (before !== gate.acceptanceStatus) {
    const type =
      gate.acceptanceStatus === "blocked"
        ? "run.acceptance_blocked"
        : gate.acceptanceStatus === "ready"
          ? "run.acceptance_ready"
          : null;
    if (type) {
      appendEvent(db, runId, type, {
        payload: {
          acceptanceStatus: gate.acceptanceStatus,
          requiredLevel: gate.requiredLevel,
          issues: gate.issues,
        },
      });
    }
  }
  return gate;
}

export interface EvidenceChainAttempt {
  id: string;
  attemptNo: number;
  status: string;
  workerId: string;
  startedAt: string | null;
  finishedAt: string | null;
  evidence: EvidenceView[];
}

export interface EvidenceChainTask {
  id: string;
  title: string;
  status: string;
  acceptanceStatus: TaskAcceptanceStatus;
  gate: TaskCompletionGate | null;
  evidence: EvidenceView[];
  attempts: EvidenceChainAttempt[];
}

export interface EvidenceChain {
  runId: string;
  runStatus: string | null;
  acceptanceStatus: RunAcceptanceStatus;
  gate: RunCompletionGate;
  runEvidence: EvidenceView[];
  tasks: EvidenceChainTask[];
}

/** 按 Run → Task → Attempt 输出证据链，并校验每条内容摘要。 */
export function getEvidenceChain(db: DB, runId: string): EvidenceChain | null {
  const run = db.prepare("SELECT id, status FROM run WHERE id = ?").get(runId) as
    | { id: string; status: string }
    | undefined;
  if (!run) return null;

  const taskRows = db
    .prepare(
      "SELECT id, title, status, acceptance_status FROM task WHERE run_id = ? ORDER BY sort_order ASC",
    )
    .all(runId) as {
    id: string;
    title: string;
    status: string;
    acceptance_status: string | null;
  }[];

  const tasks: EvidenceChainTask[] = taskRows.map((task) => {
    const attemptRows = db
      .prepare(
        `SELECT id, attempt_no, status, worker_id, started_at, finished_at
         FROM task_attempt WHERE task_id = ? ORDER BY attempt_no ASC`,
      )
      .all(task.id) as {
      id: string;
      attempt_no: number;
      status: string;
      worker_id: string;
      started_at: string | null;
      finished_at: string | null;
    }[];
    const taskEvidence = listEvidenceForTask(db, task.id).map(toView);
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      acceptanceStatus: (task.acceptance_status ?? "pending") as TaskAcceptanceStatus,
      gate: evaluateTaskCompletionGate(db, task.id),
      evidence: taskEvidence,
      attempts: attemptRows.map((attempt) => ({
        id: attempt.id,
        attemptNo: attempt.attempt_no,
        status: attempt.status,
        workerId: attempt.worker_id,
        startedAt: attempt.started_at,
        finishedAt: attempt.finished_at,
        evidence: listEvidenceForAttempt(db, attempt.id).map(toView),
      })),
    };
  });

  const gate = evaluateRunCompletionGate(db, runId);
  const runEvidence = listEvidenceForRun(db, runId)
    .filter((record) => record.taskId === null)
    .map(toView);

  return {
    runId,
    runStatus: run.status,
    acceptanceStatus: gate.acceptanceStatus,
    gate,
    runEvidence,
    tasks,
  };
}
