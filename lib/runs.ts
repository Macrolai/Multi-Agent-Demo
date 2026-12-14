import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type AgentKey,
  AGENTS,
  directMention,
  type ProjectContext,
} from "@/lib/agents";
import {
  createRunPlan,
  type PlanOutcome,
} from "@/lib/planning";
import {
  generateMacroOutput,
  type AgentReply,
  type LlmConfig,
  type LlmStreamer,
  type LlmStreamHooks,
} from "@/lib/llm";
import { effectiveLlmConfig } from "@/lib/settings";
import { queueConversationSummary } from "@/lib/history-summary";
import { addUserMessage, type ConversationSummary, getConversation } from "@/lib/conversations";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { linkMessageInputs } from "@/lib/attachments";
import {
  buildContextBundle,
  buildContextBundleForMessage,
  getRunContextView,
  loadMessageContextBundle,
  loadRunContextBundle,
  parseContextPriority,
  saveMessageContextSnapshot,
  saveRunContext,
  type ContextBundle,
  type RunContextView,
} from "@/lib/context";
import {
  finalizeRunArtifactStatus,
  rebuildProjectReadme,
  writeArtifact,
} from "@/lib/artifacts";
import { appendEvent, listRunEvents, type RunEventView } from "@/lib/run-events";
import {
  acquireRunLease,
  beginTaskAttempt,
  beginSideEffect,
  cancelTaskAttempt,
  claimTaskAttempt,
  completeTaskAttempt,
  digestText,
  DEFAULT_HEARTBEAT_MS,
  failTaskAttempt,
  finishSideEffect,
  getWorkerId,
  heartbeatTaskAttempt,
  listAttemptsForRun,
  listCheckpointsForRun,
  recordCheckpoint,
  recoverOrphanedAttempts,
  releaseRunLease,
  releaseTaskAttemptForRetry,
  renewRunLease,
  taskCorrelationId,
  type TaskAttempt,
  type TaskCheckpoint,
} from "@/lib/attempts";
import {
  acknowledgeMessagesForTask,
  consumeMessagesForTask,
  deadLetterMessagesForTask,
  HandoffContractError,
  listMessagesForRun,
  renderHandoffText,
  sendAgentMessage,
  type AgentMessage,
} from "@/lib/mailbox";
import {
  createLlmAgentAdapter,
  type AgentAdapter,
} from "@/lib/execution";
import {
  enforceRunTaskEnvelopes,
  rejectTaskContract,
  TaskEnvelopeError,
  type FailureTakeoverKey,
} from "@/lib/task-envelope";
import { getRunSnapshot, writeRunSnapshotFromDb, type RunSnapshot } from "@/lib/snapshots";
import {
  initializePlan,
  listPlanVersions,
  replacePlan,
  type RunPlanVersion,
} from "@/lib/plans";
import { insertPlanTasks } from "@/lib/plan-tasks";
import {
  decideRun,
  getPendingApproval,
  hasApprovedDecision,
  listDecisionsForRun,
  requestApproval,
  type RunDecision,
} from "@/lib/decisions";
import { evaluateTaskPolicy } from "@/lib/policy";
import {
  emitPolicyResolved,
  ensureRunPolicySnapshot,
  freezeRunPolicy,
} from "@/lib/security/policy-store";
import {
  defaultCapabilitiesForAgent,
  evaluateCapability,
  isCapability,
  type Capability,
} from "@/lib/security/policy-engine";
import { CredentialBroker } from "@/lib/security/credential-broker";
import { ToolGateway, ToolPolicyError } from "@/lib/tools/registry";
import { createFsTools, FsPolicyError } from "@/lib/tools/fs";
import { createCommandTool } from "@/lib/tools/command";
import { createHttpTool } from "@/lib/tools/http";
import type { SandboxExecution } from "@/lib/sandbox";
import {
  hasPendingEscalation,
  listEscalationsForRun,
  startEscalation,
  type RunEscalation,
} from "@/lib/escalation";
import {
  refreshRunRisk,
  refreshTaskRisk,
  riskRequiresApproval,
  parseRiskReasons,
  type RiskLevel,
  type RiskReason,
} from "@/lib/risk";
import {
  enqueueRunCompensations,
  listCompensationsForRun,
  runCompensations,
  type CompensationAction,
} from "@/lib/compensation";
import {
  checkTenantQuota,
  recordRunStarted,
  recordRunUsageOnce,
  resolveTenantId,
  RunQuotaExceededError,
} from "@/lib/tenants";
import { resolveTrace } from "@/lib/tracing";
import {
  applyRunAcceptanceGate,
  applyTaskAcceptanceGate,
  listEvidenceForRun,
  recordEvidence,
  type EvidenceRecord,
  type RunAcceptanceStatus,
  type TaskAcceptanceStatus,
} from "@/lib/evidence";
import { parseFileBlocks, type FileBlockParseResult } from "@/lib/file-blocks";
import {
  commitWorkspace,
  createTaskWorkspace,
  discardWorkspace,
  listWorkspacesForRun,
  mergeWorkspace,
  recordWorkspaceTest,
  reviewWorkspace,
  workspaceRootDir,
  type TaskWorkspace,
} from "@/lib/workspaces";
import {
  globalSemaphore,
  resolveConcurrency,
  type ConcurrencyConfig,
} from "@/lib/concurrency";
import {
  classifyError,
  classifyErrorMessage,
  demoInjectedFailure,
  leaseExpiredFailure,
  mergeRetryPolicy,
  retryDelayMs,
  shouldRetry,
  type RetryPolicy,
} from "@/lib/run-errors";

export { appendEvent, listRunEvents };
export type { RunEventView } from "@/lib/run-events";

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "done"
  | "degraded"
  | "failed"
  | "cancelled";
const TERMINAL_RUN_STATUSES: RunStatus[] = ["done", "degraded", "failed", "cancelled"];
export type TaskStatus = "todo" | "running" | "done" | "failed" | "skipped";

