# Atoms 多 Agent 任务编排架构方案

> 状态：待评审
>
> 范围：架构设计，不包含本次代码实现
>
> 适用对象：Atoms 产品、后端与平台工程评审
>
> 结论有效期：在并发规模、部署形态或可靠性目标发生明显变化前

## 1. 目标与边界

### 1.1 目标

为 Atoms 设计一套可持续演进的多 Agent 编排架构，使任务具备以下能力：

1. 将用户目标转换为可校验、可追踪、可重新规划的任务 DAG。
2. 支持任务级并发、依赖等待、Agent 交接和人工审批。
3. 以持久化状态而非进程内内存作为执行事实来源，进程重启后可恢复。
4. 对超时、限流、无效输出、工具失败、租约过期和人工取消进行可解释的恢复。
5. 在不过度引入基础设施的前提下，从当前单进程串行编排渐进迁移到多 Worker 模式。

### 1.2 用户可见结果

- 用户可以看到每个任务的当前状态、依赖关系、执行 Agent、尝试记录和失败原因。
- 某些失败会自动恢复，不需要用户重新发起整个 Run。
- 需要人工决策时，工作流停在明确位置，批准或修正后继续执行。
- 页面刷新或服务重启后，运行状态不丢失，也不会无界重复执行副作用。

### 1.3 关键假设

- Atoms 的可执行计划仍由 LLM 生成，但执行前必须经过确定性校验。
- 一次 Run 的任务数量适中，当前产品约束为 1–8 项；未来可提高上限，但不以无限并发为目标。
- Agent 的输出可以被建模为“结构化结果 + 产物引用 + 可选消息”，而不是只依赖自然语言聊天记录。
- 工具副作用不能天然保证 exactly-once，因此系统采用幂等键、写入日志和补偿机制降低重复副作用。
- 第一阶段继续使用 SQLite 和单个 Node.js 服务；只有跨实例或持续高并发成为明确需求时才引入独立队列、PostgreSQL 或 Temporal。

### 1.4 非目标

- 本次不实现代码，不修改数据库或执行路径。
- 不建设通用工作流平台，也不追求与 Temporal、Airflow 等产品功能等价。
- 不允许自由群聊直接驱动正式执行；群聊只服务于探索、澄清和人机讨论。
- 不在第一阶段实现跨区域容灾、多租户隔离和任意复杂补偿事务。
- 不承诺 LLM 输出正确；系统目标是让错误可检测、可限制、可恢复。

### 1.5 成功标准

本设计评审通过后，后续实现应能以以下事实验收：

| 能力 | 可验证结果 |
| --- | --- |
| DAG 计划 | 未知 Agent、重复节点、缺失依赖、自依赖和环均在执行前被拒绝 |
| 并发调度 | 无依赖任务可并发执行，有依赖任务只在全部前置成功后进入 ready |
| 可恢复性 | Worker 在任务中途退出后，租约过期可由其他 Worker 接管或安全重试 |
| 尝试审计 | 每次执行都有独立 Attempt，记录错误类别、开始/结束时间、退出原因和产物 |
| 通信一致性 | Agent 交接通过持久化消息完成，进程重启后未确认消息仍可处理 |
| 副作用安全 | 重试不会无条件重复写文件或调用外部工具；重复请求可被幂等键识别 |
| 人工控制 | 取消、审批和失败重试均形成事件，并可在页面还原完整时间线 |
| 观测性 | 任一失败可从 Run 追踪到 Task、Attempt、工具调用、上下文快照和产物 |

## 2. 开源项目调研与架构取舍

### 2.1 对比矩阵

