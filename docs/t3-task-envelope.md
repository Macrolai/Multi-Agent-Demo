# T3：任务信封与 Handoff 契约

## 目标与范围

T3 在 T2 的隔离执行与统一配额入口之上，把“任务为什么可以执行”变成强制契约：

- 每个 Task 在执行前必须有完整信封：负责人、输入、预期产物、依赖、验收条件、失败接管人、预算/超时、审批要求。
- 创建、分派、Handoff、mailbox 消费与恢复入口共用同一套校验。
- mailbox 的幂等消费、重复投递、投递上限与死信规则可审计，超过上限不静默丢失。

不包含：T4 的证据账本、T5 的完整审批状态机、自动重规划策略、外部通知集成。

## 任务信封

实现：`lib/task-envelope.ts`。字段定义 `TaskEnvelope`，校验入口 `validateTaskEnvelope()`，失败抛出 `TaskEnvelopeError`：

```json
{
  "error": "task_envelope_invalid",
  "message": "缺少失败接管人",
  "issues": [
    { "path": "failureTakeover", "code": "failure_takeover_missing", "message": "缺少失败接管人" }
  ]
}
```

必填字段与持久化位置：

| 契约字段 | 说明 | 持久化列 |
| --- | --- | --- |
| 负责人 | 只能是 mark/michael/martin/max | `task.assignee_key` |
| 输入 | `goal` 与 `instructions` 均非空 | `task.goal_md` / `task.instructions_md` |
| 预期产物 | 至少一项非空字符串 | `task.expected_artifacts`（JSON 数组） |
| 依赖 | 任务 id 数组，可为空 | `task.depends_on` |
| 验收条件 | 至少一项非空字符串 | `task.acceptance_md` |
| 失败接管人 | mark/michael/martin/max 或 macro（编排者） | `task.failure_takeover_key` |
| 预算/超时 | `timeoutMs`（1ms–24h）与 `maxAttempts`（1–10） | `task.timeout_ms` / `task.max_attempts` |
| 审批要求 | 布尔值 | `task.requires_approval` |

稳定错误码：`owner_missing`、`owner_unknown`、`inputs_missing`、`expected_artifacts_missing`、`expected_artifacts_invalid`、`acceptance_criteria_missing`、`acceptance_criteria_invalid`、`failure_takeover_missing`、`failure_takeover_unknown`、`depends_on_invalid`、`budget_invalid`、`approval_invalid`。

超时是执行预算：`executeTask` 用 `Promise.race` 对 Agent 调用强制截止，超时按 `transient / timeout` 分类并进入既有有界重试；`AgentInvocation.deadlineAt` 也改为该预算的截止时间。

## 校验入口

| 入口 | 位置 | 行为 |
| --- | --- | --- |
| 任务创建 | `insertPlanTasks` / `replacePlan` | 先校验整份计划再写入；不合规时不产生任何任务，重规划返回 `task_envelope_invalid`（HTTP 422 + issues） |
| 任务分派/领取 | `claimTaskAttempt` | 事务内校验持久化任务；不合规任务标记 `failed`（`error_class=validation`），不产生 Attempt，写 `task.contract_rejected` 事件 |
| Handoff 发送 | `sendAgentMessage(kind=handoff)` | 缺上游产物、下游验收条件、负责人或失败接管人时抛 `HandoffContractError` |
| mailbox 消费 | `consumeMessagesForTask` | 再次校验 handoff 契约；不合规消息进入死信并写 `message.dead_letter`（`code=handoff_contract_invalid`） |
| 执行恢复 | `enforceRunTaskEnvelopes`（`executeRunBody` 恢复分支） | 未开始任务在执行前重新校验；不合规任务失败后 Run 终止 |

LLM 规划适配层（`validatePlanPayload`）为缺省的 `expected_artifacts` 回退为任务标题、`failure_takeover` 回退为 `macro`、`timeout_minutes` 回退为 10 分钟；这是规划器的确定性默认策略。任何直接构造或持久化的信封缺少字段都会被上述入口拒绝。

失败接管人目前承担“责任记录”语义：任务终态失败时写 `task.takeover_required` 事件（含 `failureTakeover`、`errorClass`、`errorCode`），不会自动创建接管任务。

## Handoff 契约

`HandoffPayload` 除原有上游任务、摘要、digest、产物外，必须包含：

- `upstreamArtifacts`：上游落盘产物路径；无项目产物时使用上游声明的产出用途，保证非空。
- `owner`：下游当前负责人，必须与消息 `to_agent` 一致。
- `acceptanceCriteria`：下游验收条件（非空）。
- `failureTakeover`：下游失败接管人。

