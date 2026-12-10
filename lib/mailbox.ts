import { randomUUID } from "node:crypto";
import { AGENTS, WORKER_ORDER, type AgentKey } from "@/lib/agents";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { appendEvent } from "@/lib/run-events";

/**
 * 阶段 2：持久化 mailbox。
 * - 任务依赖决定“何时可以执行”，mailbox 决定“执行时消费哪些输入”。
 * - 消费以 (message_id, consumer_id) 唯一，重复投递不会重复处理。
 * - 任务终态失败时，未消费完的消息进入 dead_letter。
 *
 * T3：handoff 必须满足显式契约（上游产物、下游验收条件、当前负责人、
 * 失败接管人）；超过投递上限的消息进入死信，不静默丢失。
 */
export type MessageKind = "handoff" | "request" | "response" | "event";
export type MessageState = "pending" | "consumed" | "acknowledged" | "dead_letter";

export const DEFAULT_MAILBOX_MAX_DELIVERIES = 5;

export function mailboxMaxDeliveries(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = Number.parseInt(env.ATOMS_MAILBOX_MAX_DELIVERIES ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : DEFAULT_MAILBOX_MAX_DELIVERIES;
}

export interface AgentMessage {
  id: string;
  runId: string;
  fromAgent: string | null;
  toAgent: string | null;
  fromTaskId: string | null;
  toTaskId: string | null;
  kind: MessageKind;
  correlationId: string | null;
  payload: Record<string, unknown>;
  state: MessageState;
  attempts: number;
  availableAt: string | null;
  consumedAt: string | null;
  acknowledgedAt: string | null;
  deadLetteredAt: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface HandoffPayload {
  fromTaskId: string;
  title: string;
  agentKey: string;
  excerpt: string;
  outputDigest: string;
  artifact: { id: string; relativePath: string } | null;
  /** T3：上游产物清单（落盘路径或声明产物），至少一项。 */
  upstreamArtifacts: string[];
  /** T3：下游当前负责人。 */
  owner: string;
  /** T3：下游验收条件。 */
  acceptanceCriteria: string[];
  /** T3：下游失败接管人。 */
  failureTakeover: string;
}

export interface HandoffIssue {
  path: string;
  code: string;
  message: string;
}

export class HandoffContractError extends Error {
  readonly code = "handoff_contract_invalid";
  readonly issues: HandoffIssue[];

  constructor(issues: HandoffIssue[]) {
    super(issues[0]?.message ?? "Handoff 契约不完整");
    this.name = "HandoffContractError";
    this.issues = issues;
  }

  toJSON(): { error: string; message: string; issues: HandoffIssue[] } {
    return { error: this.code, message: this.message, issues: this.issues };
  }
}

function isWorkerKey(value: string): boolean {
  return (WORKER_ORDER as string[]).includes(value);
}

function isTakeoverKey(value: string): boolean {
  return value === "macro" || isWorkerKey(value);
}

/** 校验 handoff 契约；expectedOwner 用于确认消息目标与下游负责人一致。 */
export function handoffContractIssues(
  payload: unknown,
  expectedOwner?: string | null,
): HandoffIssue[] {
  const issues: HandoffIssue[] = [];
  const data = (payload ?? {}) as Partial<HandoffPayload>;
  const requireString = (value: unknown, path: string) => {
    if (typeof value !== "string" || !value.trim()) {
      issues.push({ path, code: "missing_field", message: `handoff 缺少 ${path}` });
    }
  };
  requireString(data.fromTaskId, "fromTaskId");
  requireString(data.title, "title");
  requireString(data.outputDigest, "outputDigest");
  requireString(data.agentKey, "agentKey");
  if (typeof data.agentKey === "string" && data.agentKey && !isWorkerKey(data.agentKey)) {
    issues.push({ path: "agentKey", code: "unknown_agent", message: "handoff 上游 Agent 不合法" });
  }

  const artifactPath =
    data.artifact && typeof data.artifact === "object"
      ? String((data.artifact as { relativePath?: unknown }).relativePath ?? "")
      : "";
  const upstreamArtifacts = Array.isArray(data.upstreamArtifacts)
    ? data.upstreamArtifacts.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  if (upstreamArtifacts.length === 0 && !artifactPath.trim()) {
    issues.push({
      path: "upstreamArtifacts",
      code: "missing_upstream_artifacts",
      message: "handoff 必须记录上游产物",
    });
  }

  requireString(data.owner, "owner");
  if (typeof data.owner === "string" && data.owner && !isWorkerKey(data.owner)) {
    issues.push({ path: "owner", code: "unknown_owner", message: "handoff 下游负责人不合法" });
  }
  if (expectedOwner && typeof data.owner === "string" && data.owner !== expectedOwner) {
    issues.push({
      path: "owner",
      code: "owner_mismatch",
      message: `handoff 负责人 ${data.owner} 与目标 Agent ${expectedOwner} 不一致`,
    });
  }

  const acceptance = Array.isArray(data.acceptanceCriteria)
    ? data.acceptanceCriteria.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  if (acceptance.length === 0) {
    issues.push({
      path: "acceptanceCriteria",
      code: "missing_acceptance_criteria",
      message: "handoff 必须记录下游验收条件",
    });
  }

  requireString(data.failureTakeover, "failureTakeover");
  if (
    typeof data.failureTakeover === "string" &&
    data.failureTakeover &&
    !isTakeoverKey(data.failureTakeover)
  ) {
    issues.push({
      path: "failureTakeover",
      code: "unknown_failure_takeover",
      message: "handoff 失败接管人不合法",
    });
  }
  return issues;
}

export function validateHandoffPayload(
  payload: unknown,
  expectedOwner?: string | null,
): HandoffPayload {
  const issues = handoffContractIssues(payload, expectedOwner);
  if (issues.length > 0) throw new HandoffContractError(issues);
  return payload as HandoffPayload;
}

interface MessageRow {
  id: string;
  run_id: string;
  from_agent: string | null;
  to_agent: string | null;
  from_task_id: string | null;
  to_task_id: string | null;
  kind: MessageKind;
  correlation_id: string | null;
  payload_json: string;
  state: MessageState;
  attempts: number;
  available_at: string | null;
  consumed_at: string | null;
  acknowledged_at: string | null;
  dead_lettered_at: string | null;
  error_message: string | null;
  created_at: string;
}

function toMessage(row: MessageRow): AgentMessage {
  return {
    id: row.id,
    runId: row.run_id,
    fromAgent: row.from_agent,
    toAgent: row.to_agent,
    fromTaskId: row.from_task_id,
    toTaskId: row.to_task_id,
    kind: row.kind,
    correlationId: row.correlation_id,
    payload: row.payload_json ? (JSON.parse(row.payload_json) as Record<string, unknown>) : {},
    state: row.state,
    attempts: row.attempts,
    availableAt: row.available_at,
    consumedAt: row.consumed_at,
    acknowledgedAt: row.acknowledged_at,
    deadLetteredAt: row.dead_lettered_at,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

export function getAgentMessage(db: DB, id: string): AgentMessage | null {
  const row = db.prepare("SELECT * FROM agent_message WHERE id = ?").get(id) as
    | MessageRow
    | undefined;
  return row ? toMessage(row) : null;
}

export function listMessagesForRun(db: DB, runId: string): AgentMessage[] {
  const rows = db
    .prepare("SELECT * FROM agent_message WHERE run_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(runId) as MessageRow[];
  return rows.map(toMessage);
}

export function listMessagesForTask(db: DB, taskId: string): AgentMessage[] {
  const rows = db
    .prepare(
      "SELECT * FROM agent_message WHERE to_task_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .all(taskId) as MessageRow[];
  return rows.map(toMessage);
}

export function countDeliveries(db: DB, messageId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS value FROM agent_message_delivery WHERE message_id = ?")
    .get(messageId) as { value: number };
  return row.value;
}

export interface SendMessageInput {
  runId: string;
  fromAgent?: string | null;
  toAgent?: string | null;
  fromTaskId?: string | null;
  toTaskId?: string | null;
  kind: MessageKind;
  correlationId?: string | null;
  payload?: Record<string, unknown>;
  availableAt?: string | null;
}

/**
 * 写入 mailbox。带 correlationId 的消息幂等：重复提交（例如完成回调重放）
 * 只会保留第一条，不会生成重复交接。
 */
export function sendAgentMessage(
  db: DB,
  input: SendMessageInput,
): { message: AgentMessage; created: boolean } {
  // T3：handoff 必须带完整契约，发送入口就拒绝不完整交接。
  if (input.kind === "handoff") {
    validateHandoffPayload(input.payload, input.toAgent ?? null);
  }
  const send = db.transaction(() => {
    if (input.correlationId) {
      const existing = db
        .prepare("SELECT id FROM agent_message WHERE correlation_id = ?")
        .get(input.correlationId) as { id: string } | undefined;
      if (existing) {
        return { message: getAgentMessage(db, existing.id)!, created: false };
      }
    }
    const id = `message_${randomUUID()}`;
    const createdAt = nowIso();
    db.prepare(
      `INSERT INTO agent_message
        (id, run_id, from_agent, to_agent, from_task_id, to_task_id, kind,
         correlation_id, payload_json, state, attempts, available_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.fromAgent ?? null,
      input.toAgent ?? null,
      input.fromTaskId ?? null,
      input.toTaskId ?? null,
      input.kind,
      input.correlationId ?? null,
      JSON.stringify(input.payload ?? {}),
      input.availableAt ?? createdAt,
      createdAt,
    );
    return { message: getAgentMessage(db, id)!, created: true };
  });
  return send.immediate();
}

export interface ConsumedMessage {
  message: AgentMessage;
  /** true 表示这是该 consumer（Attempt）第一次收到；false 表示重复投递被幂等忽略。 */
  firstDelivery: boolean;
}

/**
 * 消费目标任务的可见消息。consumerId 使用 Attempt id：
 * 同一次尝试重复消费不会重复入账，新的重试尝试可以重新收到同样的输入。
 * T3：契约不完整或超过投递上限的消息直接进入死信并记录事件。
 */
export function consumeMessagesForTask(
  db: DB,
  input: { taskId: string; consumerId: string; now?: Date; maxDeliveries?: number },
): ConsumedMessage[] {
  const now = (input.now ?? new Date()).toISOString();
  const maxDeliveries = input.maxDeliveries ?? mailboxMaxDeliveries();
  const consume = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT * FROM agent_message
         WHERE to_task_id = ? AND state IN ('pending', 'consumed')
           AND (available_at IS NULL OR available_at <= ?)
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(input.taskId, now) as MessageRow[];
    const consumed: ConsumedMessage[] = [];
    for (const row of rows) {
      let payload: Record<string, unknown> = {};
      try {
        payload = row.payload_json
          ? (JSON.parse(row.payload_json) as Record<string, unknown>)
          : {};
      } catch {
        payload = {};
      }
      if (row.kind === "handoff") {
        const issues = handoffContractIssues(payload, row.to_agent);
        if (issues.length > 0) {
          deadLetterMessage(
            db,
            row,
            `handoff 契约不完整：${issues[0].message}`,
            now,
            "handoff_contract_invalid",
            { issues },
          );
          continue;
        }
      }
      if (row.attempts >= maxDeliveries) {
        deadLetterMessage(
          db,
          row,
          `投递次数超过上限（${maxDeliveries}）`,
          now,
          "delivery_limit_exceeded",
          { attempts: row.attempts, limit: maxDeliveries },
        );
        continue;
      }
      const delivery = db
        .prepare(
          `INSERT OR IGNORE INTO agent_message_delivery (message_id, consumer_id, consumed_at)
           VALUES (?, ?, ?)`,
        )
        .run(row.id, input.consumerId, now);
      const firstDelivery = delivery.changes === 1;
      if (firstDelivery) {
        db.prepare(
          `UPDATE agent_message
           SET state = CASE WHEN state = 'pending' THEN 'consumed' ELSE state END,
               attempts = attempts + 1,
               consumed_at = COALESCE(consumed_at, ?)
           WHERE id = ?`,
        ).run(now, row.id);
      }
      consumed.push({ message: getAgentMessage(db, row.id)!, firstDelivery });
    }
    return consumed;
  });
  return consume.immediate();
}

function deadLetterMessage(
  db: DB,
  row: MessageRow,
  reason: string,
  at: string,
  code: string,
  detail: Record<string, unknown>,
): void {
  db.prepare(
    `UPDATE agent_message
     SET state = 'dead_letter', dead_lettered_at = ?, error_message = ?
     WHERE id = ?`,
  ).run(at, reason, row.id);
  appendEvent(db, row.run_id, "message.dead_letter", {
    taskId: row.to_task_id,
    correlationId: row.correlation_id,
    payload: {
      messageId: row.id,
      code,
      reason,
      attempts: row.attempts,
      ...detail,
    },
  });
}

/** 任务成功：把所有已投递/待投递消息标记为已确认。 */
export function acknowledgeMessagesForTask(db: DB, taskId: string): number {
  const result = db
    .prepare(
      `UPDATE agent_message
       SET state = 'acknowledged', acknowledged_at = ?
       WHERE to_task_id = ? AND state IN ('pending', 'consumed')`,
    )
    .run(nowIso(), taskId);
  return result.changes;
}

/** 任务终态失败：未确认消息进入死信，保留现场供人工/补偿处理。 */
export function deadLetterMessagesForTask(
  db: DB,
  taskId: string,
  reason: string,
): number {
  const result = db
    .prepare(
      `UPDATE agent_message
       SET state = 'dead_letter', dead_lettered_at = ?, error_message = ?
       WHERE to_task_id = ? AND state IN ('pending', 'consumed')`,
    )
    .run(nowIso(), reason, taskId);
  return result.changes;
}

function agentDisplayName(key: string | null): string {
  if (key && key in AGENTS) return AGENTS[key as AgentKey].name;
  return key ?? "上游";
}

/** 把交接消息渲染为 Worker 可读的上游输入。 */
export function renderHandoffText(messages: AgentMessage[]): string {
  const handoffs = messages.filter((message) => message.kind === "handoff");
  if (handoffs.length === 0) return "";
  return handoffs
    .map((message) => {
      const payload = message.payload as Partial<HandoffPayload>;
      const parts = [
        `- ${agentDisplayName(payload.agentKey ?? message.fromAgent)} 的「${payload.title ?? "上游任务"}」已完成`,
      ];
      if (payload.excerpt?.trim()) parts.push(`  摘要：${payload.excerpt.trim()}`);
      const artifacts = Array.from(
        new Set(
          [
            ...(Array.isArray(payload.upstreamArtifacts) ? payload.upstreamArtifacts : []),
            payload.artifact?.relativePath,
          ].filter((item): item is string => Boolean(item)),
        ),
      );
      if (artifacts.length > 0) parts.push(`  上游产物：${artifacts.join("、")}`);
      if (Array.isArray(payload.acceptanceCriteria) && payload.acceptanceCriteria.length > 0) {
        parts.push(`  验收条件：${payload.acceptanceCriteria.join("；")}`);
      }
      return parts.join("\n");
    })
    .join("\n");
}
