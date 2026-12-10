import { randomUUID } from "node:crypto";
import { AGENTS, type AgentKey } from "@/lib/agents";
import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";

/**
 * 阶段 2：持久化 mailbox。
 * - 任务依赖决定“何时可以执行”，mailbox 决定“执行时消费哪些输入”。
 * - 消费以 (message_id, consumer_id) 唯一，重复投递不会重复处理。
 * - 任务终态失败时，未消费完的消息进入 dead_letter。
 */
export type MessageKind = "handoff" | "request" | "response" | "event";
export type MessageState = "pending" | "consumed" | "acknowledged" | "dead_letter";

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
 */
export function consumeMessagesForTask(
  db: DB,
  input: { taskId: string; consumerId: string; now?: Date },
): ConsumedMessage[] {
  const now = (input.now ?? new Date()).toISOString();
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
      if (payload.artifact?.relativePath) {
        parts.push(`  产物：${payload.artifact.relativePath}`);
      }
      return parts.join("\n");
    })
    .join("\n");
}