| 项目 | 核心模型 | 值得借鉴 | 不直接照搬的原因 |
| --- | --- | --- | --- |
| [Temporal](https://github.com/temporalio/temporal) | Durable execution：Workflow 代码、事件历史、确定性 replay、Activity、定时器、信号与重试 | 持久化控制平面、事件历史驱动恢复、任务租约式执行语义、长流程可靠性 | 需要部署独立集群；Workflow 确定性限制要求把模型和工具调用放在 Activity 中；对当前单机产品偏重 |
| [LangGraph](https://github.com/langchain-ai/langgraph) | 状态图、节点/边、checkpoint、interrupt、memory、tracing | 显式状态与边、checkpoint 恢复、human-in-the-loop、流式可观测性 | 图通常在应用进程内编排；分布式调度、多实例租约和通用任务队列不是其核心职责 |
| [AutoGen](https://github.com/microsoft/autogen) | 事件驱动 Agent、消息传递、local/distributed runtime、group chat | Agent 作为消息参与者、运行时与 Agent 解耦、分布式 Actor 思路 | 仓库已归档，不应作为新生产系统底座；其消息与运行时设计仍可作为参考 |
| [CrewAI](https://github.com/crewAIInc/crewAI) | Crews 负责角色协作；Flows 提供事件驱动、显式控制、状态和条件分支 | 将探索式协作与确定性流程分开；角色协作模型易理解 | 不应把 Crew/GroupChat 当作唯一调度器；复杂恢复、租约、审计仍需要平台级持久化机制 |

### 2.2 关键结论与依据

1. **正式执行必须有显式图，不应由群聊隐式决定下一步。**
   依据：LangGraph 用状态图表达节点和边；CrewAI 将 Crews 的协作能力与 Flows 的显式控制、条件分支分开；Temporal 也把可恢复控制流固定在 Workflow 中。
   对本项目的含义：LLM 负责生成计划草案，确定性代码负责校验、调度和状态迁移。
2. **执行事实必须持久化，进程内 `Promise` 不能作为唯一状态。**
   依据：Temporal 的事件历史和 replay 是其故障恢复核心；LangGraph 提供 checkpointer 与 durable execution；CrewAI Flows 支持持久化状态。
   对本项目的含义：Atoms 应把 Run/Task/Attempt 的状态迁移、消息和调度结果写入数据库，Worker 只是临时执行者。
3. **模型调用与工具副作用应与可恢复控制流分离。**
   依据：Temporal 要求 Workflow 具备确定性，把网络和外部副作用放入 Activity；LangGraph 用 checkpoint 包围节点执行。
   对本项目的含义：调度状态机保持确定性，LLM、文件写入、网络请求属于 Attempt 内可重试、可审计的副作用边界。
4. **Agent 之间需要显式消息和 handoff，但消息传输不能替代任务依赖。**
   依据：AutoGen 将 Agent 建模为消息参与者并区分 local/distributed runtime；CrewAI 用角色和任务协作表达职责。
   对本项目的含义：DAG 决定“何时可以执行”，Mailbox 决定“执行时消费哪些输入和消息”，两者职责分离。
5. **先建设最小持久化编排内核，再决定是否采用 Temporal。**
   依据：Temporal 的能力与运维成本均较高；LangGraph/CrewAI 的轻量方案又不能直接解决多实例抢占和通用审计。
   对本项目的含义：Atoms 应先补齐 Attempt、事件、租约、幂等和恢复，再以明确阈值评估外购或引入 Temporal。

## 3. Atoms 当前基线与差距

### 3.1 已有能力

- `lib/planning.ts`：LLM 计划限制为 1–8 项任务，并校验未知 Agent、重复 id/标题/目标、缺失依赖、自依赖和依赖环；完成后执行稳定拓扑排序。
- `lib/runs.ts`：已有 `queued | running | done | failed | cancelled` 的 Run 状态和 `todo | running | done | failed | skipped` 的 Task 状态；`startRunForConversation` 通过 `void executeRun(...)` 启动执行；当前执行器是串行执行器。
- `lib/scheduler.ts`：单进程定时器轮询，使用进程内 `running` 标志避免同一进程内重入。
- `lib/run-events.ts`：已有追加式 `run_event`，SQLite 自增 `seq`，可通过 `listRunEvents(afterSeq)` 增量读取。
- `lib/context.ts`：已有持久化 `run_context`，记录预算、sections、截断与 warnings。
- `lib/schema.ts`：已有 `run`、`task`、`run_event`、`run_context`、`artifact` 和 `file_write_log`。
- `README.md`：明确当前是串行编排、单进程 Orchestrator 和定时器。

### 3.2 主要差距

| 差距 | 当前影响 | 目标设计 |
| --- | --- | --- |
| 没有独立 Attempt | 失败和重试只能覆盖 Task 最终状态，无法审计每次执行 | 每次执行创建不可变 Attempt，Task 只表达业务节点状态 |
| 调度只有进程内互斥 | 多实例会重复消费或互相覆盖 | 数据库原子抢占 + lease + heartbeat + fencing token |
| 没有持久化邮箱 | Agent 间交接依赖函数调用或上下文拼接 | 持久化消息、确认、消费游标和关联 id |
| 没有 checkpoint | 进程中断后只能整体重跑 | 以任务边界和关键副作用边界建立 checkpoint |
| 取消主要依赖内存标志 | 跨进程和重启后控制能力不足 | 持久化 cancel request，Worker 协作式检查 |
| `artifact.attempts`/`file_write_log` 仅覆盖局部写入重试 | 不能代表完整编排恢复 | 将其纳入 Attempt 和副作用账本，而非唯一恢复机制 |
| 可观测性以事件为主，缺少统一关联 | 难以从失败定位上下文、输入、输出和副作用 | 事件均携带 `run_id/task_id/attempt_id/correlation_id` |

## 4. 总体架构

### 4.1 控制平面与执行平面分离

```text
┌──────────────────────────── 控制平面 ────────────────────────────┐
│ API / UI │ Plan Validator │ Scheduler │ State Machine │ Approvals │
│          │ Event Store    │ Mailbox   │ Metrics/Audit │ Recovery  │
└───────────────────────────────┬──────────────────────────────────┘
                                │ claim / heartbeat / complete / event
┌───────────────────────────────▼──────────────────────────────────┐
│                         执行平面                                  │
│ Worker pool ── Agent Adapter ── LLM/Tool Gateway ── Artifact Store│
└──────────────────────────────────────────────────────────────────┘
```

**控制平面职责**：计划版本、DAG 校验、状态迁移、任务抢占、租约、超时、重试策略、审批、取消、事件和恢复扫描。

**执行平面职责**：读取已领取的 Attempt、组装 ContextSnapshot、调用 Agent/LLM/工具、写入产物、发送消息、上报事件和完成结果。

**约束**：Worker 不直接修改“是否 ready”“是否重试”等调度事实；所有迁移都通过控制平面的原子操作完成，避免并发 Worker 各自判断导致状态分裂。

### 4.2 事件存储与快照

采用“事件日志为事实来源、快照为读取加速”的组合：

- `Event` 追加写入，不更新历史；包含类型、聚合 id、序号、时间、负载和关联 id。
- `RunSnapshot`/`TaskSnapshot` 是可重建的物化视图，供页面和调度器快速读取。
- 事件至少覆盖：计划创建/批准/替换、任务 ready/claimed/started/succeeded/failed、Attempt 开始/结束、消息投递/确认、checkpoint、取消和人工介入。
- 事件消费必须可重复执行；页面流式读取可以使用现有 `run_event.seq` 游标。

不建议在 MVP 阶段实现通用事件溯源框架。先把关键状态迁移做成原子写操作，并保留可重放所需字段；当审计、恢复和多消费者需求增长后再引入更完整的事件总线。

### 4.3 Agent 适配层

统一接口，避免调度器理解每家模型或 Agent 的差异：

```ts
type AgentInvocation = {
  runId: string;
  taskId: string;
  attemptId: string;
  agentKey: string;
  goal: string;
  instructions: string;
  acceptanceCriteria: string[];
  inputArtifacts: ArtifactRef[];
  messages: AgentMessage[];
  contextSnapshotId: string;
  idempotencyKey: string;
  deadlineAt: string;
};

type AgentResult = {
  status: "succeeded" | "failed" | "needs_input" | "cancelled";
  output: unknown;
  outputArtifacts: ArtifactRef[];
  outgoingMessages: OutgoingMessage[];
  usage?: TokenUsage;
  error?: StructuredError;
};
```

适配层负责：模型/工具调用、超时、流式事件转换、结构化输出解析和 Agent 特有能力封装；不负责 DAG 调度。

## 5. 领域模型

### 5.1 核心对象

| 对象 | 关键职责 | 关键字段 |
| --- | --- | --- |
| Workflow | 一次可版本化的业务流程定义 | `workflow_id`、`run_id`、`plan_version`、`status` |
| Run | 用户一次目标所对应的执行实例 | `id`、`status`、`cancel_requested`、`started_at`、`finished_at` |
| Task | DAG 中的业务节点 | `id`、`run_id`、`key`、`assignee`、`depends_on`、`acceptance_criteria`、`status`、`max_attempts` |
| Attempt | Task 的一次具体执行 | `id`、`task_id`、`attempt_no`、`worker_id`、`lease_until`、`heartbeat_at`、`idempotency_key`、`status`、`error_class` |
| Event | 不可变审计记录 | `seq`、`run_id`、`task_id`、`attempt_id`、`type`、`payload`、`created_at` |
| AgentMessage | Agent 间或人机间持久化消息 | `id`、`run_id`、`from`、`to`、`kind`、`correlation_id`、`payload`、`state` |
| Artifact | 结构化产物或文件引用 | `id`、`run_id`、`task_id`、`attempt_id`、`path`、`digest`、`mime_type` |
| ContextSnapshot | 某次 Attempt 使用的上下文版本 | `id`、`run_id`、`task_id`、`sections`、`budget`、`warnings`、`digest` |

### 5.2 状态机

Run：

```text
queued -> planning -> running -> done
                    |
                    +-> paused/waiting_approval -> running
                    +-> failed -> retrying -> running
                    +-> cancelled
```

Task：

```text
blocked -> ready -> claimed -> running -> succeeded
                    |          |
                    |          +-> waiting_input -> running
                    +----> failed -> ready（允许重试）
                    +---------------> skipped / cancelled
```

Attempt：

```text
leased -> running -> succeeded
                   -> failed
                   -> timed_out
                   -> cancelled
                   -> lost（租约过期）
```

**直接约束**：

- `succeeded` 是 Task 的唯一正常完成状态；重试创建新 Attempt，不把旧 Attempt 改写成成功。
- `failed` 必须有 `error_class`、可读原因和最终处置；不能只写自由文本。
- 任何状态迁移都必须带 `expected_version`，防止两个 Worker 同时提交结果。
- 用户取消是持久化事实；Worker 在模型调用前后、工具调用前后和完成任务前检查取消请求。

### 5.3 计划与任务数据形状

```ts
type Plan = {
  planVersion: number;
  tasks: PlanTask[];
  edges: Array<{ from: string; to: string }>;
  createdBy: "llm" | "human" | "repair";
  rationale?: string;
};

type PlanTask = {
  key: string;
  title: string;
  goal: string;
  assignee: string;
  instructions: string;
  acceptanceCriteria: string[];
  dependsOn: string[];
  inputBindings: Array<{ fromTask: string; artifactType?: string }>;
  outputContract: { type: string; schemaRef?: string };
  sideEffectClass: "none" | "idempotent" | "external";
  timeoutMs: number;
  retryPolicy: RetryPolicy;
};
```

`planVersion` 使重新规划不会覆盖正在执行的旧计划。新计划通过显式 `replacesPlanVersion` 关联旧版本，并对待运行任务做迁移；已完成 Attempt 和产物保持不可变。

## 6. 任务分解

### 6.1 分解流程

1. 接收用户目标，生成 PlanCandidate。
2. 在边界层解析 JSON，并校验：
   - Agent 必须存在；
   - 任务 id 唯一；
   - 标题和目标不重复；
   - 依赖只能引用已出现节点；
   - 禁止自依赖和环；
   - 每个任务必须有目标、执行说明和可验收标准；
   - 超过任务上限时拒绝或要求 Planner 合并任务。
3. 根据依赖生成稳定的拓扑层和 ready 集合，同层保持原始顺序作为确定性 tie-breaker。
4. 用户需要时进入 `waiting_approval`；批准后创建 Run 的可执行快照。
5. 执行过程中若发现验收标准无法满足，Planner 仅生成新版本计划，不原地修改历史计划。

### 6.2 DAG 组合模式

建议优先支持三种可解释模式：

- **串行链**：`A -> B -> C`，适合有严格上下游依赖的交付任务。
- **扇出/聚合**：`A -> (B1, B2, B3) -> C`，适合并行调研、审查或候选方案生成。
- **条件分支**：由确定性的条件节点选择后继任务，适合风险分级和审批分流。

不建议第一阶段引入任意循环。需要迭代时使用“有界重规划”或显式 `review -> repair` 子图，并设置最大轮次。

### 6.3 优先级与公平性

- 先按 Run 的优先级，再按 ready 时间和计划中的确定性顺序调度。
- 同一个 Run 不得长期占满所有 Worker；可配置每 Run 并发上限。
- 高优先级不等于可抢占正在执行的非幂等任务；若必须抢占，只允许在安全 checkpoint 暂停。

## 7. 调度与并发

### 7.1 原子抢占

推荐使用数据库事务完成领取：

1. 选择 `status = ready` 且依赖全部成功的 Task。
2. 在事务中执行 `UPDATE task SET status = claimed, claimed_at = ?, version = version + 1 WHERE id = ? AND version = ? AND status = 'ready'`。
3. 成功者创建 Attempt，写入唯一 `idempotency_key` 和 `lease_until`。
4. 失败者重新读取状态，不在应用内存中自行猜测。

第一阶段的 SQLite 实现可使用 `BEGIN IMMEDIATE` 或单写队列保护；第二阶段迁移到支持 `SELECT ... FOR UPDATE SKIP LOCKED` 的数据库/队列。

### 7.2 租约与心跳

- Worker 领取任务后周期性写入 `heartbeat_at`，延长 `lease_until`。
- 调度器定期扫描过期租约：将 Attempt 标记为 `lost`，Task 根据重试策略转回 `ready` 或进入失败处置。
- 每次领取生成单调递增的 `fencingToken`；旧 Worker 即使恢复，也不能用过期 token 提交结果。
- 租约时长应大于最长正常心跳间隔并留出网络抖动余量；心跳失败不与业务失败混为一类。

### 7.3 并发控制

控制三类限制：

- **全局并发**：保护模型配额和数据库连接。
- **Run 并发**：避免单个大任务挤占其他用户。
- **Agent 并发**：保护特定 Agent 的速率和工具额度。

超过限制的任务保持 `ready`，不应先创建 Attempt 再排队，否则会污染尝试统计和租约语义。

## 8. 通信与 handoff

### 8.1 为什么使用持久化邮箱

进程内事件回调无法跨重启保留，也无法保证消息被消费。Agent 间通信建议使用 `agent_message`：

```ts
type AgentMessage = {
  id: string;
  runId: string;
  fromAgent: string;
  toAgent: string;
  kind: "handoff" | "request" | "response" | "event";
  correlationId: string;
  taskId?: string;
  payload: unknown;
  state: "pending" | "consumed" | "acknowledged" | "dead_letter";
  createdAt: string;
};
```

### 8.2 路由规则

- **任务依赖**决定调度顺序，**消息**决定任务之间传递哪些数据和上下文。
- 交接必须引用规范化 Artifact 或结构化 payload，不能只依赖一段不可追踪的聊天文本。
- 消费消息使用 `(consumer_id, message_id)` 唯一约束，避免重复处理。
- Agent 无法自行无限唤醒下游；只有 Task 成功完成并通过输出契约校验后，控制平面才将其标记为可继续。
- 群聊只作为显式 `discussion` 节点或人工侧栏，不作为隐藏的调度通道。

### 8.3 Human-in-the-loop

需要审批时：

1. Task 进入 `waiting_input`，Attempt 记录 checkpoint。
2. 生成待处理 decision，包含问题、选项、风险、当前计划和超时策略。
3. 用户提交批准、拒绝或修正。
4. 控制平面创建新 Attempt 或新计划版本继续，不重用旧 Attempt 的成功假象。

## 9. 状态管理与可观测性

### 9.1 ContextSnapshot

每次 Attempt 都绑定一个不可变 ContextSnapshot，记录：

- 模型和提示词版本；
- 计划和依赖任务的产物引用；
- mailbox 中本任务可见的消息；
- 预算、截断、warnings 和 token 使用；
- 相关文件/产物的 digest。

这样失败时能回答“Agent 当时看到了什么”，而不是只看到最终输出。

### 9.2 事件关联

所有事件至少携带：

```text
run_id + task_id? + attempt_id? + correlation_id? + seq + occurred_at
```

关键指标：

- Run 端到端时长、Task 等待/执行/重试时长；
- Attempt 成功率、错误类别分布、租约丢失率；
- ready 队列长度、各 Agent 并发和限流等待；
- 人工介入率、取消率、补偿成功率；
- 每 Run 的 token/工具成本。

### 9.3 状态重建

- 页面默认读物化快照，事件时间线用于审计和增量流。
- 任务调度所需关键字段可由事件重建，但不要在每个请求中重放整个 Run。
- 事件日志需设置保留和归档策略；长期旧事件可转冷存储，但 Attempt、结果摘要和人工操作必须保留。

## 10. 失败恢复机制

### 10.1 错误分类

| 类别 | 典型场景 | 默认处置 |
| --- | --- | --- |
| `transient` | 超时、429、网络抖动、临时工具不可用 | 指数退避 + jitter，有界重试 |
| `validation` | 输出 schema 不合法、验收标准失败、引用不存在 | 一次结构化修复尝试；仍失败则重规划或人工处理 |
| `policy` | 权限不足、安全策略拒绝、需要审批 | 不自动重试，进入人工决策 |
| `permanent` | Agent 不存在、输入不可修复、工具明确拒绝 | 终止 Task，按策略决定跳过或失败整个 Run |

错误分类必须来自共享边界，而不是由页面根据自然语言错误消息猜测。

### 10.2 重试策略

```ts
type RetryPolicy = {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitter: boolean;
  retryOn: ErrorClass[];
};
```

建议：

- `transient` 默认最多 3 次，指数退避并加 jitter。
- `validation` 默认最多 2 次，第二次必须携带明确的结构化修复反馈。
- `policy` 和 `permanent` 默认不自动重试。
- 重试前重新检查 Run 取消标记、审批状态和依赖产物 digest。
- 超过上限后进入 `dead_letter`/人工处置，不无限重试。

### 10.3 Checkpoint 与断点续跑

Checkpoint 放在确定性边界：

- 计划批准后；
- 每个 Task 成功并完成输出契约校验后；
- 每次外部副作用成功后；
- 人工审批前后；
- 长任务内部的显式阶段边界，而不是每个 token 或每次流式片段。

恢复时从最近完整 checkpoint 重建 Attempt，重用已有 Artifact 引用；不能把半写文件当成成功产物。

### 10.4 幂等与补偿

- 每个 Attempt 生成稳定 `idempotencyKey`，例如 `runId:taskId:attemptNo`。
- 文件写入继续使用原子写和成功日志，并在重试前校验目标内容 digest。
- 外部 API 若支持幂等键，应透传；若不支持，使用本地副作用账本记录“已发起/已确认/未知”。
- `unknown` 不能盲目重试，应先查询或进入人工处理。
- 对不可回滚的副作用，必须定义补偿动作或明确终止策略；不承诺所有外部工具都能 exactly-once。
- 取消时先设置持久化 `cancelRequested`，再通知 Worker；对已完成的副作用执行补偿，对未开始的 Task 直接取消。

### 10.5 Worker 崩溃与重复执行

- 租约过期后，原 Attempt 标记为 `lost`，保留其事件和产物审计记录。
- 使用 fencing token 拒绝旧 Worker 的迟到提交。
- 新 Attempt 从 checkpoint 开始，输入产物的 digest 必须与 checkpoint 一致。
- 对非幂等工具，若副作用账本为 `unknown`，不自动接管执行，转入人工处置。

## 11. 分阶段实施方案

### 阶段 1：可恢复的串行执行

**目标**：不改变单进程串行体验，先建立正确的审计和恢复基础。

**范围**：

1. 新增 Attempt、lease、heartbeat、checkpoint 所需的最小字段或表。
2. 把 `executeRun` 中的任务执行拆成“领取 Attempt → 执行 → 原子完成/失败”。
3. 增加 `transient | validation | policy | permanent` 错误分类。
4. 事件补充 `task_id`、`attempt_id`、`correlation_id`。
5. 写入幂等键和副作用日志；任务边界 checkpoint。
6. 取消请求持久化并在关键边界检查。

**验收标准**：

- 相同的 Task 不会在同一时刻产生两个有效 Attempt。
- 进程在任务完成后、下一任务开始前重启，已完成任务不会重新执行。
- 超时/429 可按策略重试，且每次尝试都能在页面还原。
- 失败原因能稳定映射到错误类别和处置结果。

### 阶段 2：DAG 并发与多 Worker

**目标**：在不改变领域模型的前提下支持多实例执行。

**范围**：

1. 引入 ready/claimed 状态和数据库原子抢占。
2. 增加多 Worker 租约、heartbeat、fencing token 和孤儿任务扫描。
3. 引入受控并发池、Run/Agent 级配额和公平调度。
4. 建立持久化 mailbox 与显式 handoff。
5. 增加幂等消费和消息死信。
6. 页面展示 DAG 状态、依赖和任务级时间线。

**验收标准**：

- 两个 Worker 同时消费时同一任务只有一个有效领取者。
- Worker 被杀死后，租约过期可恢复；旧 Worker 无法提交覆盖新结果。
- 无依赖任务可并发，依赖任务严格等待前置成功。
- 消息消费重复投递不会产生重复任务或重复副作用。

### 阶段 3：跨进程持久化与生产可观测性

**目标**：让长时间运行、重启和跨服务部署成为受支持的运行形态。

**范围**：

1. 评估 SQLite 热点并迁移到 PostgreSQL 或引入可靠队列；以压力测试结果决定，不预先绑定基础设施。
2. 将任务执行、文件/工具副作用和调度控制拆成可独立部署的服务。
3. 增加快照压缩、事件归档和状态重建工具。
4. 补齐 trace、指标、告警、结构化日志和审计导出。
5. 增加灰度、限流、熔断、数据保留和容量策略。

**验收标准**：

- 任一 Worker 或 Web 进程重启后，运行可自动恢复或明确进入人工处置。
- 可从 trace 定位到 Run、Task、Attempt、模型调用和副作用记录。
- 通过容量测试证明目标并发下的队列延迟和租约丢失率在预算内。
- 有明确的事件归档、备份恢复和数据一致性演练结果。

### 阶段 4：动态重规划与生产治理

**目标**：在受控边界内支持复杂业务工作流。

**范围**：

1. 计划版本替换和局部重规划，限制迭代轮次与成本。
2. 人工审批、策略门禁和权限分级。
3. 多租户配额、成本预算、数据隔离和审计保留。
4. 补偿工作流和跨系统事务编排。
5. 基于运行数据的 Agent 质量评估和自动路由。

**验收标准**：

- 新计划不会覆盖已完成的 Attempt 和产物。
- 审批拒绝、超时和替代路径均可还原。
- 每个租户有独立配额和权限边界。
- 高成本或高风险操作在执行前可被策略阻断。

### 11.1 推荐实施顺序与决策门

```text
阶段 1：正确性（Attempt、幂等、事件）
   ↓ 通过崩溃/重试回归
阶段 2：并发性（DAG、租约、mailbox）
   ↓ 通过多 Worker 与压力测试
阶段 3：平台化（队列、快照、可观测性）
   ↓ 只有明确 SLA 才评估 Temporal
阶段 4：治理（动态重规划、审批、多租户）
```

**引入 Temporal 的触发条件**（满足任一项再评估）：

- 需要跨多个服务、跨多小时甚至多天的可靠流程；
- 需要成熟的定时器、信号、补偿和多版本工作流治理；
- 自研方案在租约、恢复、重放和运维上持续产生高风险事故；
- 团队愿意承担独立集群、部署和确定性 Workflow 编程约束。

未达到上述条件时，优先复用现有 Atoms 数据模型和事件能力，避免为“可能有并发”提前承担平台复杂度。

## 12. 风险与未决问题

### 12.1 主要风险

1. **SQLite 写竞争**：多 Worker 下事务锁和轮询可能成为瓶颈；阶段 2 前需做并发基线。
2. **副作用重复**：外部工具未必支持幂等，必须保留“unknown”状态并禁止盲目自动重试。
3. **事件膨胀**：流式 token 事件会放大存储；需区分审计事件与临时 UI 流。
4. **计划质量**：DAG 校验只能保证结构合法，不能保证任务拆分合理；需要验收标准和人工可介入。
5. **Agent 上下文漂移**：重试时模型、提示词或依赖产物可能变化；必须绑定 snapshot/digest。
6. **调度公平性**：单个长 Run 可能占满 Worker；需要 Run/Agent 配额。
7. **安全和权限**：工具执行必须在 Agent 适配层外设置最小权限和审批策略，不能依赖提示词约束。

### 12.2 待评审决策

- 第一阶段是否仍以 SQLite 为唯一状态存储，还是同时抽象 Queue/Store 接口。
- 任务边界 checkpoint 是否足以覆盖当前 Agent 的最长执行，还是需要工具级阶段 checkpoint。
- 是否允许 Agent 之间的自由消息；建议只允许显式 handoff、请求和响应，不开放无界群聊。
- 外部副作用的补偿责任人是谁：平台自动补偿，还是业务 Agent/人工负责。
- 事件保留周期和用户可见审计范围。
- 何时把 `waiting_input` 视为 Run 级暂停，何时仅阻塞单个 Task。

### 12.3 评审建议

评审时优先确认以下四项：

1. 是否接受“显式 DAG + 持久化事件/邮箱 + Worker 租约”的总体方向。
2. 是否接受第一阶段保持单进程串行、只先补正确性和可恢复性。
3. 是否接受将动态群聊排除在正式执行控制流之外。
4. 是否以“崩溃恢复、重复消费、取消、外副作用”四类验收用例作为进入阶段 2 的门槛。

## 13. 参考项目

- Temporal：<https://github.com/temporalio/temporal>
- LangGraph：<https://github.com/langchain-ai/langgraph>
- AutoGen：<https://github.com/microsoft/autogen>
- CrewAI：<https://github.com/crewAIInc/crewAI>

## 14. 结论

Atoms 当前已有计划校验、串行执行、事件追加和上下文快照的良好基础，但还缺少独立 Attempt、跨进程租约、持久化 Agent 通信和完整恢复语义。推荐采用“显式 DAG 控制平面 + 持久化事件/邮箱 + 可租约 Worker + 幂等副作用边界”的分阶段架构：先保证正确性与可恢复性，再增加并发和平台能力，最后按真实 SLA 决定是否引入 Temporal 等重型 durable execution 基础设施。该路径能让每一步都有可验证的用户可见结果，同时避免把多 Agent 编排放进不可审计的自由群聊。