Worker prompt 会渲染上游产物与下游验收条件；下游 Attempt 消费时按 `(message_id, consumer_id)` 幂等记录。

## Mailbox 幂等、投递上限与死信

- 幂等：`agent_message.correlation_id` 唯一，完成回调重放不会生成重复消息；`agent_message_delivery(message_id, consumer_id)` 唯一，同一次 Attempt 重复消费不会重复入账。
- 重试语义：每次新的 Attempt 消费会新增一条 delivery 并把 `attempts + 1`；重试 Attempt 仍能收到同一份上游输入。
- 投递上限：`ATOMS_MAILBOX_MAX_DELIVERIES`（默认 5，最大 100）。达到上限后的下一次消费不投递，直接标记 `dead_letter`、写 `message.dead_letter`（`code=delivery_limit_exceeded`）。
- 死信来源：目标任务终态失败、计划替换、handoff 契约不合法、超过投递上限。死信保留原始 payload 与 `error_message`，不删除。
- 告警：`GET /api/runtime/metrics` 的 `mailbox.deadLetter ≥ 1` 触发 `mailbox_dead_letter`；调度器 tick 对 critical 告警输出结构化日志。

## 迁移与兼容

- additive 变更：`task` 新增 `expected_artifacts TEXT NOT NULL DEFAULT '[]'`、`failure_takeover_key TEXT`、`timeout_ms INTEGER NOT NULL DEFAULT 600000`，通过 `ensureColumn` 自动升级。
- 旧任务回填（`backfillTaskEnvelopes`，仅补缺失值）：`goal_md ← title`、`instructions_md ← goal`、`acceptance_md ← 默认可验收标准`、`expected_artifacts ← [purpose|title]`、`failure_takeover_key ← macro`、`timeout_ms ← 600000`。
- 兼容性：`GET /api/runs/:id` 的 task 视图新增 `expectedArtifacts` / `failureTakeover` / `timeoutMs`，原有字段与 SSE 不变；重规划错误码新增 `task_envelope_invalid`（422），其余路由不变。
- 回滚：三列为 additive；旧版本代码忽略新列即可运行。自动化测试覆盖“旧库升级后原有 Run 可恢复”。

## 验证证据（2026-12-11 本机执行）

| 命令 | 退出码 | 实际结果 | 证据类型 |
| --- | --- | --- | --- |
| `npm run typecheck` | 0 | 无类型错误 | `agent_claim`（本次执行） |
| `npm test` | 0 | 41 个测试文件、356 个用例全部通过 | `agent_claim`（本次执行） |
| `npm run build` | 0 | 生产构建成功 | `agent_claim`（本次执行） |
| `npm run smoke`（离线 LLM、临时库、并发 2） | 0 | 18 项检查全部 `ok`：Run 完成、4 任务、6 产物落盘、README 索引、定时任务执行与删除 | `agent_claim`（本次执行） |

`tests/t3-envelope.test.ts` 覆盖：缺验收条件/失败接管人/预期产物被拒绝；不完整计划零写入；领取时拒绝持久化不合规任务并写结构化事件；恢复入口重新校验；handoff 缺字段拒绝；消费期非法 handoff 进入死信；同一消费者重复投递幂等；投递上限后进入死信并触发告警；关闭并重开数据库后 Task/Attempt/mailbox/死信恢复；超时预算强制截止。

以上均为本 Agent 自测结果（`agent_claim`），不替代独立验证与人工验收。

## 剩余风险与进入 T4 的条件

1. 失败接管目前只写审计事件，不自动派发接管任务；跨 Agent 的实际接手流程需要在 T4/T5 与审批/证据账本一起定义。
2. 超时只约束 Agent 调用本身；工作区落盘、产物写入等步骤没有单独超时预算。
3. 投递上限按“不同消费者”计数；同一 Attempt 内的重复消费不计入，进程内重入依赖调用方复用同一个 `consumer_id`。
4. `ATOMS_MAILBOX_MAX_DELIVERIES` 未接入页面配置，运维需通过环境变量调整。
5. 旧任务回填使用确定性默认值，无法还原真实失败接管责任，需在人工验收时知悉。

进入 T4 的技术条件：信封与 handoff 契约测试全绿；旧库升级/恢复演练通过；T4 不得绕过 `validateTaskEnvelope` 与 `claimTaskAttempt` 的入口校验，证据账本应引用 `task.contract_rejected`、`message.dead_letter` 与 `task.takeover_required` 事件作为审计来源。