export interface RunSummary {
  id: string;
  /** 阶段 4：W3C trace id；旧数据回退为 run id。 */
  traceId: string;
  tenantId: string;
  planVersion: number;
  conversationId: string;
  triggerType: string;
  triggerId: string | null;
  triggerMessageId: string | null;
  userInput: string;
  mode: string;
  status: RunStatus;
  /** T4：完成门禁的人工验收状态（与执行状态分离）。 */
  acceptanceStatus: RunAcceptanceStatus;
  /** T5：Run 级风险等级（任务风险聚合 + 跨租户等信号）。 */
  riskLevel: RiskLevel;
  riskReasons: RiskReason[];
  cancelRequested: boolean;
  artifactWriteStatus: string | null;
  planSource: string | null;
  planError: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RunTask {
  id: string;
  runId: string;
  title: string;
  assigneeKey: Exclude<AgentKey, "macro">;
  status: TaskStatus;
  outputMd: string | null;
  goalMd: string | null;
  rationale: string | null;
  instructionsMd: string | null;
  acceptanceCriteria: string[];
  dependsOn: string[];
  /** T3：任务信封的预期产物、失败接管人与单次执行超时预算。 */
  expectedArtifacts: string[];
  failureTakeover: FailureTakeoverKey;
  timeoutMs: number;
  /** 产出用途（恢复执行时不再依赖内存中的 Plan）。 */
  purpose: string | null;
  errorClass: string | null;
  errorMessage: string | null;
  /** 阶段 4：计划版本与审批标记。 */
  planVersion: number;
  requiresApproval: boolean;
  /** T4：任务完成门禁结果。 */
  acceptanceStatus: TaskAcceptanceStatus;
  /** T5：任务风险等级与可审计判定原因。 */
  riskLevel: RiskLevel;
  riskReasons: RiskReason[];
  /** T7：任务声明的能力与可选真实测试命令。 */
  requiredCapabilities: Capability[];
  testCommand: { command: string; args: string[] } | null;
  /** 阶段 2：DAG 就绪状态。todo 且依赖全部成功时为 true。 */
  ready: boolean;
  /** 尚未满足的前置任务 id，用于页面展示“等待依赖”。 */
  blockedBy: string[];
  attemptCount: number;
  sortOrder: number;
}

interface RunRow {
  id: string;
  tenant_id: string;
  plan_version: number;
  trace_id: string | null;
  conversation_id: string;
  trigger_type: string;
  trigger_id: string | null;
  trigger_message_id: string | null;
  user_input: string;
  mode: string;
  status: RunStatus;
  acceptance_status: string | null;
  risk_level?: string | null;
  risk_reasons_json?: string | null;
  cancel_requested: number;
  artifact_write_status: string | null;
  plan_source: string | null;
  plan_error: string | null;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
}

interface TaskRow {
  id: string;
  run_id: string;
  title: string;
  assignee_key: Exclude<AgentKey, "macro">;
  status: TaskStatus;
  output_md: string | null;
  goal_md: string | null;
  rationale: string | null;
  instructions_md: string | null;
  acceptance_md: string | null;
  depends_on: string | null;
  expected_artifacts: string | null;
  failure_takeover_key: string | null;
  timeout_ms: number | null;
  purpose: string | null;
  plan_version: number;
  requires_approval: number;
  acceptance_status: string | null;
  risk_level?: string | null;
  risk_reasons_json?: string | null;
  required_capabilities?: string | null;
  test_command?: string | null;
  test_args_json?: string | null;
  error_class: string | null;
  error_message: string | null;
  sort_order: number;
}

export function toRun(row: RunRow): RunSummary {
  return {
    id: row.id,
    traceId: row.trace_id ?? row.id,
    tenantId: row.tenant_id,
    planVersion: row.plan_version,
    conversationId: row.conversation_id,
    triggerType: row.trigger_type,
    triggerId: row.trigger_id,
    triggerMessageId: row.trigger_message_id,
    userInput: row.user_input,
    mode: row.mode,
    status: row.status,
    acceptanceStatus: (row.acceptance_status ?? "pending") as RunAcceptanceStatus,
    riskLevel: (row.risk_level ?? "low") as RiskLevel,
    riskReasons: parseRiskReasons(row.risk_reasons_json),
    cancelRequested: row.cancel_requested === 1,
    artifactWriteStatus: row.artifact_write_status,
    planSource: row.plan_source,
    planError: row.plan_error,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toTask(row: TaskRow): RunTask {
  return {
    id: row.id,
    runId: row.run_id,
    title: row.title,
    assigneeKey: row.assignee_key,
    status: row.status,
    outputMd: row.output_md,
    goalMd: row.goal_md,
    rationale: row.rationale,
    instructionsMd: row.instructions_md,
    acceptanceCriteria: parseStringArray(row.acceptance_md),
    dependsOn: parseStringArray(row.depends_on),
    expectedArtifacts: parseStringArray(row.expected_artifacts),
    failureTakeover: (row.failure_takeover_key as FailureTakeoverKey | null) ?? "macro",
    timeoutMs: row.timeout_ms && row.timeout_ms > 0 ? row.timeout_ms : 600_000,
    purpose: row.purpose,
    planVersion: row.plan_version,
    requiresApproval: row.requires_approval === 1,
    acceptanceStatus: (row.acceptance_status ?? "pending") as TaskAcceptanceStatus,
    riskLevel: (row.risk_level ?? "low") as RiskLevel,
    riskReasons: parseRiskReasons(row.risk_reasons_json),
    requiredCapabilities: parseCapabilities(
      row.required_capabilities,
      row.assignee_key,
    ),
    testCommand: row.test_command
      ? { command: row.test_command, args: parseStringArray(row.test_args_json ?? null) }
      : null,
    errorClass: row.error_class,
    errorMessage: row.error_message,
    ready: row.status === "todo",
    blockedBy: [],
    attemptCount: 0,
    sortOrder: row.sort_order,
  };
}

function parseStringArray(value: string | null): string[] {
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

/** T7：历史任务没有能力列或数据损坏时，退回该角色的最小默认能力。 */
function parseCapabilities(
  value: string | null | undefined,
  agentKey: Exclude<AgentKey, "macro">,
): Capability[] {
  const parsed = parseStringArray(value ?? null).filter(isCapability);
  return parsed.length > 0 ? parsed : defaultCapabilitiesForAgent(agentKey);
}

/** 声明了测试命令但未执行成功：任务必须失败，不得退回“内容非空即成功”。 */
class TaskVerificationError extends Error {
  readonly errorClass: "policy" | "permanent";
  readonly code: string;

  constructor(
    message: string,
    errorClass: "policy" | "permanent" = "permanent",
    code = "test_failed",
  ) {
    super(message);
    this.name = "TaskVerificationError";
    this.errorClass = errorClass;
    this.code = code;
  }
}

/** 规划阶段的能力探测使用稳定操作名，实际工具调用会再按具体参数判定一次。 */
function capabilityProbe(capability: Capability): { operation: string; resource: string } {
  switch (capability) {
    case "fs.read":
    case "artifact.read":
      return { operation: "read", resource: "workspace" };
    case "fs.write":
    case "artifact.write":
      return { operation: "write", resource: "workspace" };
    case "command.exec":
      return { operation: "exec", resource: "workspace" };
    case "git.commit":
      return { operation: "commit", resource: "workspace" };
    case "network.http":
      return { operation: "request", resource: "egress" };
    case "external.deploy":
      return { operation: "deploy", resource: "deploy" };
  }
}

export function getRun(db: DB, id: string): RunSummary | null {
  const row = db.prepare("SELECT * FROM run WHERE id = ?").get(id) as RunRow | undefined;
  return row ? toRun(row) : null;
}

export function getLatestRunForConversation(db: DB, conversationId: string): RunSummary | null {
  const row = db
    .prepare("SELECT * FROM run WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(conversationId) as RunRow | undefined;
  return row ? toRun(row) : null;
}

export function listRunTasks(db: DB, runId: string): RunTask[] {
  const rows = db
    .prepare("SELECT * FROM task WHERE run_id = ? ORDER BY sort_order ASC")
    .all(runId) as TaskRow[];
  const done = new Set(
    rows.filter((row) => row.status === "done").map((row) => row.id),
  );
  const attemptCounts = new Map(
    (
      db
        .prepare(
          "SELECT task_id, COUNT(*) AS value FROM task_attempt WHERE run_id = ? GROUP BY task_id",
        )
        .all(runId) as { task_id: string; value: number }[]
    ).map((row) => [row.task_id, row.value]),
  );
  return rows.map((row) => {
    const task = toTask(row);
    task.blockedBy = task.dependsOn.filter((dependency) => !done.has(dependency));
    task.ready = task.status === "todo" && task.blockedBy.length === 0;
    task.attemptCount = attemptCounts.get(task.id) ?? 0;
    return task;
  });
}

function projectContext(
  db: DB,
  conversationId: string,
): (ProjectContext & { id: string }) | null {
  const row = db
    .prepare(
      `SELECT p.id, p.name, p.description, p.folder_path
       FROM conversation c JOIN project p ON p.id = c.project_id
       WHERE c.id = ?`,
    )
    .get(conversationId) as
    | { id: string; name: string; description: string | null; folder_path: string }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    folderPath: row.folder_path,
  };
}

async function persistRunArtifacts(
  db: DB,
  runId: string,
  projectId: string | null,
): Promise<void> {
  // 普通会话没有项目目录，但产出同样由服务端持久化并需要汇总写入状态。
  finalizeRunArtifactStatus(db, runId);
  if (projectId) rebuildProjectReadme(db, projectId);
}

export interface StartRunResult {
  run: RunSummary;
  messageId: string;
  conversation: ConversationSummary;
}

/** Persist the user message and Run, then hand execution to the orchestrator. */
export function startRunForConversation(
  db: DB,
  conversationId: string,
  content: string,
  inputs: {
    attachmentIds?: unknown;
    contextRefIds?: unknown;
    contextRefMessageIds?: unknown;
    replyToMessageId?: unknown;
    contextPriority?: unknown;
    /** 阶段 4：上游 W3C traceparent，用于 trace 传播。 */
    traceparent?: unknown;
  } = {},
): { ok: true; value: StartRunResult & { warnings: string[] } } | { ok: false; code: string; message: string; status: number } {
  // 阶段 4：多租户配额/预算在写入用户消息前检查，避免产生幽灵消息。
  const tenantId = resolveTenantId(db, conversationId);
  const quota = checkTenantQuota(db, tenantId);
  if (!quota.ok) return { ok: false, code: quota.code, message: quota.message, status: 429 };

  const cleanedContent = content.replace(/\[fail:(mark|michael|martin|max)\]\s*/gi, "").trim();
  const visibleContent = cleanedContent || content;
  const added = addUserMessage(db, conversationId, visibleContent, {
    replyToMessageId:
      typeof inputs.replyToMessageId === "string" ? inputs.replyToMessageId : null,
  });
  if (!added.ok) return added;

  const { warnings } = linkMessageInputs(db, added.message.id, conversationId, inputs);

  // 发送时固化上下文：引用、附件、引用回复与历史在此刻固定，Run/重试优先复用。
  try {
    const bundled = buildContextBundleForMessage(db, added.message.id, {
      priority: parseContextPriority(inputs.contextPriority),
    });
    saveMessageContextSnapshot(db, added.message.id, bundled, "send_snapshot");
  } catch (error) {
    console.error("send-time context snapshot failed", error);
  }

  const now = nowIso();
  const runId = `run_${randomUUID()}`;
  const trace = resolveTrace(
    typeof inputs.traceparent === "string" ? inputs.traceparent : null,
  );
  db.prepare(
    `INSERT INTO run
      (id, conversation_id, trigger_type, trigger_id, trigger_message_id, user_input, mode, status,
       cancel_requested, artifact_write_status, tenant_id, plan_version, trace_id, started_at, finished_at)
     VALUES (?, ?, 'user', NULL, ?, ?, ?, 'queued', 0, NULL, ?, 1, ?, NULL, NULL)`,
  ).run(
    runId,
    conversationId,
    added.message.id,
    content,
    directMention(content) ? "direct" : "decompose",
    tenantId,
    trace.traceId,
  );
  db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(runId, added.message.id);
  recordRunStarted(db, runId);
  // T7：Run 创建即冻结策略快照；之后的配置变化不会扩大本次执行权限。
  freezeRunPolicy(db, runId);

  const run = getRun(db, runId)!;
  if (process.env.ATOMS_EXECUTOR_DISABLED !== "1") {
    void executeRun(db, runId).catch((error) => {
      console.error("run execution failed", error);
      try {
        db.prepare("UPDATE run SET status = 'failed', finished_at = ?, error_message = ? WHERE id = ?").run(
          nowIso(),
          "executor crashed",
          runId,
        );
        applyRunAcceptanceGate(db, runId);
      } catch {
        // ignore secondary failure
      }
    });
  }

  return {
    ok: true,
    value: {
      run,
      messageId: added.message.id,
      conversation: added.conversation,
      warnings,
    },
  };
}

export function createRun(
  db: DB,
  conversationId: string,
  input: string,
  options: {
    triggerType?: "user" | "schedule";
    triggerId?: string | null;
    triggerMessageId?: string | null;
    mode?: string;
    traceparent?: string | null;
  } = {},
): RunSummary {
  // T2：所有经 createRun 的入口（重试、定时任务等）都执行同一配额/预算检查，
  // 不再只依赖 startRunForConversation 的前置校验。超限抛出 RunQuotaExceededError。
  const tenantId = resolveTenantId(db, conversationId);
  const quota = checkTenantQuota(db, tenantId);
  if (!quota.ok) throw new RunQuotaExceededError(quota.code, quota.message);

  const id = `run_${randomUUID()}`;
  const trace = resolveTrace(options.traceparent ?? null);
  db.prepare(
    `INSERT INTO run
      (id, conversation_id, trigger_type, trigger_id, trigger_message_id, user_input, mode, status,
       cancel_requested, artifact_write_status, tenant_id, plan_version, trace_id, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, ?, 1, ?, NULL, NULL)`,
  ).run(
    id,
    conversationId,
    options.triggerType ?? "user",
    options.triggerId ?? null,
    options.triggerMessageId ?? null,
    input,
    options.mode ?? "decompose",
    tenantId,
    trace.traceId,
  );
  recordRunStarted(db, id);
  freezeRunPolicy(db, id);
  return getRun(db, id)!;
}

export function requestStop(db: DB, runId: string): RunSummary | null {
  const run = getRun(db, runId);
  if (!run) return null;
  if (
    (run.status === "queued" ||
      run.status === "running" ||
      run.status === "waiting_input") &&
    !run.cancelRequested
  ) {
    // 取消是持久化事实：先落库，Worker 在任务边界与生成前后协作式检查。
    db.prepare("UPDATE run SET cancel_requested = 1 WHERE id = ?").run(runId);
    appendEvent(db, runId, "run.cancel_requested", {
      payload: { requestedAt: nowIso() },
    });
  }
  return getRun(db, runId);
}

export function listRunsForConversation(db: DB, conversationId: string): RunSummary[] {
  const rows = db
    .prepare("SELECT * FROM run WHERE conversation_id = ? ORDER BY rowid DESC")
    .all(conversationId) as RunRow[];
  return rows.map(toRun);
}

export interface RunDetail extends RunSummary {
  tasks: RunTask[];
  events: RunEventView[];
  attempts: TaskAttempt[];
  checkpoints: TaskCheckpoint[];
  /** 阶段 2：持久化 mailbox，页面/审计可还原显式 handoff 与死信。 */
  messages: AgentMessage[];
  /** 阶段 3：Run 物化快照（派生数据，可重建）。 */
  snapshot: RunSnapshot | null;
  /** 阶段 4：计划版本、审批决策与补偿动作。 */
  plans: RunPlanVersion[];
  decisions: RunDecision[];
  compensations: CompensationAction[];
  /** T2：每个 Task/Attempt 的隔离执行工作区及其生命周期。 */
  workspaces: TaskWorkspace[];
  /** T4：统一证据账本（只追加，不覆盖）。 */
  evidence: EvidenceRecord[];
  /** T5：升级链记录（重试耗尽 → 接管 → 人工决策 → 终态）。 */
  escalations: RunEscalation[];
  context: RunContextView | null;
}

export function getRunDetail(db: DB, runId: string): RunDetail | null {
  const run = getRun(db, runId);
  if (!run) return null;
  return {
    ...run,
    tasks: listRunTasks(db, runId),
    events: listRunEvents(db, runId),
    attempts: listAttemptsForRun(db, runId),
    checkpoints: listCheckpointsForRun(db, runId),
    messages: listMessagesForRun(db, runId),
    snapshot: getRunSnapshot(db, runId),
    plans: listPlanVersions(db, runId),
    decisions: listDecisionsForRun(db, runId),
    compensations: listCompensationsForRun(db, runId),
    workspaces: listWorkspacesForRun(db, runId),
    evidence: listEvidenceForRun(db, runId),
    escalations: listEscalationsForRun(db, runId),
    context: getRunContextView(db, runId),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** T2：Attempt 工作区内的产物暂存路径；合并前不会写入项目目录。 */
function workspaceOutputPath(index: number, agentKey: string, taskId: string): string {
  return `outputs/${String(index + 1).padStart(2, "0")}-${agentKey}-${taskId}.md`;
}

/**
 * 工作区是隔离与审计设施，不是执行主链路的硬依赖：
 * 创建失败时记录日志并降级为原有直接落盘，任务仍可完成。
 */
function safeCreateTaskWorkspace(
  db: DB,
  input: { runId: string; taskId: string; attemptId: string; owner: string },
): TaskWorkspace | null {
  try {
    return createTaskWorkspace(db, input);
  } catch (error) {
    console.error("task workspace creation failed", input.taskId, error);
    return null;
  }
}

function chunkText(text: string, size = 36): string[] {
  const chars = Array.from(text);
  const chunks: string[] = [];
  for (let index = 0; index < chars.length; index += size) {
    chunks.push(chars.slice(index, index + size).join(""));
  }
  return chunks;
}

function insertAgentMessage(
  db: DB,
  conversationId: string,
  runId: string,
  agentKey: AgentKey,
  content: string,
  thinking: string | null = null,
): void {
  db.prepare(
    `INSERT INTO message (id, conversation_id, sender_type, sender_key, content_md, thinking_md, run_id, created_at)
     VALUES (?, ?, 'agent', ?, ?, ?, ?, ?)`,
  ).run(
    `msg_${randomUUID()}`,
    conversationId,
    agentKey,
    content,
    thinking?.trim() ? thinking : null,
    runId,
    nowIso(),
  );
}

interface CollectedReply {
  text: string;
  thinking: string;
  cancelled: boolean;
  /** 适配层给出的结构化状态；缺省由错误/取消推导。 */
  agentStatus: "succeeded" | "failed" | "cancelled" | null;
  /** 适配层回退时保留的可读失败原因；纯离线降级为空。 */
  error: string | null;
}

/**
 * 执行一次 Agent 生成：LLM 可用时流式产出思考与正文事件；
 * 不可用时回退到离线确定性输出，并按原节奏分块，保持前端体验一致。
 */
async function collectReply(
  db: DB,
  runId: string,
  agentKey: AgentKey,
  taskId: string | null,
  generate: (hooks: LlmStreamHooks, config: LlmConfig | null) => Promise<AgentReply>,
  delay: number,
  trackCancellation = true,
  attemptMeta: { attemptId: string | null; correlationId: string | null } = {
    attemptId: null,
    correlationId: null,
  },
): Promise<CollectedReply> {
  let cancelled = false;
  const isCancelled = () => {
    if (!trackCancellation) return false;
    const currentRun = getRun(db, runId);
    if (!currentRun) {
      // Run 被删除（级联删除任务/项目）后不再继续生成，也不再写任何库记录。
      cancelled = true;
      return true;
    }
    if (currentRun.cancelRequested) {
      cancelled = true;
      return true;
    }
    return false;
  };

  const reply = await generate(
    {
      isCancelled,
      sessionId: getRun(db, runId)?.conversationId ?? runId,
      onThinking: (text) => {
        if (!text) return;
        appendEvent(db, runId, "agent.thinking", {
          agentKey,
          taskId,
          attemptId: attemptMeta.attemptId,
          correlationId: attemptMeta.correlationId,
          payload: { text },
        });
      },
      onDelta: (text) => {
        if (!text) return;
        appendEvent(db, runId, "agent.delta", {
          agentKey,
          taskId,
          attemptId: attemptMeta.attemptId,
          correlationId: attemptMeta.correlationId,
          payload: { text },
        });
      },
    },
    // 每次生成时重新读取配置：页面保存新配置后，后续 Run 立即生效。
    effectiveLlmConfig(db),
  );

  if (reply.source === "fallback" && reply.error) {
    appendEvent(db, runId, "agent.fallback", {
      agentKey,
      taskId,
      attemptId: attemptMeta.attemptId,
      correlationId: attemptMeta.correlationId,
      payload: { reason: reply.error },
    });
  }
  // 只有真正的离线降级（无失败原因）才按节奏回放正文；
  // 配置了 LLM 但调用失败时交由任务级重试/失败处置，不把降级文本当成产出。
  if (reply.source === "fallback" && !reply.error && !cancelled) {
    for (const chunk of chunkText(reply.text)) {
      if (isCancelled()) break;
      appendEvent(db, runId, "agent.delta", {
        agentKey,
        taskId,
        attemptId: attemptMeta.attemptId,
        correlationId: attemptMeta.correlationId,
        payload: { text: chunk },
      });
      if (delay > 0) await sleep(delay);
    }
  }

  return {
    text: reply.text,
    thinking: reply.thinking,
    cancelled,
    agentStatus: reply.status ?? null,
    error: reply.error ?? null,
  };
}

async function generateSummary(
  db: DB,
  runId: string,
  input: string,
  completed: { agentKey: AgentKey; title: string; output?: string }[],
  failed: { agentKey: AgentKey; title: string } | null,
  cancelled: boolean,
  streamer?: LlmStreamer,
  contextText?: string,
): Promise<{ summary: string; thinking: string }> {
  const reply = await collectReply(
    db,
    runId,
    "macro",
    null,
    (hooks, config) =>
      generateMacroOutput(
        { kind: "summary", goal: input, completed, failed, cancelled, contextText },
        hooks,
        streamer,
        config,
      ),
    0,
    false,
  );
  return { summary: reply.text, thinking: reply.thinking };
}

function setRunStatus(db: DB, runId: string, status: RunStatus, errorMessage: string | null = null) {
  db.prepare("UPDATE run SET status = ?, finished_at = ?, error_message = ? WHERE id = ?").run(
    status,
    TERMINAL_RUN_STATUSES.includes(status) ? nowIso() : null,
    errorMessage,
    runId,
  );
  // 终态时记账并物化快照，页面/审计优先读取；失败不影响执行主链路。
  if (TERMINAL_RUN_STATUSES.includes(status)) {
    try {
      recordRunUsageOnce(db, runId);
    } catch (error) {
      console.error("run usage recording failed", runId, error);
    }
    try {
      writeRunSnapshotFromDb(db, runId);
    } catch (error) {
      console.error("run snapshot failed", runId, error);
    }
  }
}

function skipRemaining(
  db: DB,
  run: RunSummary,
  tasks: RunTask[],
  fromIndex: number,
  reason: string,
): void {
  for (let index = fromIndex; index < tasks.length; index += 1) {
    const task = tasks[index];
    // 本地 tasks 是调度快照；以数据库当前状态为准，避免把已完成/失败的任务改写成 skipped。
    const result = db
      .prepare("UPDATE task SET status = 'skipped' WHERE id = ? AND status = 'todo'")
      .run(task.id);
    if (result.changes === 1) {
      appendEvent(db, run.id, "task.skipped", {
        agentKey: task.assigneeKey,
        taskId: task.id,
        payload: { reason },
      });
    }
  }
}

export interface ExecuteOptions {
  chunkDelayMs?: number;
  failAgent?: Exclude<AgentKey, "macro">;
  directAgent?: Exclude<AgentKey, "macro">;
  /** 测试注入用；生产环境使用 OpenAI-compatible 流式客户端。 */
  llmStreamer?: LlmStreamer;
  /** 规划阶段的测试注入；未提供时回退 llmStreamer 或真实客户端。 */
  planStreamer?: LlmStreamer;
  /** 重试场景：优先复用该 Run 已持久化的上下文快照。 */
  reuseContextFromRunId?: string;
  /** 历史摘要异步生成的测试注入。 */
  summaryStreamer?: LlmStreamer;
  /** 阶段 1：失败重试策略（maxAttempts 为任务级总尝试次数）。 */
  retryPolicy?: Partial<RetryPolicy>;
  /** 阶段 2：并发池上限；未提供时读取 ATOMS_ORCHESTRATOR_CONCURRENCY 等环境变量。 */
  concurrency?: Partial<ConcurrencyConfig>;
  /** 阶段 3：执行平面适配器；未提供时使用 LLM/离线回退适配器。 */
  agentAdapter?: AgentAdapter;
  /** 测试注入：完成第 N 个任务后模拟进程退出，用于验证断点恢复。 */
  interruptAfterTask?: number;
}

function scheduleConversationSummary(
  db: DB,
  conversationId: string,
  streamer?: LlmStreamer,
): void {
  const pending = queueConversationSummary(db, conversationId, { streamer });
  pending?.catch((error) => {
    console.error("conversation summary generation failed", error);
  });
}

const activeExecutions = new Map<string, number>();
const RUN_LEASE_RENEW_MS = 15_000;

/**
 * 多 Worker 入口：Run 级编排租约 + 进程内去重。
 * 同一 Run 跨进程只有一个编排者；任务级原子领取仍是最终正确性边界。
 */
export async function executeRun(
  db: DB,
  runId: string,
  options: ExecuteOptions = {},
): Promise<RunSummary> {
  const existing = getRun(db, runId);
  if (!existing) throw new Error(`run not found: ${runId}`);
  if (TERMINAL_RUN_STATUSES.includes(existing.status)) return existing;
  if (activeExecutions.has(runId)) return existing;

  const workerId = getWorkerId();
  const lease = acquireRunLease(db, { runId, workerId });
  if (lease !== "acquired") return getRun(db, runId)!;

  activeExecutions.set(runId, 1);
  const renew = setInterval(() => {
    try {
      renewRunLease(db, { runId, workerId });
    } catch {
      // 续租失败由租约扫描接管，不改变业务状态。
    }
  }, RUN_LEASE_RENEW_MS);
  renew.unref?.();
  try {
    return await executeRunBody(db, runId, options);
  } finally {
    clearInterval(renew);
    activeExecutions.delete(runId);
    try {
      releaseRunLease(db, runId, workerId);
    } catch {
      // 释放失败时租约到期后由扫描回收。
    }
  }
}

/** Serial/DAG orchestrator with durable Attempt records, checkpoints and restart recovery. */
async function executeRunBody(
  db: DB,
  runId: string,
  options: ExecuteOptions = {},
): Promise<RunSummary> {
  const run = getRun(db, runId);
  if (!run) throw new Error(`run not found: ${runId}`);
  if (TERMINAL_RUN_STATUSES.includes(run.status)) return run;

  const conversation = getConversation(db, run.conversationId);
  if (!conversation) throw new Error(`conversation not found: ${run.conversationId}`);

  // T7：运行期只读取冻结快照；旧 Run 在首次执行时补冻结并记录 policy.resolved。
  const runPolicy = ensureRunPolicySnapshot(db, runId);

  const delay = options.chunkDelayMs ?? 35;
  const context = projectContext(db, run.conversationId);
  const input = run.userInput;
  const failToken = input.match(/\[fail:(mark|michael|martin|max)\]/)?.[1] as
    | Exclude<AgentKey, "macro">
    | undefined;
  const failAgent = options.failAgent ?? failToken ?? null;
  const retryPolicy = mergeRetryPolicy(options.retryPolicy);
  const workerId = getWorkerId();
  const agentAdapter =
    options.agentAdapter ??
    createLlmAgentAdapter({ db, streamer: options.llmStreamer });

  const existingTasks = listRunTasks(db, runId);
  const resuming = existingTasks.length > 0;
  let contextBundle: ContextBundle;
  let tasks: RunTask[];

  if (resuming) {
    // T3：恢复入口先校验未开始任务的信封；不合规任务失败，不进入执行队列。
    const contractRejected = enforceRunTaskEnvelopes(db, runId);
    // 断点恢复：计划与任务已持久化，不重新规划，也不重跑已完成任务。
    emitPolicyResolved(db, runPolicy);
    appendEvent(db, runId, "run.resumed", {
      payload: {
        taskCount: existingTasks.length,
        done: existingTasks.filter((task) => task.status === "done").length,
        contractRejected: contractRejected.length,
      },
    });
    const leaseExpired = leaseExpiredFailure();
    const recovered = recoverOrphanedAttempts(
      db,
      runId,
      {
        errorClass: leaseExpired.errorClass,
        errorCode: leaseExpired.code,
        errorMessage: leaseExpired.message,
      },
      { workerId },
    );
    for (const item of recovered) {
      appendEvent(db, runId, "attempt.lost", {
        taskId: item.attempt.taskId,
        attemptId: item.attempt.id,
        correlationId: taskCorrelationId(runId, item.attempt.taskId),
        payload: {
          attemptNo: item.attempt.attemptNo,
          errorClass: item.attempt.errorClass,
          retry: item.retry,
        },
      });
    }
    tasks = listRunTasks(db, runId);
    refreshRunRisk(db, runId);
    // T5：人工升级决策未处理时不得重新领取任务；重启后仍还原 waiting_input。
    if (hasPendingEscalation(db, runId)) {
      setRunStatus(db, runId, "waiting_input");
      return getRun(db, runId)!;
    }
    const savedContext = loadRunContextBundle(db, runId);
    if (savedContext) {
      contextBundle = savedContext;
    } else {
      contextBundle = buildContextBundle(db, runId);
      saveRunContext(db, runId, contextBundle, "live");
      appendEvent(db, runId, "context.ready", {
        payload: {
          version: contextBundle.version,
          source: "live",
          budgetChars: contextBundle.budgetChars,
          usedChars: contextBundle.usedChars,
          truncated: contextBundle.truncated,
          warningCount: contextBundle.warnings.length,
        },
      });
    }
  } else {
    db.prepare("UPDATE run SET status = 'running', started_at = ? WHERE id = ?").run(
      nowIso(),
      runId,
    );
    appendEvent(db, runId, "run.started", { payload: { input } });
    emitPolicyResolved(db, runPolicy);

    // 上下文优先级：发送时快照 > 重试原 Run 快照 > 实时重建。
    const triggerMessageId =
      run.triggerMessageId ??
      (
        db
          .prepare(
            "SELECT id FROM message WHERE run_id = ? AND sender_type = 'user' ORDER BY rowid ASC LIMIT 1",
          )
          .get(runId) as { id: string } | undefined
      )?.id ??
      null;
    const messageBundle = triggerMessageId
      ? loadMessageContextBundle(db, triggerMessageId)
      : null;
    const reusedRunBundle =
      !messageBundle && options.reuseContextFromRunId
        ? loadRunContextBundle(db, options.reuseContextFromRunId)
        : null;
    contextBundle = messageBundle ?? reusedRunBundle ?? buildContextBundle(db, runId);
    const contextSource = messageBundle
      ? "message_snapshot"
      : reusedRunBundle
        ? "run_snapshot"
        : "live";
    saveRunContext(db, runId, contextBundle, contextSource);
    appendEvent(db, runId, "context.ready", {
      payload: {
        version: contextBundle.version,
        source: contextSource,
        budgetChars: contextBundle.budgetChars,
        usedChars: contextBundle.usedChars,
        truncated: contextBundle.truncated,
        warningCount: contextBundle.warnings.length,
        reusedFrom: messageBundle
          ? triggerMessageId
          : reusedRunBundle
            ? options.reuseContextFromRunId
            : null,
        sections: contextBundle.sections.map((section) => ({
          kind: section.kind,
          originalChars: section.originalChars,
          usedChars: section.usedChars,
          truncated: section.truncated,
        })),
      },
    });
    for (const warning of contextBundle.warnings) {
      appendEvent(db, runId, "context.warning", {
        payload: {
          code: warning.code,
          section: warning.section,
          severity: warning.severity,
          message: warning.message,
        },
      });
    }

    // Macro 先根据真实需求生成动态计划；显式 @ 指定与短问答保持确定性。
    let plan: PlanOutcome;
    if (options.directAgent) {
      plan = await createRunPlan(input, {
        config: null,
        directAgent: options.directAgent,
        contextText: contextBundle.renderedText,
      });
    } else {
      appendEvent(db, runId, "run.planning", { agentKey: "macro", payload: { input } });
      let planningThinking = "";
      plan = await createRunPlan(input, {
        config: effectiveLlmConfig(db),
        streamer: options.planStreamer ?? options.llmStreamer,
        sessionId: run.conversationId,
        project: context,
        contextText: contextBundle.renderedText,
        // 规划思考聚合为一条事件，避免大量增量事件把 plan.created 挤出历史窗口。
        onThinking: (text) => {
          planningThinking += text;
        },
        isCancelled: () => Boolean(getRun(db, runId)?.cancelRequested),
      });
      if (planningThinking.trim()) {
        appendEvent(db, runId, "agent.thinking", {
          agentKey: "macro",
          payload: { text: planningThinking },
        });
      }
    }
    db.prepare("UPDATE run SET plan_source = ?, plan_error = ? WHERE id = ?").run(
      plan.source,
      plan.error ?? null,
      runId,
    );

    if (plan.kind === "answer") {
      appendEvent(db, runId, "agent.started", { agentKey: "macro" });
      const reply = await collectReply(
        db,
        runId,
        "macro",
        null,
        (hooks, config) =>
          generateMacroOutput(
            { kind: "answer", goal: input, contextText: contextBundle.renderedText },
            hooks,
            options.llmStreamer,
            config,
          ),
        delay,
      );
      if (reply.cancelled || getRun(db, runId)?.cancelRequested) {
        setRunStatus(db, runId, "cancelled");
        appendEvent(db, runId, "run.cancelled", {});
        scheduleConversationSummary(db, run.conversationId, options.summaryStreamer);
        return getRun(db, runId)!;
      }
      if (reply.error) {
        // 配置了 LLM 但调用失败时，离线文本不能当作回答成功的证据。
        setRunStatus(db, runId, "failed", reply.error);
        applyRunAcceptanceGate(db, runId);
        appendEvent(db, runId, "run.failed", {
          payload: { code: "llm_failed", message: reply.error },
        });
        scheduleConversationSummary(db, run.conversationId, options.summaryStreamer);
        return getRun(db, runId)!;
      }
      insertAgentMessage(db, run.conversationId, runId, "macro", reply.text, reply.thinking);
      appendEvent(db, runId, "agent.message", {
        agentKey: "macro",
        payload: { text: reply.text, thinking: reply.thinking },
      });
      setRunStatus(db, runId, "done");
      applyRunAcceptanceGate(db, runId);
      appendEvent(db, runId, "run.completed", {
        payload: { summary: reply.text, thinking: reply.thinking },
      });
      db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
        nowIso(),
        run.conversationId,
      );
      scheduleConversationSummary(db, run.conversationId, options.summaryStreamer);
      return getRun(db, runId)!;
    }

    try {
      insertPlanTasks(db, {
        runId,
        tasks: plan.tasks,
        planVersion: 1,
        maxAttempts: retryPolicy.maxAttempts,
      });
    } catch (error) {
      // T3：计划信封不完整时不写入任何任务，Run 直接失败并保留结构化原因。
      if (error instanceof TaskEnvelopeError) {
        appendEvent(db, runId, "task.contract_rejected", {
          agentKey: "macro",
          payload: { code: error.code, issues: error.issues },
        });
        setRunStatus(db, runId, "failed", error.message);
        applyRunAcceptanceGate(db, runId);
        appendEvent(db, runId, "run.failed", {
          payload: { error_code: error.code, issues: error.issues },
        });
        return getRun(db, runId)!;
      }
      throw error;
    }
    db.prepare("UPDATE run SET plan_version = 1 WHERE id = ?").run(runId);
    initializePlan(db, runId, plan, 1);
    tasks = listRunTasks(db, runId);
    refreshRunRisk(db, runId);

    appendEvent(db, runId, "plan.created", {
      agentKey: "macro",
      payload: {
        title: plan.title,
        source: plan.source,
        fallbackReason: plan.error ?? null,
        tasks: tasks.map((task) => ({
          id: task.id,
          title: task.title,
          assigneeKey: task.assigneeKey,
          status: "todo",
          goal: task.goalMd,
          rationale: task.rationale,
          instructions: task.instructionsMd,
          acceptanceCriteria: task.acceptanceCriteria,
          dependsOn: task.dependsOn,
        })),
      },
    });
    recordCheckpoint(db, {
      runId,
      kind: "plan_created",
      digest: digestText(JSON.stringify(plan.tasks)),
      payload: { source: plan.source, taskCount: tasks.length },
    });

    {
      const planMarkdown = [
        "## 计划",
        "",
        `目标：${input.trim()}`,
        "",
        ...tasks.map((task, index) => {
          const positionById = new Map(tasks.map((item, i) => [item.id, i + 1]));
          const dependencies = task.dependsOn
            .map((id) => positionById.get(id))
            .filter((value): value is number => Boolean(value));
          return [
            `${index + 1}. ${AGENTS[task.assigneeKey].name} · ${task.title}`,
            `   - 目标：${task.goalMd ?? task.title}`,
            `   - 分工：${task.rationale ?? "未说明"}`,
            `   - 依赖：${dependencies.length ? dependencies.join("、") : "无"}`,
          ].join("\n");
        }),
      ].join("\n");
      await writeArtifact(db, {
        projectId: context?.id ?? null,
        conversationId: run.conversationId,
        runId,
        taskId: null,
        agentKey: "macro",
        seq: 0,
        purpose: "计划",
        contentMd: planMarkdown,
      });
    }
  }

  const concurrency = resolveConcurrency(options.concurrency);
  const globalPool = globalSemaphore(concurrency.global);
  const completed: { agentKey: AgentKey; title: string; output: string }[] = [];
  for (const task of tasks) {
    if (task.status === "done") {
      completed.push({
        agentKey: task.assigneeKey,
        title: task.title,
        output: task.outputMd ?? "",
      });
    }
  }
  let completedThisExecution = 0;

  const finishCancelled = async (): Promise<void> => {
    // 协作式取消：停止领取新任务，把从未开始的 todo 全部跳过。
    skipRemaining(db, run, tasks, 0, "用户已停止");
    const { summary, thinking } = await generateSummary(
      db,
      runId,
      input,
      completed,
      null,
      true,
      options.llmStreamer,
      contextBundle.renderedText,
    );
    insertAgentMessage(db, run.conversationId, runId, "macro", summary, thinking);
    await writeArtifact(db, {
      projectId: context?.id ?? null,
      conversationId: run.conversationId,
      runId,
      taskId: null,
      agentKey: "macro",
      seq: 99,
      purpose: "汇总",
      contentMd: summary,
    });
    await persistRunArtifacts(db, runId, context?.id ?? null);
    // T5：取消也走同一补偿账本；未开始的跳过任务通常没有产物，登记是幂等空操作。
    try {
      enqueueRunCompensations(db, { runId, reason: "task_cancelled" });
      await runCompensations(db, runId);
    } catch (error) {
      console.error("cancelled run compensation failed", runId, error);
    }
    setRunStatus(db, runId, "cancelled");
    applyRunAcceptanceGate(db, runId);
    appendEvent(db, runId, "run.cancelled", { payload: { summary, thinking } });
    db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
      nowIso(),
      run.conversationId,
    );
    scheduleConversationSummary(db, run.conversationId, options.summaryStreamer);
  };

  const finishFailed = async (
    task: RunTask,
    errorCode: string,
    errorClass: string,
  ): Promise<void> => {
    // 失败后不再领取新任务；未开始的 todo（含下游依赖）全部跳过。
    skipRemaining(db, run, tasks, 0, "上游任务失败");
    const { summary, thinking } = await generateSummary(
      db,
      runId,
      input,
      completed,
      { agentKey: task.assigneeKey, title: task.title },
      false,
      options.llmStreamer,
      contextBundle.renderedText,
    );
    insertAgentMessage(db, run.conversationId, runId, "macro", summary, thinking);
    await writeArtifact(db, {
      projectId: context?.id ?? null,
      conversationId: run.conversationId,
      runId,
      taskId: null,
      agentKey: "macro",
      seq: 99,
      purpose: "汇总",
      contentMd: summary,
    });
    await persistRunArtifacts(db, runId, context?.id ?? null);
    // 阶段 4 / T5：失败任务的副作用走补偿账本，失败/取消/重规划共用同一幂等入口。
    try {
      enqueueRunCompensations(db, { runId, taskIds: [task.id], reason: "task_failed" });
      await runCompensations(db, runId);
    } catch (error) {
      console.error("run compensation failed", runId, error);
    }
    // T3：把失败接管人写入审计事件，由其接手后续处理；不自动创建新任务。
    appendEvent(db, runId, "task.takeover_required", {
      agentKey: task.assigneeKey,
      taskId: task.id,
      correlationId: taskCorrelationId(runId, task.id),
      payload: {
        title: task.title,
        failureTakeover: task.failureTakeover,
        errorClass,
        errorCode,
      },
    });
    setRunStatus(db, runId, "failed", errorCode);
    applyRunAcceptanceGate(db, runId);
    appendEvent(db, runId, "run.failed", {
      payload: {
        summary,
        thinking,
        failed_agent: task.assigneeKey,
        failed_task_id: task.id,
        error_code: errorCode,
        error_class: errorClass,
      },
    });
    db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
      nowIso(),
      run.conversationId,
    );
    scheduleConversationSummary(db, run.conversationId, options.summaryStreamer);
  };

  const dependentsOf = (taskId: string): RunTask[] =>
    tasks.filter((candidate) => candidate.dependsOn.includes(taskId));

  const sendHandoffs = (
    task: RunTask,
    output: string,
    artifact: { id: string; relativePath: string } | null,
  ): void => {
    const correlationBase = taskCorrelationId(runId, task.id);
    for (const dependent of dependentsOf(task.id)) {
      let message: AgentMessage;
      let created: boolean;
      try {
        const sent = sendAgentMessage(db, {
          runId,
          fromAgent: task.assigneeKey,
          toAgent: dependent.assigneeKey,
          fromTaskId: task.id,
          toTaskId: dependent.id,
          kind: "handoff",
          correlationId: `${correlationBase}->${dependent.id}`,
          payload: {
            fromTaskId: task.id,
            title: task.title,
            agentKey: task.assigneeKey,
            excerpt: output.slice(0, 600),
            outputDigest: digestText(output),
            artifact,
            // T3：显式 handoff 契约，记录上游产物、下游验收条件、负责人与失败接管人。
            upstreamArtifacts: artifact
              ? [artifact.relativePath]
              : [task.purpose ?? task.title],
            owner: dependent.assigneeKey,
            acceptanceCriteria: dependent.acceptanceCriteria,
            failureTakeover: dependent.failureTakeover,
          },
        });
        message = sent.message;
        created = sent.created;
      } catch (error) {
        if (error instanceof HandoffContractError) {
          appendEvent(db, runId, "message.handoff_rejected", {
            agentKey: task.assigneeKey,
            taskId: dependent.id,
            correlationId: correlationBase,
            payload: { code: error.code, issues: error.issues },
          });
          db.prepare(
            `UPDATE task SET status = 'failed', error_class = 'validation',
                    error_message = ?, version = version + 1
             WHERE id = ? AND status IN ('todo', 'ready')`,
          ).run("上游 handoff 契约不完整", dependent.id);
          continue;
        }
        throw error;
      }
      if (created) {
        appendEvent(db, runId, "message.handoff", {
          agentKey: task.assigneeKey,
          taskId: task.id,
          correlationId: correlationBase,
          payload: {
            messageId: message.id,
            fromTaskId: task.id,
            toTaskId: dependent.id,
            toAgent: dependent.assigneeKey,
          },
        });
      }
    }
  };

  type TaskOutcome = {
    task: RunTask;
    status: "done" | "failed" | "cancelled" | "yield" | "waiting" | "escalated";
    errorCode?: string;
    errorClass?: string;
  };

  const executeTask = async (task: RunTask, index: number): Promise<TaskOutcome> =>
    globalPool.run(async () => {
      const correlationId = taskCorrelationId(runId, task.id);
      const currentRun = getRun(db, runId);
      if (!currentRun) return { task, status: "yield" };
      if (currentRun.cancelRequested) return { task, status: "cancelled" };

      // T5：风险分级先于策略与执行；判定结果持久化并进入审计事件。
      const risk = refreshTaskRisk(db, task.id);
      // T7：按 Run 启动时冻结的策略快照校验任务声明的能力。
      // 能力不足直接失败，需审批则暂停 Run；两者都不会被降级为成功。
      const capabilityDecisions = task.requiredCapabilities.map((capability) => {
        const probe = capabilityProbe(capability);
        return evaluateCapability(runPolicy.snapshot, {
          capability,
          operation: probe.operation,
          resource: probe.resource,
        });
      });
      const deniedCapabilities = capabilityDecisions.filter(
        (decision) => decision.decision === "deny",
      );
      if (deniedCapabilities.length > 0) {
        const reason = deniedCapabilities.map((decision) => decision.reason).join("；");
        db.prepare(
          `UPDATE task SET status = 'failed', error_class = 'capability',
                  error_message = ?, version = version + 1
           WHERE id = ? AND status = 'todo'`,
        ).run(reason, task.id);
        for (const decision of deniedCapabilities) {
          appendEvent(db, runId, "capability.denied", {
            agentKey: task.assigneeKey,
            taskId: task.id,
            correlationId,
            payload: {
              capability: decision.capability,
              operation: decision.operation,
              resource: decision.resource,
              rule: decision.rule,
              reason: decision.reason,
              policyPreset: runPolicy.snapshot.preset,
              policyDigest: runPolicy.digest,
            },
          });
        }
        appendEvent(db, runId, "task.failed", {
          agentKey: task.assigneeKey,
          taskId: task.id,
          correlationId,
          payload: { code: "capability_denied", message: reason, error_class: "capability" },
        });
        return {
          task,
          status: "failed",
          errorCode: "capability_denied",
          errorClass: "capability",
        };
      }
      const approvalCapabilities = capabilityDecisions.filter(
        (decision) => decision.decision === "approval",
      );
      if (
        approvalCapabilities.length > 0 &&
        !hasApprovedDecision(db, runId, task.id)
      ) {
        requestApproval(db, {
          runId,
          taskId: task.id,
          title: task.title,
          agentKey: task.assigneeKey,
          reason: approvalCapabilities.map((decision) => decision.reason).join("；"),
          payload: {
            planVersion: task.planVersion,
            rule: "capability_approval",
            requiredCapabilities: task.requiredCapabilities,
            policyDigest: runPolicy.digest,
            decisions: approvalCapabilities.map((decision) => ({
              capability: decision.capability,
              operation: decision.operation,
              resource: decision.resource,
              rule: decision.rule,
            })),
          },
        });
        return { task, status: "waiting" };
      }
      appendEvent(db, runId, "capability.granted", {
        agentKey: task.assigneeKey,
        correlationId,
        payload: {
          taskId: task.id,
          capabilities: capabilityDecisions.map((decision) => ({
            capability: decision.capability,
            decision: decision.decision,
            rule: decision.rule,
          })),
          policyPreset: runPolicy.snapshot.preset,
          policyDigest: runPolicy.digest,
        },
      });
      // 阶段 4：策略门禁。拒绝直接终止任务；需要审批时暂停 Run，等待人工决策。
      const policy = evaluateTaskPolicy(task);
      if (policy.action === "deny") {
        db.prepare(
          `UPDATE task SET status = 'failed', error_class = 'policy',
                  error_message = ?, version = version + 1
           WHERE id = ? AND status = 'todo'`,
        ).run(policy.reason ?? "策略拒绝", task.id);
        appendEvent(db, runId, "task.failed", {
          agentKey: task.assigneeKey,
          taskId: task.id,
          correlationId,
          payload: {
            code: "policy_denied",
            message: policy.reason ?? "策略拒绝",
            error_class: "policy",
          },
        });
        return {
          task,
          status: "failed",
          errorCode: "policy_denied",
          errorClass: "policy",
        };
      }
      // T5：高风险任务必须审批；该判断不读取任何“跳过审批”的环境变量。
      const riskNeedsApproval = Boolean(risk && riskRequiresApproval(risk.level));
      if (
        (policy.action === "approval" || riskNeedsApproval) &&
        !hasApprovedDecision(db, runId, task.id)
      ) {
        const riskReason = risk?.reasons.map((reason) => reason.message).join("；");
        requestApproval(db, {
          runId,
          taskId: task.id,
          title: task.title,
          agentKey: task.assigneeKey,
          reason: riskNeedsApproval
            ? `风险等级 ${risk?.level}: ${riskReason}`
            : policy.reason ?? "该任务需要人工审批",
          riskLevel: risk?.level ?? null,
          payload: {
            planVersion: task.planVersion,
            rule: riskNeedsApproval ? "risk_level" : policy.rule,
            riskReasons: risk?.reasons ?? [],
          },
        });
        return { task, status: "waiting" };
      }

      if (failAgent === task.assigneeKey) {
        const injected = demoInjectedFailure();
        const attempt = claimTaskAttempt(db, { runId, taskId: task.id, workerId });
        if (attempt) {
          beginTaskAttempt(db, attempt.id);
          appendEvent(db, runId, "agent.started", {
            agentKey: task.assigneeKey,
            taskId: task.id,
            attemptId: attempt.id,
            correlationId,
            payload: { title: task.title, attemptNo: attempt.attemptNo },
          });
          failTaskAttempt(db, {
            attemptId: attempt.id,
            fencingToken: attempt.fencingToken,
            errorClass: injected.errorClass,
            errorCode: injected.code,
            errorMessage: injected.message,
          });
        } else {
          db.prepare(
            "UPDATE task SET status = 'failed', error_class = ?, error_message = ?, version = version + 1 WHERE id = ?",
          ).run(injected.errorClass, injected.message, task.id);
        }
        const deadLettered = deadLetterMessagesForTask(db, task.id, injected.message);
        appendEvent(db, runId, "task.failed", {
          agentKey: task.assigneeKey,
          taskId: task.id,
          correlationId,
          payload: { code: injected.code, message: injected.message, error_class: injected.errorClass },
        });
        if (deadLettered > 0) {
          appendEvent(db, runId, "message.dead_letter", {
            taskId: task.id,
            correlationId,
            payload: { count: deadLettered, reason: injected.message },
          });
        }
        // T5：终态失败进入升级链；高风险任务在此暂停等待人工决策。
        const escalation = startEscalation(db, {
          runId,
          taskId: task.id,
          attemptId: attempt?.id ?? null,
          reason: injected.message,
          errorClass: injected.errorClass,
          errorCode: injected.code,
        });
        if (escalation.requiresHuman) {
          return { task, status: "escalated" };
        }
        return {
          task,
          status: "failed",
          errorCode: injected.code,
          errorClass: injected.errorClass,
        };
      }

      while (true) {
        if (getRun(db, runId)?.cancelRequested) return { task, status: "cancelled" };

        const attempt = claimTaskAttempt(db, { runId, taskId: task.id, workerId });
        if (!attempt) {
          const fresh = listRunTasks(db, runId).find((item) => item.id === task.id);
          if (fresh?.status === "done") return { task, status: "done" };
          // T3：领取被拒且任务已因信封不合规失败时，按契约错误终止。
          if (fresh?.status === "failed" && fresh.errorClass === "validation") {
            return {
              task: fresh,
              status: "failed",
              errorCode: "task_contract_invalid",
              errorClass: "validation",
            };
          }
          // 已被其他 Worker 领取或任务不可领取：让出，不覆盖现场。
          return { task, status: "yield" };
        }

        const started = beginTaskAttempt(db, attempt.id) ?? attempt;
        appendEvent(db, runId, "agent.started", {
          agentKey: task.assigneeKey,
          taskId: task.id,
          attemptId: started.id,
          correlationId,
          payload: { title: task.title, attemptNo: started.attemptNo },
        });

        // T2：本次 Attempt 使用独立工作区，记录基线提交、负责人与创建时间。
        let workspace = safeCreateTaskWorkspace(db, {
          runId,
          taskId: task.id,
          attemptId: started.id,
          owner: task.assigneeKey,
        });
        if (workspace) {
          appendEvent(db, runId, "workspace.created", {
            agentKey: task.assigneeKey,
            taskId: task.id,
            attemptId: started.id,
            correlationId,
            payload: {
              workspaceId: workspace.id,
              baselineCommit: workspace.baselineCommit,
              owner: workspace.owner,
            },
          });
        }

        // 持久化 mailbox：本次 Attempt 幂等消费上游 handoff，作为 Worker 输入。
        const consumed = consumeMessagesForTask(db, {
          taskId: task.id,
          consumerId: started.id,
        });
        const firstDeliveries = consumed.filter((item) => item.firstDelivery);
        if (firstDeliveries.length > 0) {
          appendEvent(db, runId, "message.consumed", {
            taskId: task.id,
            attemptId: started.id,
            correlationId,
            payload: {
              count: firstDeliveries.length,
              messageIds: firstDeliveries.map((item) => item.message.id),
            },
          });
        }
        const handoffText = renderHandoffText(consumed.map((item) => item.message));
        const referenceText = [contextBundle.renderedText, handoffText]
          .filter((part) => part.trim())
          .join("\n\n");

        const heartbeat = setInterval(() => {
          try {
            heartbeatTaskAttempt(db, {
              attemptId: started.id,
              fencingToken: started.fencingToken,
            });
          } catch {
            // 心跳失败不代表业务失败：恢复扫描会按租约接管。
          }
        }, DEFAULT_HEARTBEAT_MS);

        let reply: CollectedReply | null = null;
        let thrown: unknown = null;
        try {
          reply = await collectReply(
            db,
            runId,
            task.assigneeKey,
            task.id,
            (hooks) => {
              // T3：按任务信封的 timeout 预算强制截止，超时纳入瞬时可重试类别。
              const timeoutMs = task.timeoutMs;
              let timedOut = false;
              let timer: NodeJS.Timeout | undefined;
              const timeout = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  timedOut = true;
                  reject(new Error(`任务执行超时（预算 ${timeoutMs}ms）`));
                }, timeoutMs);
                timer.unref?.();
              });
              const invocation = agentAdapter.invoke(
                {
                  runId,
                  taskId: task.id,
                  attemptId: started.id,
                  agentKey: task.assigneeKey,
                  goal: input,
                  instructions: task.instructionsMd ?? "",
                  acceptanceCriteria: task.acceptanceCriteria,
                  referenceText,
                  project: context,
                  conversationId: run.conversationId,
                  idempotencyKey: started.idempotencyKey,
                  deadlineAt: new Date(Date.now() + timeoutMs).toISOString(),
                },
                {
                  isCancelled: hooks.isCancelled,
                  onThinking: (text) => {
                    if (!timedOut) hooks.onThinking?.(text);
                  },
                  onDelta: (text) => {
                    if (!timedOut) hooks.onDelta?.(text);
                  },
                },
              );
              return Promise.race([invocation, timeout]).finally(() => {
                if (timer) clearTimeout(timer);
              });
            },
            delay,
            true,
            { attemptId: started.id, correlationId },
          );
        } catch (error) {
          thrown = error;
        } finally {
          clearInterval(heartbeat);
        }

        if (!getRun(db, runId)) {
          // 用户删除任务/项目后 Run 已级联删除：丢弃隔离工作区，停止本任务且不再写库。
          if (workspace) {
            discardWorkspace(db, { workspaceId: workspace.id, reason: "run_deleted" });
            // 工作区记录可能已随 Run 级联删除，按路径兜底清理临时目录。
            fs.rmSync(workspace.rootPath, { recursive: true, force: true });
          }
          return { task, status: "yield" };
        }

        if (
          getRun(db, runId)?.cancelRequested ||
          reply?.cancelled ||
          reply?.agentStatus === "cancelled"
        ) {
          cancelTaskAttempt(db, {
            attemptId: started.id,
            fencingToken: started.fencingToken,
            reason: "用户已停止",
          });
          if (workspace) {
            discardWorkspace(db, { workspaceId: workspace.id, reason: "cancelled" });
          }
          appendEvent(db, runId, "task.skipped", {
            agentKey: task.assigneeKey,
            taskId: task.id,
            attemptId: started.id,
            correlationId,
            payload: { reason: "用户已停止" },
          });
          return { task, status: "cancelled" };
        }

        if (reply && !reply.error && reply.agentStatus !== "failed") {
          // 幂等副作用边界：artifact 路径唯一 + 原子写；写入前确认租约仍有效。
          const leaseHeld = heartbeatTaskAttempt(db, {
            attemptId: started.id,
            fencingToken: started.fencingToken,
          });
          if (!leaseHeld) {
            if (workspace) {
              discardWorkspace(db, { workspaceId: workspace.id, reason: "lease_expired" });
            }
            appendEvent(db, runId, "attempt.fenced", {
              taskId: task.id,
              attemptId: started.id,
              correlationId,
              payload: { reason: "lease_expired" },
            });
            return { task, status: "yield" };
          }
          let artifact: { id: string; relativePath: string; contentHash: string } | null = null;
          let artifactWritten = false;
          let artifactEffectId: string | null = null;
          // T4：记录工作区的基线提交、diff 与交付文件数，作为 platform_fact 证据。
          let workspaceEvidence: {
            workspaceId: string;
            baselineCommit: string;
            diffText: string | null;
            fileBlocks: number;
          } | null = null;

          // 文件交付：先解析校验，再暂存到 Attempt 工作区；只有审查通过并合并后才落到项目目录。
          const delivery: FileBlockParseResult = context?.id
            ? parseFileBlocks(reply.text)
            : { blocks: [], errors: [] };
          let fileDeliveryError: string | null =
            delivery.errors.length > 0
              ? `文件交付未通过校验：${delivery.errors[0].message}`
              : null;

          // T2/T7：产出写入、diff、真实测试与审查统一经过 Tool Gateway，每一步都有审计事件。
          if (workspace) {
            const workspaceId = workspace.id;
            const gateway = new ToolGateway({
              db,
              runId,
              taskId: task.id,
              attemptId: started.id,
              correlationId,
              policy: runPolicy,
              broker: CredentialBroker.fromEnv(),
            })
              .registerAll(createFsTools(workspace.rootPath))
              .register(createCommandTool(db, workspaceId))
              .register(createHttpTool());
            try {
              const outputPath = workspaceOutputPath(index, task.assigneeKey, task.id);
              await gateway.invoke(
                "fs.write",
                { path: outputPath, content: reply.text },
                { resource: `workspace:${outputPath}` },
              );
              if (delivery.errors.length === 0 && delivery.blocks.length > 0) {
                try {
                  for (const block of delivery.blocks) {
                    await gateway.invoke(
                      "fs.write",
                      { path: block.path, content: block.content },
                      { resource: `workspace:${block.path}` },
                    );
                  }
                } catch (error) {
                  fileDeliveryError = `文件交付暂存失败：${
                    error instanceof Error ? error.message : String(error)
                  }`;
                  throw error;
                }
              }
              const committed = commitWorkspace(db, workspaceId);
              const bytes = Buffer.byteLength(reply.text, "utf8");
              const contentValid = reply.text.trim().length > 0 && bytes <= 2 * 1024 * 1024;
              // 内容非空只是交付前检查，不是测试；不再伪装成 test_output 证据。
              recordWorkspaceTest(db, {
                workspaceId,
                command: "workspace.content-check",
                exitCode: contentValid ? 0 : 1,
                output: `bytes=${bytes}`,
              });
              let testStatus = contentValid ? "passed" : "failed";
              // T7：任务声明了测试命令时，由沙箱真实执行，退出码决定任务成败。
              if (task.testCommand) {
                let execution: SandboxExecution;
                try {
                  execution = await gateway.invoke(
                    "command.exec",
                    {
                      command: task.testCommand.command,
                      args: task.testCommand.args,
                      kind: "test",
                      evidenceKey: `${started.id}:test`,
                    },
                    { resource: "workspace" },
                  );
                } catch (error) {
                  throw new TaskVerificationError(
                    `测试命令未执行或被策略拒绝：${
                      error instanceof Error ? error.message : String(error)
                    }`,
                    error instanceof ToolPolicyError ? "policy" : "permanent",
                    error instanceof ToolPolicyError ? "capability_denied" : "test_not_executed",
                  );
                }
                testStatus = execution.result;
                recordWorkspaceTest(db, {
                  workspaceId,
                  command: execution.commandLine,
                  exitCode: execution.exitCode ?? 1,
                  output: [execution.stdout, execution.stderr].filter(Boolean).join("\n"),
                });
                if (execution.result !== "passed") {
                  throw new TaskVerificationError(
                    `测试未通过（exit ${execution.exitCode ?? execution.signal ?? "unknown"}${execution.timedOut ? "，超时" : ""}）`,
                    "permanent",
                    "test_failed",
                  );
                }
              }
              if (contentValid) {
                reviewWorkspace(db, {
                  workspaceId,
                  reviewer: `agent:${task.assigneeKey}`,
                  decision: "approved",
                  note: "自动审查：内容非空且未超过 2MB",
                });
              }
              workspaceEvidence = {
                workspaceId,
                baselineCommit: workspace.baselineCommit,
                diffText: committed.diffText,
                fileBlocks: delivery.errors.length === 0 ? delivery.blocks.length : 0,
              };
              appendEvent(db, runId, "workspace.reviewed", {
                agentKey: task.assigneeKey,
                taskId: task.id,
                attemptId: started.id,
                correlationId,
                payload: {
                  workspaceId,
                  decision: contentValid ? "approved" : "rejected",
                  diffBytes: committed.diffText?.length ?? 0,
                  testStatus,
                },
              });
            } catch (error) {
              // 策略拒绝、路径逃逸与测试失败都必须让任务失败，不得退回“产物仍算成功”。
              const failure =
                error instanceof TaskVerificationError
                  ? error
                  : error instanceof ToolPolicyError
                    ? new TaskVerificationError(
                        `工具调用被策略拒绝：${error.message}`,
                        "policy",
                        "capability_denied",
                      )
                    : error instanceof FsPolicyError
                      ? new TaskVerificationError(
                          `文件操作被拒绝：${error.message}`,
                          "policy",
                          "path_denied",
                        )
                      : null;
              if (failure) {
                discardWorkspace(db, { workspaceId, reason: failure.code });
                failTaskAttempt(db, {
                  attemptId: started.id,
                  fencingToken: started.fencingToken,
                  errorClass: failure.errorClass,
                  errorCode: failure.code,
                  errorMessage: failure.message,
                });
                appendEvent(db, runId, "task.failed", {
                  agentKey: task.assigneeKey,
                  taskId: task.id,
                  attemptId: started.id,
                  correlationId,
                  payload: {
                    code: failure.code,
                    message: failure.message,
                    error_class: failure.errorClass,
                  },
                });
                const escalation = startEscalation(db, {
                  runId,
                  taskId: task.id,
                  attemptId: started.id,
                  reason: failure.message,
                  errorClass: failure.errorClass,
                  errorCode: failure.code,
                });
                if (escalation.requiresHuman) {
                  return { task, status: "escalated" };
                }
                return {
                  task,
                  status: "failed",
                  errorCode: failure.code,
                  errorClass: failure.errorClass,
                };
              }
              console.error("task workspace pipeline failed", workspaceId, error);
              discardWorkspace(db, {
                workspaceId,
                reason: "workspace_pipeline_failed",
              });
              workspace = null;
            }
          }

          if (!workspace && delivery.blocks.length > 0 && !fileDeliveryError) {
            // 没有隔离工作区就没有审查/合并步骤，宁可不交付也不绕过 T2 直接落盘。
            fileDeliveryError = "隔离工作区不可用，文件未交付";
          }

          const effect = beginSideEffect(db, {
            runId,
            taskId: task.id,
            attemptId: started.id,
            kind: "artifact_write",
            idempotencyKey: `${correlationId}:artifact:${task.purpose ?? task.title}`,
            target: task.purpose ?? task.title,
            detail: { contentHash: digestText(reply.text) },
          });
          artifactEffectId = effect.id;
          const written = await writeArtifact(db, {
            projectId: context?.id ?? null,
            conversationId: run.conversationId,
            runId,
            taskId: task.id,
            agentKey: task.assigneeKey,
            seq: index + 1,
            purpose: task.purpose ?? task.title,
            contentMd: reply.text,
            attemptId: started.id,
            correlationId,
            fileDeliveryError,
          });
          artifact = {
            id: written.id,
            relativePath: written.relativePath,
            contentHash: written.contentHash,
          };
          artifactWritten = written.status === "written" || written.status === "skipped";
          // T4：先记录平台事实证据，再完成 Attempt；进程在此前后重启都不会丢失证据关联。
          if (workspaceEvidence) {
            const evidenceBase = {
              runId,
              taskId: task.id,
              attemptId: started.id,
              collector: started.workerId,
              correlationId,
            };
            recordEvidence(db, {
              ...evidenceBase,
              kind: "commit",
              sourceLevel: "platform_fact",
              result: "info",
              summary: "隔离工作区的基线提交",
              content: workspaceEvidence.baselineCommit,
              uri: `git:${workspaceEvidence.baselineCommit}`,
              evidenceKey: `${started.id}:workspace:commit`,
              metadata: { workspaceId: workspaceEvidence.workspaceId },
            });
            recordEvidence(db, {
              ...evidenceBase,
              kind: "diff",
              sourceLevel: "platform_fact",
              result: "info",
              summary: "隔离工作区生成的 diff",
              content: workspaceEvidence.diffText ?? "",
              uri: `workspace:${workspaceEvidence.workspaceId}`,
              evidenceKey: `${started.id}:workspace:diff`,
              metadata: {
                workspaceId: workspaceEvidence.workspaceId,
                diffBytes: workspaceEvidence.diffText?.length ?? 0,
                fileBlocks: workspaceEvidence.fileBlocks,
              },
            });
          }
          const completedAtomically = completeTaskAttempt(db, {
            attemptId: started.id,
            fencingToken: started.fencingToken,
            outputMd: reply.text,
            purpose: task.purpose,
          });
          if (!completedAtomically) {
            if (artifactEffectId) {
              finishSideEffect(db, {
                id: artifactEffectId,
                status: "unknown",
                detail: { contentHash: digestText(reply.text), reason: "fenced" },
              });
            }
            if (workspace) {
              discardWorkspace(db, { workspaceId: workspace.id, reason: "fenced" });
            }
            appendEvent(db, runId, "attempt.fenced", {
              taskId: task.id,
              attemptId: started.id,
              correlationId,
              payload: { reason: "lease_expired" },
            });
            return { task, status: "yield" };
          }

          // T2：Attempt 成功后才合并（或丢弃）隔离工作区；合并是唯一的显式落盘步骤。
          if (workspace) {
            try {
              if (!context?.id || artifactWritten) {
                mergeWorkspace(db, {
                  workspaceId: workspace.id,
                  destinationDir: context?.id ? context.folderPath : undefined,
                  // outputs/ 是回复 Markdown 的暂存区；项目目录只接收 Agent 声明的交付文件。
                  excludePrefixes: context?.id ? ["outputs/"] : undefined,
                });
                appendEvent(db, runId, "workspace.merged", {
                  agentKey: task.assigneeKey,
                  taskId: task.id,
                  attemptId: started.id,
                  correlationId,
                  payload: { workspaceId: workspace.id },
                });
              } else {
                discardWorkspace(db, {
                  workspaceId: workspace.id,
                  reason: "artifact_write_failed",
                });
                appendEvent(db, runId, "workspace.discarded", {
                  agentKey: task.assigneeKey,
                  taskId: task.id,
                  attemptId: started.id,
                  correlationId,
                  payload: { workspaceId: workspace.id, reason: "artifact_write_failed" },
                });
              }
            } catch (error) {
              console.error("task workspace merge failed", workspace.id, error);
              // 合并失败意味着声明的文件没有落到项目目录：产物必须显式失败，不能谎报成功。
              if (artifact) {
                const message = `文件交付合并失败：${
                  error instanceof Error ? error.message : String(error)
                }`;
                db.prepare(
                  "UPDATE artifact SET status = 'failed', last_error_code = 'file_write_failed', last_error_message = ? WHERE id = ?",
                ).run(message, artifact.id);
                appendEvent(db, runId, "artifact.failed", {
                  agentKey: task.assigneeKey,
                  taskId: task.id,
                  attemptId: started.id,
                  correlationId,
                  payload: {
                    artifact_id: artifact.id,
                    error_code: "file_write_failed",
                    message,
                  },
                });
                artifactWritten = false;
              }
              discardWorkspace(db, {
                workspaceId: workspace.id,
                reason: "merge_failed",
              });
            }
          }

          // 产物与文件交付的最终结果只在合并之后记录，避免证据/副作用与数据库状态矛盾。
          if (artifactEffectId) {
            finishSideEffect(db, {
              id: artifactEffectId,
              status: artifactWritten ? "succeeded" : "failed",
              detail: artifactWritten
                ? { contentHash: digestText(reply.text) }
                : {
                    contentHash: digestText(reply.text),
                    reason: "artifact_delivery_failed",
                  },
            });
          }
          if (artifact) {
            recordEvidence(db, {
              runId,
              taskId: task.id,
              attemptId: started.id,
              kind: "artifact",
              sourceLevel: "platform_fact",
              result: artifactWritten ? "passed" : "failed",
              collector: started.workerId,
              summary: artifactWritten
                ? `交付产物写入：${task.purpose ?? task.title}`
                : `交付产物写入失败：${task.purpose ?? task.title}`,
              content: reply.text,
              uri: artifact.relativePath,
              correlationId,
              evidenceKey: `${started.id}:artifact`,
              metadata: {
                artifactId: artifact.id,
                relativePath: artifact.relativePath,
                artifactContentHash: artifact.contentHash,
                fileBlocks: delivery.errors.length === 0 ? delivery.blocks.length : 0,
                testCommand: task.testCommand
                  ? [task.testCommand.command, ...task.testCommand.args].join(" ")
                  : null,
              },
            });
          }

          // T4：Agent 的完成声明本身只是 agent_claim；它不能单独满足完成门禁。
          recordEvidence(db, {
            runId,
            taskId: task.id,
            attemptId: started.id,
            kind: "claim",
            sourceLevel: "agent_claim",
            result: "passed",
            collector: `agent:${task.assigneeKey}`,
            summary: `Agent 声称任务完成：${task.title}`,
            content: reply.text,
            correlationId,
            evidenceKey: `${started.id}:claim`,
            metadata: { acceptanceCriteria: task.acceptanceCriteria },
          });
          applyTaskAcceptanceGate(db, task.id);
          refreshRunRisk(db, runId);

          insertAgentMessage(
            db,
            run.conversationId,
            runId,
            task.assigneeKey,
            reply.text,
            reply.thinking,
          );
          appendEvent(db, runId, "agent.message", {
            agentKey: task.assigneeKey,
            taskId: task.id,
            attemptId: started.id,
            correlationId,
            payload: { text: reply.text, thinking: reply.thinking },
          });
          appendEvent(db, runId, "task.completed", {
            agentKey: task.assigneeKey,
            taskId: task.id,
            attemptId: started.id,
            correlationId,
            payload: { title: task.title, attemptNo: started.attemptNo },
          });

          // 任务成功：确认收到的消息，并向所有直接下游投递显式 handoff。
          const acknowledged = acknowledgeMessagesForTask(db, task.id);
          if (acknowledged > 0) {
            appendEvent(db, runId, "message.acknowledged", {
              taskId: task.id,
              attemptId: started.id,
              correlationId,
              payload: { count: acknowledged },
            });
          }
          sendHandoffs(task, reply.text, artifact);

          completed.push({
            agentKey: task.assigneeKey,
            title: task.title,
            output: reply.text,
          });
          completedThisExecution += 1;
          if (
            options.interruptAfterTask &&
            completedThisExecution >= options.interruptAfterTask
          ) {
            throw new Error("simulated process exit after task boundary");
          }
          return { task, status: "done" };
        }

        const classified = reply?.error
          ? classifyErrorMessage(reply.error)
          : classifyError(thrown);
        if (!getRun(db, runId)) {
          if (workspace) {
            discardWorkspace(db, { workspaceId: workspace.id, reason: "run_deleted" });
            fs.rmSync(workspace.rootPath, { recursive: true, force: true });
          }
          return { task, status: "yield" };
        }
        if (shouldRetry(retryPolicy, classified, started.attemptNo)) {
          if (workspace) {
            discardWorkspace(db, { workspaceId: workspace.id, reason: "retrying" });
          }
          releaseTaskAttemptForRetry(db, {
            attemptId: started.id,
            fencingToken: started.fencingToken,
            errorClass: classified.errorClass,
            errorCode: classified.code,
            errorMessage: classified.message,
          });
          const waitMs = retryDelayMs(retryPolicy, started.attemptNo);
          appendEvent(db, runId, "attempt.failed", {
            taskId: task.id,
            attemptId: started.id,
            correlationId,
            payload: {
              attemptNo: started.attemptNo,
              error_class: classified.errorClass,
              error_code: classified.code,
              message: classified.message,
              retrying: true,
              nextDelayMs: waitMs,
            },
          });
          if (waitMs > 0) await sleep(waitMs);
          continue;
        }

        failTaskAttempt(db, {
          attemptId: started.id,
          fencingToken: started.fencingToken,
          errorClass: classified.errorClass,
          errorCode: classified.code,
          errorMessage: classified.message,
        });
        if (workspace) {
          discardWorkspace(db, {
            workspaceId: workspace.id,
            reason: classified.code,
          });
        }
        const deadLettered = deadLetterMessagesForTask(db, task.id, classified.message);
        appendEvent(db, runId, "task.failed", {
          agentKey: task.assigneeKey,
          taskId: task.id,
          attemptId: started.id,
          correlationId,
          payload: {
            code: classified.code,
            message: classified.message,
            error_class: classified.errorClass,
            attemptNo: started.attemptNo,
          },
        });
        if (deadLettered > 0) {
          appendEvent(db, runId, "message.dead_letter", {
            taskId: task.id,
            attemptId: started.id,
            correlationId,
            payload: { count: deadLettered, reason: classified.message },
          });
        }
        // T5：重试耗尽进入升级链（重试耗尽 → 接管 → 人工决策/终态）。
        const escalation = startEscalation(db, {
          runId,
          taskId: task.id,
          attemptId: started.id,
          reason: classified.message,
          errorClass: classified.errorClass,
          errorCode: classified.code,
        });
        if (escalation.requiresHuman) {
          return { task, status: "escalated" };
        }
        return {
          task,
          status: "failed",
          errorCode: classified.code,
          errorClass: classified.errorClass,
        };
      }
    });

  // 恢复时遇到上次已失败的任务：补齐终态与汇总，不重新执行。
  const previousFailure = tasks.find((task) => task.status === "failed");
  if (previousFailure) {
    const errorClass = previousFailure.errorClass ?? "permanent";
    appendEvent(db, runId, "task.failed", {
      agentKey: previousFailure.assigneeKey,
      taskId: previousFailure.id,
      correlationId: taskCorrelationId(runId, previousFailure.id),
      payload: {
        code: "previous_failure",
        message: previousFailure.errorMessage ?? "任务在恢复前已失败",
        error_class: errorClass,
        resumed: true,
      },
    });
    await finishFailed(previousFailure, "previous_failure", errorClass);
    return getRun(db, runId)!;
  }

  // DAG 调度：只调度依赖全部成功的 ready 任务，受 Run / Agent 并发上限约束。
  const state = new Map<string, TaskStatus>(
    tasks.map((task) => [task.id, task.status]),
  );
  const inFlight = new Map<string, Promise<TaskOutcome>>();
  const agentActive = new Map<string, number>();
  const failureRef: {
    value: { task: RunTask; errorCode: string; errorClass: string } | null;
  } = { value: null };
  const waitingRef: { value: boolean } = { value: false };
  let cancelled = false;

  const dependenciesDone = (task: RunTask): boolean =>
    task.dependsOn.every((dependency) => state.get(dependency) === "done");

  const nextReadyTask = (): RunTask | undefined =>
    tasks.find(
      (task) =>
        state.get(task.id) === "todo" &&
        dependenciesDone(task) &&
        !inFlight.has(task.id) &&
        (agentActive.get(task.assigneeKey) ?? 0) < concurrency.perAgent,
    );

  const startTask = (task: RunTask): void => {
    agentActive.set(task.assigneeKey, (agentActive.get(task.assigneeKey) ?? 0) + 1);
    const promise = executeTask(task, tasks.indexOf(task))
      .then((outcome) => {
        if (outcome.status === "done") state.set(task.id, "done");
        else if (outcome.status === "cancelled") state.set(task.id, "skipped");
        else if (outcome.status === "waiting" || outcome.status === "escalated") {
          waitingRef.value = true;
        } else if (outcome.status === "failed") {
          state.set(task.id, "failed");
          if (!failureRef.value) {
            failureRef.value = {
              task,
              errorCode: outcome.errorCode ?? "task_failed",
              errorClass: outcome.errorClass ?? "permanent",
            };
          }
        }
        return outcome;
      })
      .finally(() => {
        inFlight.delete(task.id);
        const active = (agentActive.get(task.assigneeKey) ?? 1) - 1;
        if (active <= 0) agentActive.delete(task.assigneeKey);
        else agentActive.set(task.assigneeKey, active);
      });
    inFlight.set(task.id, promise);
  };

  while (true) {
    if (!getRun(db, runId)) {
      // Run 已被删除（用户删除任务/项目）：等在途任务退出后直接结束，不再写任何库记录。
      await Promise.allSettled(inFlight.values());
      // 工作区记录已随 Run 级联删除，按 Run 目录兜底清理残留临时文件。
      fs.rmSync(path.join(workspaceRootDir(), runId), { recursive: true, force: true });
      return run;
    }
    if (getRun(db, runId)?.cancelRequested) cancelled = true;
    if (!cancelled && !failureRef.value && !waitingRef.value) {
      while (inFlight.size < concurrency.perRun) {
        const task = nextReadyTask();
        if (!task) break;
        startTask(task);
      }
    }
    if (inFlight.size === 0) break;
    try {
      await Promise.race(inFlight.values());
    } catch (error) {
      await Promise.allSettled(inFlight.values());
      throw error;
    }
  }

  if (cancelled || getRun(db, runId)?.cancelRequested) {
    await finishCancelled();
    return getRun(db, runId)!;
  }

  if (failureRef.value) {
    await finishFailed(
      failureRef.value.task,
      failureRef.value.errorCode,
      failureRef.value.errorClass,
    );
    return getRun(db, runId)!;
  }

  if (waitingRef.value) {
    // 阶段 4：策略门禁暂停 Run，等待人工审批；租约由外层释放，批准后重新进入调度。
    setRunStatus(db, runId, "waiting_input");
    appendEvent(db, runId, "run.waiting_input", {
      payload: {
        pending: listDecisionsForRun(db, runId).filter(
          (decision) => decision.status === "pending",
        ).length,
      },
    });
    return getRun(db, runId)!;
  }

  const stuck = tasks.find(
    (task) => !["done", "skipped"].includes(state.get(task.id) ?? "done"),
  );
  if (stuck) {
    await finishFailed(stuck, "dag_deadlock", "permanent");
    return getRun(db, runId)!;
  }

  appendEvent(db, runId, "run.summarizing", { agentKey: "macro" });
  const { summary, thinking } = await generateSummary(
    db,
    runId,
    input,
    completed,
    null,
    false,
    options.llmStreamer,
    contextBundle.renderedText,
  );
  insertAgentMessage(db, run.conversationId, runId, "macro", summary, thinking);
  appendEvent(db, runId, "agent.message", {
    agentKey: "macro",
    payload: { text: summary, thinking },
  });
  await writeArtifact(db, {
    projectId: context?.id ?? null,
    conversationId: run.conversationId,
    runId,
    taskId: null,
    agentKey: "macro",
    seq: 99,
    purpose: "汇总",
    contentMd: summary,
  });
  await persistRunArtifacts(db, runId, context?.id ?? null);
  // T7：配置了 LLM 但规划降级（超时/输出不合法）时，Run 只能标记 degraded，
  // 不能显示为正常完成；真正的离线模式（未配置 LLM）仍按 done 交付。
  const finalRun = getRun(db, runId);
  const planError = finalRun?.planError ?? null;
  const degradedReason =
    finalRun?.planSource === "fallback" &&
    planError &&
    !planError.startsWith("未配置 LLM")
      ? planError
      : null;
  setRunStatus(db, runId, degradedReason ? "degraded" : "done", degradedReason);
  refreshRunRisk(db, runId);
  applyRunAcceptanceGate(db, runId);
  if (degradedReason) {
    appendEvent(db, runId, "run.degraded", {
      payload: { reason: degradedReason, planSource: finalRun?.planSource ?? null },
    });
  }
  appendEvent(db, runId, "run.completed", { payload: { summary, thinking } });
  db.prepare("UPDATE conversation SET updated_at = ? WHERE id = ?").run(
    nowIso(),
    run.conversationId,
  );
  scheduleConversationSummary(db, run.conversationId, options.summaryStreamer);
  return getRun(db, runId)!;
}
