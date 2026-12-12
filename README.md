# Atoms Demo

Atoms 风格的多 Agent 协作工作台 Demo。按 `atoms-mvp-demo-plan-v3.0.md` 完成 **D1–D6**，并在 D7 接入 LLM、登录页与聊天菜单，D8 实现 Macro 动态规划；工作区可运行。

## 技术栈

- Next.js 16（App Router）+ React 19 + TypeScript
- Tailwind CSS 3；设计令牌以 CSS 变量挂在 `:root`（`app/globals.css`），映射到 Tailwind theme
- SQLite（better-sqlite3，WAL）；方案 §10 全量表
- Vitest + Testing Library（338 个测试）
- SSE 实时事件；单进程 Orchestrator、Run/Attempt 租约、DAG 并发池与定时器（Demo 级）

## 启动

```bash
npm install            # .npmrc 已带 legacy-peer-deps，规避 npm 10 arborist 崩溃
npm run seed           # 可选：demo-workspace/ 下两个演示项目与示例任务
npm run dev            # http://localhost:3000
```

| 命令 | 说明 |
|---|---|
| `npm test` | Vitest 全量 |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | 生产构建（Turbopack） |
| `npm run seed` / `npm run demo:reset` | 开发用演示数据 / 重置本地 SQLite（不删项目文件夹） |
| `npm run bench:pressure` | SQLite 多 Worker 写竞争压力基线（结果写入 `docs/orchestration-baseline.md`） |

环境变量：`ATOMS_DB_PATH`（默认 `./data/atoms.db`）、`ATOMS_ALLOWED_ROOTS`（默认用户主目录，逗号分隔）、`ATOMS_UPLOADS_DIR`（默认 `./data/uploads`）、`ATOMS_EXECUTOR_DISABLED`（测试用）。

### 登录与 LLM 配置

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ATOMS_LOGIN_USERNAME` / `ATOMS_LOGIN_PASSWORD` | `atoms` / `atoms` | 登录账号；部署时务必覆盖 |
| `ATOMS_SESSION_SECRET` | 内置演示密钥 | 会话 Cookie 的 HMAC 密钥；部署时务必覆盖 |
| `ATOMS_LLM_API_KEY` | 空 | OpenAI-compatible API Key；本地服务可为空 |
| `ATOMS_LLM_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible 的 `.../v1` 地址 |
| `ATOMS_LLM_MODEL` | `gpt-4o-mini` | 模型 ID；建议按供应商显式配置 |
| `ATOMS_LLM_MAX_TOKENS` | `8000` | 单次输出上限（512–32000） |
| `ATOMS_CONTEXT_BUDGET_CHARS` | `12000` | 每次 Run 的上下文总字符预算（2000–50000） |
| `ATOMS_CONTEXT_SUMMARY` | 关闭 | 设为 `1` 启用长会话历史摘要压缩（默认关闭） |
| `ATOMS_ORCHESTRATOR_CONCURRENCY` | `1` | 进程内全局并发任务上限（1–8）；设为 >1 开启 DAG 并发 |
| `ATOMS_RUN_CONCURRENCY` | `2` | 单个 Run 的并发任务上限（不超过全局上限） |
| `ATOMS_AGENT_CONCURRENCY` | `1` | 单个 Agent 的并发任务上限（1–8） |
| `ATOMS_EVENT_RETENTION_DAYS` | 关闭 | 设为正整数后，调度器 tick 将更早的 `run_event` 归档到 `run_event_archive` |
| `ATOMS_MAX_PLAN_VERSIONS` | `3` | 单个 Run 的计划版本上限（1–10），超过后拒绝重规划 |
| `ATOMS_POLICY_DENY_AGENTS` | 空 | 逗号分隔的 Agent key（或 `*`），直接拒绝执行 |
| `ATOMS_POLICY_REQUIRE_APPROVAL` | 空 | 逗号分隔的 Agent key（或 `*`），执行前需要等待审批 |
| `ATOMS_COST_PER_1K_TOKENS` | `0` | 成本估算单价（USD / 1K tokens）；未配置时仅记录 tokens |
| `ATOMS_CONTEXT_TRANSITIVE_REFS` | 关闭 | 设为 `1` 启用最多 1 层的消息传递引用展开 |

唯一 LLM 接入方式是 **OpenAI-compatible Chat Completions**：向 `{BASE_URL}/chat/completions` 发起流式 SSE 请求，正文读取 `choices[].delta.content`，思考读取 `reasoning_content` / `reasoning` / `thinking`（没有这些字段时留空）。请求会带上稳定的 `x-opencode-session`（取当前会话 ID），兼容 OpenCode Go 等要求会话路由头的网关；普通兼容服务会忽略该头。

```dotenv
ATOMS_LLM_BASE_URL=https://api.deepseek.com/v1   # 或 http://127.0.0.1:11434/v1
ATOMS_LLM_API_KEY=sk-...
ATOMS_LLM_MODEL=deepseek-chat
```

本地 OpenAI-compatible 服务（Ollama、LM Studio 等）可以不填 API Key，只填 `ATOMS_LLM_BASE_URL` 即可启用。未配置 `ATOMS_LLM_API_KEY` 且未配置 `ATOMS_LLM_BASE_URL` 时，所有 Agent 自动回退到原有的离线确定性输出，本地 Demo 与测试不需要网络或密钥。

### 设置页

登录后可从侧栏「设置」进入 `/settings`，在页面内配置 Base URL、API Key、模型和 Max Tokens，并点击「测试连通性」发起一次真实的 Chat Completions 请求。

- **优先级**：页面配置优先于 `ATOMS_LLM_*` 环境变量；清除页面配置后自动回退环境变量，再回退离线输出。
- **密钥**：读取接口不会返回完整 Key，只返回是否已配置和脱敏提示；表单留空保存时保留页面已保存的 Key；从环境变量切换到页面配置时需要重新填写 Key（除非网关无需鉴权）。
- **运行时生效**：每次 Agent 生成都会重新读取当前配置，保存后无需重启服务。
- **API**：`GET/PUT/DELETE /api/settings/llm`（读取、保存、清除），`POST /api/settings/llm/test`（连通性测试，返回 `ok`、`latencyMs`、`model` 与脱敏后的 `error`）。所有接口受登录保护。
- 注意：页面配置的 API Key 以明文保存在本地 SQLite（`app_setting` 表），仅适用于本地 Demo；部署时请限制数据库访问或使用环境变量。

## 分阶段完成情况

### D1 骨架、令牌与侧栏

- 侧栏 240/64、首页/项目/定时任务、三个 `+`、Header、空态；设计令牌与 IBM Plex 自托管。
- 无项目/项目态问候语（「项目」后缀去重）、输入禁用态、示例 chip 只填入。
- AC-F01–F05、AC-V01–V05 覆盖。

### D2 项目与文件夹绑定

- 项目 CRUD（名称/描述、重名 409）、删除只删应用记录与标记，保留磁盘文件。
- 文件夹校验：绝对路径、存在、目录、写权限探测、允许根、系统目录、重复绑定、标记冲突。
- 重新校验（打开/手动/`visibilitychange`）、重新绑定与产出迁移（冲突另存）、系统目录选择器（不可用降级手动输入）。
- `⋯` 菜单、任务抽屉、异常横幅；发送与新建任务在服务端 409 `folder_unavailable`。
- AC-F17–F25、AC-V15–V16 覆盖。

### D3 任务、消息与执行

- **离线确定性 Agent 引擎**：Macro/Mark/Michael/Martin/Max，角色边界提示（`@Max 请写实现` 返回边界并建议 Martin）。
- Run/Task 状态机、串行编排、计划卡、流式 `agent.delta`、SSE（`after_seq` + `Last-Event-ID` 补偿）、停止、失败传播与重试。
- 消息流：最近 10 条、加载更早与滚动补偿、新消息胶囊、执行块折叠/展开/最近 50 步。
- AC-F06–F16 覆盖（详见测试）。

### D4 产出落盘

- Artifact：front-matter、原子写（tmp + rename）、瞬时错误自动重试、错误分类、`artifact_write_status`、README 索引。
- 480px 产出抽屉、Header「产出」、消息卡片状态行、失败横幅、单条/批量补写。
- 删除任务保留 Artifact 行与磁盘文件（`conversation_id`/`run_id` 置空）；普通任务不落盘。
- AC-F26–F33、AC-F47 覆盖。

### D5 输入区与定时任务

- 附件真实上传（`data/uploads`）、文本抽取、图片仅元数据；5MB/5 个/10MB 限制；chip 上传/移除；发送中禁用。
- 上下文引用：最多 3 个历史任务、最近 10 条、每条 500 字、合计 6000 字；失效引用忽略并回 `warnings`。
- 附件与上下文注入 Run，角色输出追加「参考资料」段落。
- 定时任务：直接执行 / Macro 拆解、项目作用域、目录预检、到期触发（30s 单进程调度）、立即执行、启停、编辑、删除、最近 20 次执行。
- AC-F34–F47 覆盖（`cron` 仅存储，不自动排期，见偏差）。

### D6 视觉与可访问性

- 焦点环、Modal 焦点陷阱与 Esc、`prefers-reduced-motion`、Toast/错误 `role`。
- <768：侧栏抽屉（遮罩、汉堡按钮、导航后自动关闭）、定时任务表格转卡片、`+` 菜单转底部 Sheet、最近任务图标入口、输入框安全区与气泡/卡片间距。
- 下拉菜单 ↑↓/Home/End/Esc 键盘导航（项目菜单、输入区菜单）。
- 1440/1024/768/375 无页面级横向溢出；`npm run visual:check` 对首页/项目/任务/定时任务做截图哈希回归。

### D7 LLM、登录与聊天菜单

- **所有 Agent 接入 LLM**：Macro 与 Mark/Michael/Martin/Max 的正文、回答和汇总统一走 OpenAI-compatible Chat Completions 流式生成；每个角色有独立系统提示词与职责边界。未配置 LLM 地址/密钥或网关失败时自动回退离线输出。
- **页面设置**：`/settings` 可保存 LLM 配置并测试连通性；页面配置优先于环境变量，Run 在每次生成时读取最新配置。读取接口不回显密钥，测试接口只返回成功/失败、延迟、模型和脱敏错误。
- **思考过程保留**：启用 adaptive thinking（`display: "summarized"`）并流式写入 `run_event.agent.thinking`；完成后按消息持久化到 `message.thinking_md`，任务页刷新后仍可展开查看每个 Agent 的思考摘要。
- **登录页**：`/login` 提供账号密码登录；HMAC 签名 HttpOnly Cookie 会话，`proxy.ts` 对页面做重定向、对 API 返回 401。
- **聊天菜单**：侧栏新增可折叠「聊天」菜单，汇总所有没有归属项目的聊天记录，并支持当前聊天高亮。

### D8 Macro 动态规划

- Macro 的规划职责交给 LLM：输入原始需求、项目上下文与四个 Worker 的能力，输出结构化计划；每项包含任务目标、负责人、分工理由、执行说明、验收标准和依赖。
- 不再按固定模板平均派活：任务数量（1–8）、任务类型与 Agent 分配随需求变化；同一 Agent 可承担多项任务，也可跳过不需要的角色。
- 校验空计划、未知 Agent、重复标题/目标、未知依赖与依赖成环；失败自动重试一次，仍失败时降级到离线规则并在计划卡、`run.plan_source` / `run.plan_error` 和 `plan.created` 事件中明确标注原因。
- 动态计划持久化到 `task` 表（目标、理由、执行说明、验收标准、依赖）并按拓扑序执行；`plan.created` 事件与 Run 详情返回完整计划，下游角色只执行 Macro 分配的任务。
- 显式 `@Agent` 与短问答保持确定性路径；计划详情可在执行面板的「分工说明」中展开查看。

### D9 输入框草稿恢复

- 输入框文本按作用域写入 `localStorage`：已创建会话按 `conv:<id>`，新会话按 `new:<projectId>` 或 `new:global` 隔离。
- 刷新页面、切换页面、切换会话后返回都会恢复对应草稿；无项目聊天同样按会话隔离。
- 发送成功后清除当前作用域草稿；附件与上下文引用不持久化，避免恢复失效引用。
- 存储不可用（隐私模式/配额）时静默降级，不影响发送。

### D12 可恢复的串行执行（编排阶段 1）

- **独立 Attempt**：每次任务执行写入 `task_attempt`（`attempt_no`、`worker_id`、`idempotency_key=runId:taskId:attemptNo`、`fencing_token`、租约/心跳、错误类别与起止时间）；`task.version` 用乐观并发保证原子领取，同一 Task 任意时刻最多一个 `leased/running` Attempt（SQLite 部分唯一索引兜底）。
- **租约与恢复**：任务执行期间按 10s 心跳续租（默认 60s）；`executeRun` 启动时扫描仍为 running 但无存活执行的 Task，将旧 Attempt 记为 `lost`，按尝试预算回到 `todo` 或失败。已完成任务在恢复时直接跳过，不重新执行、不重新规划。
- **错误分类与重试**：`lib/run-errors.ts` 将失败归一为 `transient | validation | policy | permanent`；`transient`（超时、429、5xx、网络）和 `validation` 按指数退避 + jitter 有界重试（默认 3 次），`policy`/`permanent` 不自动重试。超过上限后 Task 终止，Run 汇总并标注 `error_class` / `error_code`。
- **事件关联**：`run_event` 新增 `attempt_id` / `correlation_id`；任务生命周期、增量输出与产物写入事件都可从 Run → Task → Attempt 追踪。`agent.started` 携带 `attempt_id` 与 `attemptNo`，并新增 `attempt.failed`、`attempt.lost`、`attempt.fenced`、`run.resumed`、`run.cancel_requested` 事件，执行面板时间线可还原每次尝试。
- **Checkpoint 与幂等副作用**：规划完成、每个 Task 成功（含输出 digest）写入 `task_checkpoint`；产物写入前记录 `side_effect_log`，沿用 artifact 路径唯一 + 原子写作为幂等边界。取消请求先持久化（`run.cancel_requested` 事件），Worker 在任务边界、生成前后与完成前协作式检查。
- **迁移**：新增表 `task_attempt`、`task_checkpoint`、`side_effect_log`；`task` 与 `run_event` 的新列通过 `ensureColumn` 增量添加。旧库启动时自动升级，既有 Run 数据无需回填。
- **API**：`GET /api/runs/:id` 的 `detail` 新增 `attempts` 与 `checkpoints`；现有字段与 SSE 事件保持兼容。

### D13 DAG 并发与多 Worker（编排阶段 2）

- **DAG 调度**：只调度依赖全部成功的 ready 任务，依赖任务严格等待前置 `done`；Task 详情返回 `ready` / `blockedBy` / `attemptCount`，执行面板对未满足依赖的任务显示「等待依赖」。领取事务内也会校验依赖，防止并发 Worker 提前领取。
- **受控并发池**：`lib/concurrency.ts` 同时限制进程内全局、单 Run、单 Agent 并发。默认 `global=1`、`perRun=2`、`perAgent=1`，保持既有串行体验；通过 `ATOMS_ORCHESTRATOR_CONCURRENCY` / `ATOMS_RUN_CONCURRENCY` / `ATOMS_AGENT_CONCURRENCY` 或 `ExecuteOptions.concurrency` 开启 DAG 并发。并发上限之外的 ready 任务保持 `todo`，不会先创建 Attempt。
- **多 Worker 租约**：`run.orchestrator_id` / `orchestrator_lease_until` 提供 Run 级编排租约，同一 Run 跨进程只有一个编排者；任务级领取仍由 `task.version` + 有效 Attempt 唯一索引兜底。Attempt 的 `fencing_token` 拒绝旧 Worker 迟到提交；Run 与 Attempt 执行期间分别续租。
- **恢复扫描**：调度器每次 tick 执行 `sweepOrchestration`：过期 Attempt 记 `lost` 并按预算回到 todo 或失败，终态失败时其 mailbox 消息进入死信；没有有效编排租约且仍在 running 的 Run 由当前进程接管恢复。
- **持久化 mailbox 与显式 handoff**：新增 `agent_message` / `agent_message_delivery`。任务成功后向所有直接下游任务投递 `handoff`（上游标题、产出摘要、digest 与产物路径），下游 Attempt 启动时消费并注入 Worker prompt；消息以 `(message_id, consumer_id=attempt_id)` 唯一，重复投递不会重复处理，新重试 Attempt 可重新收到同一输入。
- **幂等与死信**：handoff 以 correlation id 唯一，完成回调重放不会产生重复消息；任务成功确认（acknowledged）其输入消息，任务终态失败时将未确认消息标记 `dead_letter` 并记录原因，时间线展示 `message.handoff` / `message.consumed` / `message.acknowledged` / `message.dead_letter`。
- **API**：`GET /api/runs/:id` 的 detail 新增 `messages`，并保留 `attempts` / `checkpoints`；Task 新增 `ready` / `blockedBy` / `attemptCount`，现有字段兼容。
- **迁移**：新增 `agent_message`、`agent_message_delivery` 两表；`run` 的编排租约字段通过 `ensureColumn` 增量添加，旧库启动自动升级。

### D14 压力基线、执行边界与可观测性（编排阶段 3）

- **SQLite 压力基线**：新增 `npm run bench:pressure`（多进程竞争同一 WAL 库，覆盖领取/完成与事件追加写），结果与取舍见 `docs/orchestration-baseline.md`。1–8 个竞争 Worker 下领取 p95 ≤0.9ms、完成写 p95 ~1–42ms、无 `SQLITE_BUSY`；deferred 事务在 4 Worker 下约 45% 领取遇到 BUSY。结论：**当前规模继续使用 SQLite**，并给出 PostgreSQL/队列的升级阈值（持续 >4 Worker 且完成写 p95 >100ms、需要跨实例全局配额、事件写 >5,000/s 等）。
- **写事务修正**：领取、完成/失败、租约、mailbox、快照相关写事务统一使用 `BEGIN IMMEDIATE`，以 `busy_timeout` 串行化写锁，消除 deferred 升级锁导致的 BUSY 重试。
- **执行/控制边界**：新增 `lib/execution.ts`，定义 `AgentInvocation` / `AgentResult` / `AgentAdapter`。控制平面只负责 DAG、租约与状态迁移；Worker 通过适配器接收不可变调用（含任务、Attempt、幂等键与 deadline），可注入自定义适配器独立测试/部署。trace 约定：`trace_id = run_id`，事件上的 run/task/attempt/correlation 可下钻。
- **指标与告警**：`GET /api/runtime/metrics` 返回 Run/Task/Attempt/Mailbox/事件计数、成功率、失败率、租约丢失率、ready backlog、最老 running Run 与结构化告警；`lib/observability.ts` 定义稳定告警码（`lease_loss_rate_high`、`attempt_failure_rate_high`、`mailbox_dead_letter`、`run_stalled`、`event_archive_backlog` 等），调度器 tick 对 critical 告警输出结构化日志。
- **Run 快照**：新增 `run_snapshot`，Run 进入终态时物化任务/Attempt/消息/指标摘要，`GET /api/runs/:id` 返回 `snapshot`；快照可随时重建，删除后不影响执行主链路。
- **事件归档**：新增 `run_event_archive` 与 `archiveOldEvents`，按 `ATOMS_EVENT_RETENTION_DAYS` 在调度器 tick 中归档旧事件；SSE 只读在线表，审计可用归档合并读取。`GET /api/runtime/archive?run_id=` 可查看归档事件与计数。
- **迁移/回滚**：阶段 3 仅新增两张表（additive）。`tests/maintenance.test.ts` 覆盖“旧库升级后保留数据”和“删除新表后核心读取仍可用”的回滚演练。

### D15 治理、配额与生产化（编排阶段 4）

- **计划版本与有界重规划**：新增 `run_plan` 与 `task.plan_version`。`POST /api/runs/:id/replan`（或 `replacePlan`）生成新版本、清理/跳过未开始任务、保留已完成 Attempt 与产物；`ATOMS_MAX_PLAN_VERSIONS` 限制版本数，超限返回 `plan_version_limit`。
- **waiting_input 审批与策略门禁**：计划可标记 `requires_approval`；任务在创建 Attempt 前生成待审批决策，Run 进入 `waiting_input` 并暂停调度。`POST /api/runs/:id/decisions/:decisionId` 批准后继续、拒绝后任务以 `policy` 失败。`ATOMS_POLICY_DENY_AGENTS` / `ATOMS_POLICY_REQUIRE_APPROVAL` 提供确定性策略门禁；执行面板显示审批卡片与等待状态。
- **多租户配额与成本**：新增 `tenant` / `tenant_usage`，`project.tenant_id` 决定 Run 的租户。创建 Run 前检查并发与月度预算，超限返回 429 且不写用户消息；Run 终态一次性记录 tasks/tokens/估算成本（`ATOMS_COST_PER_1K_TOKENS`）。`GET /api/runtime/usage` 返回配额与用量。
- **补偿工作流**：新增 `compensation_action`。失败任务的产物登记幂等补偿并标记 `skipped`（保留文件与审计，不做危险删除）；`runCompensations` 支持注入自定义 executor，失败动作保留现场。
- **Prometheus / OTel**：`GET /api/runtime/metrics?format=prometheus` 输出 Prometheus 文本；Run 创建接受 W3C `traceparent` 并持久化 `trace_id`，`GET /api/runtime/trace/:runId` 提供单 Run trace 视图（Task/Attempt/决策/补偿/事件）。
- **迁移/回滚**：阶段 4 仍为 additive（5 张新表 + 列）；`tests/phase4.test.ts` 覆盖旧库升级与删表回滚演练，运营/容量/人工决策见 `docs/phase4-operations.md`。

### D16 执行隔离、配额入口一致性与基线清理（T2）

- **隔离执行工作区**：新增 `lib/workspaces.ts` 与 `task_workspace` 表。每个 Attempt 使用唯一目录，记录基线提交（`git rev-parse HEAD`）、负责人、Task/Attempt、创建时间与生命周期（`active → committed → under_review → merged|discarded`）。不同 Agent/Task/Attempt 不会写入同一目录。
- **完成流程**：任务产出先暂存到工作区，再按“产出提交 → 生成 diff → 执行测试 → 审查 → 合并或丢弃”推进；`mergeWorkspace` 要求测试通过且审查批准，丢弃只清理本工作区、不影响已合并产物。
- **配额入口统一**：`createRun` 统一执行租户并发/预算检查并抛出 `RunQuotaExceededError`；正常发送、重试、定时任务三条创建 Run 的路径不再存在旁路（重试返回 429，定时任务记录失败且不留空会话）。恢复路径只接管已有 Run，不创建新 Run。
- **迁移/回滚**：`task_workspace` 为新增表；工作区是隔离与审计设施，创建失败时降级为原有直接落盘，不阻塞执行主链路。详细设计、提交处置与验证记录见 `docs/t2-execution-isolation.md`。

### D17 任务信封与 Handoff 契约（T3）

- **强制任务信封**：新增 `lib/task-envelope.ts`。任务必须带负责人、输入（goal/instructions）、预期产物、依赖、验收条件、失败接管人、预算/超时与审批要求；缺任一必填项返回结构化 `TaskEnvelopeError`（稳定 issue code）。
- **统一校验入口**：计划创建/重规划（`insertPlanTasks` / `replacePlan`）、任务领取（`claimTaskAttempt`）、handoff 发送（`sendAgentMessage`）、mailbox 消费（`consumeMessagesForTask`）与恢复执行（`enforceRunTaskEnvelopes`）共用同一校验；不合规任务标记 `failed` 并写 `task.contract_rejected`。
- **Handoff 契约**：handoff 必须记录上游产物、下游验收条件、当前负责人与失败接管人，且负责人与消息目标一致；消费期再次校验，非法交接进入死信。
- **Mailbox 可靠性**：同 consumer 重复投递幂等；`ATOMS_MAILBOX_MAX_DELIVERIES`（默认 5）控制投递上限，超限消息进入 `dead_letter` 并写 `message.dead_letter`，`mailbox_dead_letter` 告警可见。
- **超时预算**：`timeout_ms` 作为单次 Attempt 预算，`executeTask` 用 `Promise.race` 强制截止，超时按 `transient / timeout` 进入有界重试。
- **迁移**：`task` 新增 `expected_artifacts` / `failure_takeover_key` / `timeout_ms` 三列（additive）；旧任务按确定性默认值回填，升级后可继续恢复。详见 `docs/t3-task-envelope.md`。

### D18 统一证据账本与完成门禁（T4）

- **证据账本**：新增 `evidence_record`，把 commit/diff、测试与构建输出、截图、审批和交付产物关联到 Run/Task/Attempt；每条证据记录来源等级（`agent_claim` / `platform_fact` / `independently_verified`）、采集者、时间、命令、退出码、内容摘要与幂等键，只追加、不覆盖。
- **自动采集**：任务成功时写入 Agent 完成声明（`agent_claim`）、工作区基线提交与 diff、产物验证命令/退出码/输出、产物写入结果（`platform_fact`）；审批决策写入不可变 `approval` 证据。
- **完成门禁**：只有自述、缺少验证证据、存在失败验证、审批缺失、摘要不匹配或证据冲突时，任务 `acceptance_status=blocked`，Run 不能进入 `ready`；`ATOMS_EVIDENCE_MIN_LEVEL=independently_verified` 可要求独立验证。执行状态与验收状态分离，`done` 不等于可人工验收。
- **冲突保留**：自述与平台/独立验证冲突时两侧原始记录全部保留，只标记冲突并阻断，不覆盖历史证据。
- **查询入口**：`GET /api/runs/[id]/evidence` 返回 Run → Task → Attempt 证据链、门禁、冲突与摘要校验；`POST /api/runs/[id]/evidence` 可补录外部测试/构建/截图/独立验证。`GET /api/runs/[id]` 的 detail 新增 `evidence`，Run/Task 返回 `acceptanceStatus`。
- **迁移**：`evidence_record` 表与两个 `acceptance_status` 列均为 additive；历史 Run 保持 `pending` 不批量回填，不影响现有接口。详见 `docs/t4-evidence-ledger.md`。

### D19 风险分级、超时升级与补偿工作流（T5）

- **风险分级**：`lib/risk.ts` 依据持久化事实计算 `low/medium/high/critical` 与可审计原因（需要审批、外部副作用、敏感数据、高/临界 token 预算、未知失败接管人、跨租户、关键产物缺失、长执行预算）。等级与原因写入 `task/run.risk_level`、`risk_reasons_json`，同一输入可复现。
- **执行门禁**：`high/critical` 任务在创建 Attempt 前必须有通过的审批；该判断不读取任何“跳过审批”的环境变量。完成门禁对高风险任务额外要求审批证据、关键产物证据，`critical` 默认要求 `independently_verified` 证据（`ATOMS_RISK_REQUIRE_INDEPENDENT_HIGH=1` 可把 `high` 也提升到独立验证）。
- **超时升级链**：重试耗尽 / 租约丢失耗尽后写 `run_escalation`：`retry_exhausted → takeover → human_decision → terminal`。高风险任务进入 `waiting_input` 等待人工决策，低风险默认直接终态；每一步都写 `run_event`（task/attempt/correlation），重启恢复扫描后仍能还原。
- **审批状态机**：`run_decision` 扩展为 `pending → approved | rejected | expired | escalated`，记录 `risk_level`、`deadline_at`、`decided_by`、`decided_basis` 与升级关联；超时按 `ATOMS_APPROVAL_TIMEOUT_ACTION`（默认 `reject`，可设 `escalate`）自动拒绝或转升级。决策结果继续写入 T4 `approval` 证据。
- **补偿状态机**：`compensation_action` 扩展 `pending / running / succeeded / failed / unknown`，带 `attempts/max_attempts/next_attempt_at/lease_until/unknown_reason`。失败按有界退避重试；达到上限保留 `failed`；外部结果未知保留 `unknown` 且不自动重试；执行器中断由恢复扫描标记 `unknown`。`POST /api/runs/[id]/compensations/[compensationId]` 支持人工 `retry` / `abandon`。失败、取消与重规划统一走该账本。
- **查询与指标**：`GET /api/runs/[id]/governance` 返回风险、升级、审批状态机、补偿与完成门禁；Run detail 新增 `riskLevel`/`escalations`。`/api/runtime/metrics` 与 Prometheus 新增风险、升级、审批、补偿维度及对应告警。
- **迁移/回滚**：T5 为 additive（`run_escalation` 表 + 若干列）；旧库启动自动补齐；删除新表/列后核心读取仍可用。详见 `docs/t5-governance.md`。

### D20 会话输出格式化（Markdown / Shell）

- 会话中的 Agent 输出、实时执行区与 Macro 汇总统一走增强后的 Markdown 渲染：新增围栏代码块（支持 Shell/Bash、Markdown、JSON、TypeScript、Python、SQL 等语言标签与横向滚动）、代码复制按钮、链接、斜体、删除线、表格、分割线及一至四级标题。
- 流式输出中尚未闭合的代码围栏按代码块渲染，避免半截围栏短暂显示为纯文本；代码块内的 Markdown 保持原样，不参与行内解析。
- 链接只渲染 `http` / `https` / `mailto`，其他协议按纯文本展示；代码复制复用现有 Clipboard 回退逻辑并给出 Toast 反馈。

### D11 上下文装配与审计（阶段 1）

- 新增统一上下文装配器 `lib/context.ts`：附件与显式引用统一成带版本、来源 id、原始/实际字符数、截断标记的 sections。
- 预算默认 **12,000 字符**（`ATOMS_CONTEXT_BUDGET_CHARS` 可覆盖，2,000–50,000）；按优先级分配保底额度：引用回复 1,000、显式引用 3,000、附件 3,000、历史 4,000、历史摘要使用剩余额度，未用额度顺延。显式引用优先于附件，不再被大附件挤掉。
- 移除 Worker prompt 与离线生成器中的 1500 字二次硬截断；上下文只由装配器截断一次，并生成结构化 warning（`section_truncated`、`context_budget_exceeded`、`attachment_truncated`、`ref_empty`、`ref_limit_exceeded` 等）。
- 每次 Run 持久化 `run_context` 快照（版本、预算、使用量、sections、warnings、触发消息 id）；新增 `context.ready` / `context.warning` 事件。
- Run 详情 API 返回 `context` 审计视图；任务页顶部新增「上下文」折叠面板，展示预算使用、各段字符数、截断状态与 warnings。旧 Run 无快照时明确标注。
- 数据表 `run_context` 为 additive；旧库启动自动创建，旧 Run 返回 `context: null`，不影响现有接口。
- 阶段 1 仍只装配附件与显式引用；历史、引用回复、摘要、消息级引用等留给后续阶段。`ContextBuildOptions` 已预留 budget/priority/minimums 与未来 section 类型，便于手动优先级和快照语义扩展。

**阶段 2（已实现）**

- **同会话历史**：按当前用户消息之前的最近 20 条、每条最多 800 字装配，默认不注入 Agent 思考摘要；生成 `history_limit_exceeded` / `history_truncated` 结构化警告。
- **引用回复**：有 `reply_to_message_id` 时把原消息作为 `quote` 段优先注入；与历史按消息 id 去重并生成 `history_deduped`；目标不存在时 `quote_missing`。
- **统一消费**：Macro 规划、直接回答、汇总、Worker 与 Worker 离线 fallback 都使用同一 `ContextBundle`；规划/直答/汇总 prompt 增加“已装配上下文”段落。离线规则驱动的规划/汇总/通用直答仍不解读上下文内容（已知限制），日期时间直答保持确定性。
- 历史与引用都受同一个 12,000 字符预算和分段保底约束，快照/审计/警告机制沿用阶段 1。

**阶段 3（已实现）**

- `run.trigger_message_id` 可空；正常发送写入用户消息 id，重试复制原值；旧 Run 无该列时按 `message.run_id` 回退并产生 `legacy_trigger_fallback` 信息。
- `buildContext` 优先按 `trigger_message_id` 查找触发消息，找不到再回退 `message.run_id`；触发消息缺失产生 `trigger_message_missing`。
- 重试优先复用原 Run 的 `run_context` 快照（`context.ready.reusedFrom` 可见）；原 Run 无快照时按复制后的触发消息重建并保存新快照。
- 定时任务没有触发消息，上下文为空并产生明确的 `scheduled_run_no_context` warning。
- 表 `run.trigger_message_id` 为 additive 列，不要求批量回填；旧数据在读取时回退。

**阶段 4（已实现）**

- 新增 `message_context_snapshot`：发送成功后在 `startRunForConversation` 中固化引用、附件、引用回复与历史，写入发送时快照；后续引用源变化不会影响该消息。
- 上下文来源优先级：发送时快照 → 重试原 Run 快照 → 实时重建。`run_context.source` 与 API 视图返回 `message_snapshot` / `run_snapshot` / `live` / `legacy`；旧消息无快照时实时重建并明确标记。
- 新增审计 API：`GET /api/runs/[id]/context`、`GET /api/messages/[id]/context`（旧消息返回 `snapshot:false` + `source:live`），视图包含完整 `text`、各段字符数与 warnings。
- 任务页上下文面板展示来源与「完整上下文」，支持超预算时的全文查看。
- 新增 `POST /api/context/preview`：发送前预览完整上下文；Composer 增加「上下文预览」弹窗，可查看全文、调整各段优先级并随发送提交 `context_priority`；优先级写入发送时快照的 policy。发送/重试均优先使用该快照。
- 发送时快照为 additive 表；旧消息/旧 Run 不批量回填。

**阶段 5（已实现，默认关闭）**

- 新增 `conversation_summary`：以 `through_message_id` / `through_rowid` 指向已摘要的最后一条消息，保存摘要正文、压缩条数、模型与时间；消息原文不删除。
- 历史超过最近 20 条时，上下文构建只读取**有效**摘要：摘要指针必须覆盖被舍弃的较早消息；有效时用「历史摘要」段替代这些旧消息，并保留最近 20 条历史。
- 新消息使摘要指针落后于最近窗口起点后视为过期：不注入旧摘要，回退为截断并产生 `summary_stale` + `summary_failed` warning。
- 摘要生成由 Run 终态后异步触发，单个会话同一时间只生成一个；Run 启动只读已有结果，生成超时/失败不阻塞 Run，下一个 Run 明确回退为截断并产生 `summary_failed`。
- 任务页上下文面板显示「已压缩 N 条」与可展开的摘要元数据（指针、模型、生成时间、估算字符）。
- 整项能力由 `ATOMS_CONTEXT_SUMMARY=1` 开启，默认关闭；关闭时保持原有截断行为。

**阶段 6（已实现，传递引用默认关闭）**

- 新增 `message_context_ref_message`：消息可选择具体消息作为上下文（最多 10 条，每条 500 字），与会话级引用并存。
- 消息动作新增「加入上下文」，Composer 显示消息引用 chip；发送/预览携带 `context_ref_message_ids`，已在发送消息中显示引用消息 chip。
- 去重覆盖消息引用之间、引用回复、会话级引用与近期历史：被显式引用的消息不再重复进入历史/会话级引用。
- 传递引用由 `ATOMS_CONTEXT_TRANSITIVE_REFS=1` 显式开启（默认关闭），最多展开 1 层：展开被引用消息的 `reply_to_message_id` 与其自身消息引用；去重、环检测、最多 20 条展开、超出产生结构化 warnings（`ref_cycle_dropped`、`ref_message_limit_exceeded`、`ref_transitive_expanded` 等）。
- 消息引用段包含 `selectedCount` / `expandedCount` / `transitive` / 消息 id 元数据；发送时/运行快照固化展开结果，Run/重试与审计 API 一致。
- 任务页上下文面板新增「消息引用」段与「段元数据」；历史仍不注入 Agent 思考，预算继续按字符计算。

### D10 引用回复、消息复制与直接回答

- 每条消息提供「引用回复」与「复制」操作：引用发送时持久化 `reply_to_message_id`，消息列表展示引用块，API 返回 `replyTo` 供追溯；只允许引用同一会话内的消息。
- 复制使用 Clipboard API，失败时回退 `execCommand`，复制完整消息正文（Markdown 原文），不受引用预览截断影响。
- 日期/时间问题（今天几号、现在几点、星期几等）以及不含 coding 关键词的短问句/问候由 Macro 直接回答，不创建任务；Macro 回答提示包含当前本地时间，无 LLM 时也有确定性日期/时间兜底。
- coding 请求仍走 Macro 动态规划与分工流程；引用、复制不改变 Agent 执行链路。

## 验收与验证

- `npm test`：43 个文件 / **381 个测试通过**。
- `npm run typecheck`：0；`npm run build`：0，无警告。
- `npm run smoke`（真实服务）：项目→任务→Run→6 个产出→README→定时任务立即执行，全部通过。
- T2 隔离与配额（`tests/t2-isolation.test.ts`）：两个 Agent 修改同一文件互不覆盖；工作区可追溯到基线提交/Task/Attempt/负责人；测试未通过不能合并；重试与定时任务在配额耗尽时统一拒绝；定时任务路径同样执行策略门禁；恢复扫描不新增 Run。详见 `docs/t2-execution-isolation.md`。
- T3 任务信封与 Handoff（`tests/t3-envelope.test.ts`）：缺验收条件/失败接管人/预期产物的计划零写入；领取与恢复入口拒绝不合规任务；非法 handoff 进入死信；重复投递幂等；超过投递上限进入死信并触发告警；重启后 Task/Attempt/mailbox/死信可恢复；超时预算强制截止；旧任务回填后可继续恢复。详见 `docs/t3-task-envelope.md`。
- T4 证据账本与完成门禁（`tests/t4-evidence.test.ts`）：只有 Agent 自述时任务/Run 门禁 blocked；平台事实+审批+独立验证通过并可从 Run 追到 Task/Attempt/证据；冲突证据全部保留并阻断；提高来源等级后缺少独立验证被拒；重启后证据与摘要可校验、篡改触发 `evidence_digest_mismatch`；真实执行自动产生 claim/commit/diff/test_output 证据；证据 GET/POST API 可用。详见 `docs/t4-evidence-ledger.md`。
- T5 治理闭环（`tests/t5-governance.test.ts`）：风险分级可复现并聚合到 Run；高风险无审批不能进入执行（不依赖环境变量）；高风险/临界完成门禁要求审批、产物与独立验证；重试耗尽与租约丢失进入升级链，高风险等待人工、低风险终态；重启后升级等待不丢失；审批超时自动拒绝/升级可配置；补偿有界重试、unknown 保留、崩溃恢复与人工重试/放弃；治理 API 与风险/升级/补偿指标可用；旧库 additive 升级与删表/删列回滚演练通过。详见 `docs/t5-governance.md`。
- `npm run visual:check`：7 个视图（首页/项目/任务/定时任务 × 1440/375）哈希一致。
- 真实运行 E2E（Chrome 无头 + Next 生产构建）：
  - D1/D2：项目创建、改名、重绑、目录异常横幅与恢复、删除留存。
  - D3：发送 → 计划卡/流式输出 → 完成；停止 → cancelled；`[fail:michael]` → failed + 重试；消息分页。
  - D4：6 个产出文件 + README 落盘，抽屉显示 6 项全部成功，消息卡状态行。
  - D5：附件 + 上下文注入出现在角色「参考资料」；定时任务 UI 创建、立即执行 succeeded；把 `next_run_at` 置为过去后 5s 内单次触发并推进下次时间。
  - D7：未登录访问 `/` 重定向 `/login`、未登录 API 返回 401、正确/错误口令返回 200/401；OpenAI-compatible 假服务（`/chat/completions` SSE，含 `reasoning_content`）下 Worker 与 Macro 正文、`agent.thinking` 事件与 `message.thinking_md` 均正常；无项目的聊天出现在侧栏「聊天」菜单。
  - 设置页 E2E（假网关）：在 `/settings` 填写并保存 Base URL / API Key / 模型 / Max Tokens → 页面「测试连通性」返回成功与延迟 → Run 立即使用页面配置（正文含 `model=fake-model`，思考落库）→ 清除页面配置后回退环境变量；读取与测试接口均未回显完整密钥。
  - D8 动态规划 E2E（真实网关，三个差异明显的需求）：
    - 公告文案校对 → 2 项任务，Mark 校对 + Max 复核（后者依赖前者）。
    - 登录页错误态/移动端/无障碍 → 2 项任务，Mark 需求与验收 + Max 核对表。
    - 支付失败日志分析/修复/回归 → 3 项任务，Martin 根因 → Michael 修复方案 → Max 回归计划，按依赖串行执行。
    - 三次均为 `planSource=llm`，计划字段完整、依赖顺序有效，实际执行的 Agent 与 Macro 分配一致；任务数量与分配随需求变化。
- D11 上下文阶段 1 验证：
  - 附件 + 显式引用：Run 详情 `context` 返回 12,000 预算、sections 与原/实际字符数；引用不被大附件挤占。
  - 超过预算产生 `section_truncated` / `context_budget_exceeded`，任务页上下文面板展示警告。
  - Worker prompt 收到超过 1500 字的参考资料（尾标记可验证），不再二次硬截断。
  - 旧 Run 无快照时 API 返回 `context: null`，页面显示旧数据提示。
  - 阶段 2 假网关：规划、Worker、汇总 prompt 均含历史与引用标记，Agent 思考未进入 prompt；任务页审计显示「引用回复 / 会话历史」。
  - 阶段 2 真实网关：引用上一轮 Mark 回答并补充登录页验收标准，Run 转为 3 个规划任务（`planSource=llm`）；上下文含 quote + history，产生 `history_deduped` / `history_truncated` 警告。
  - 离线 Worker fallback 输出包含统一上下文中的历史与引用标记。
  - 阶段 3 假网关：正常 Run 写入 trigger_message_id；重试复制并复用原快照（引用源新增内容不被重新读取，`context.ready.reusedFrom` 正确）；原快照缺失时重建；定时任务为空上下文并带 `scheduled_run_no_context`。
  - 阶段 3 真实网关：带附件 Run 重试后 trigger_message_id 与上下文快照（sections/used）完全一致。
  - 旧 Run 无 trigger_message_id 时按 run_id 回退并产生 `legacy_trigger_fallback`。
  - 阶段 4 假网关：发送前预览（手动优先级 attachments→refs→quote→history）→ 发送时固定快照；发送后引用源新增内容不进入 Run/重试上下文；消息/ Run 审计 API 返回 `send_snapshot`/`message_snapshot` 与一致全文；删除快照后审计标记 `live`；超预算预览返回截断警告与完整可读文本。
  - 阶段 4 真实网关：带附件 + 引用的真实 Run 使用 `message_snapshot`，引用源后续变化未泄漏；重试快照一致；消息审计全文与 Run 一致。
  - Composer「上下文预览」显示完整文本，调整优先级后发送 body 携带 `context_priority`。
  - 阶段 5 假网关：长会话首次 Run 在摘要未生成时产生 `summary_failed` + `history_limit_exceeded`；Run 后异步生成摘要；下一次 Run 使用摘要 + 最近历史，审计显示「已压缩 8 条」及摘要元数据；消息原文保留。
  - 阶段 5 真实网关：25 条历史 + 详细摘要由真实模型异步生成（8 条较早消息），下一次 Run 使用 `message_snapshot` 与摘要段，压缩条数/摘要文本一致。
  - 默认关闭单测：未设置 `ATOMS_CONTEXT_SUMMARY` 时不生成/不使用摘要，仅保留截断警告。
  - 阶段 6 假网关：选中消息 + 会话引用；传递引用开启时仅展开 1 层（父消息进入，祖父消息不进入）；消息引用元数据固化到发送/运行快照，消息审计与重试一致；任务页显示「消息引用」与段元数据。
  - 阶段 6 真实网关：真实模型 Run 使用 `message_snapshot`，消息引用展开 1 层（selectedCount=1、expandedCount=1），审计 API 与快照一致。
  - 默认关闭：未设置 `ATOMS_CONTEXT_TRANSITIVE_REFS` 时不展开传递引用；环/重复/超限单测覆盖。
- D10 真实运行验证：
  - `今天几号` / `现在几点`：Macro 直接回答（2026年12月10日、16:10 GMT+8），Run 无任务，`plan_source=direct`。
  - 引用回复：对 Macro 消息引用后回复，API 返回 `replyTo` 且与会话内原消息一致；页面显示引用块。
  - 消息复制：复制完整正文，页面出现「已复制消息」提示，剪贴板内容可读回。
  - `给登录页加一个时间选择器` 仍生成 4 个规划任务（`plan_source=llm`），证明 coding 请求继续走规划流程。
- 截图随 issue 评论交付。

## 目录

```text
app/                 页面与 REST/SSE 路由
components/          侧栏、Header、输入区、消息流、执行面板、抽屉、弹窗
lib/                 领域：projects、folders、conversations、runs、artifacts、attachments、schedules、workspaces、runtime
tests/               Vitest（领域/API/组件）
scripts/             seed / reset / smoke / pressure bench
docs/                编排基线、阶段 4 运营说明、T2 执行隔离、T3 任务信封、T4 证据账本、T5 治理说明
data/                SQLite 与上传文件（gitignore）
demo-workspace/      演示项目文件夹（gitignore）
```

## 偏差与剩余项

- **T2 执行隔离**：工作区是“等价隔离工作区”（独立目录 + 基线提交 + 生命周期 + 显式合并），不是每次 Attempt 一个 git worktree；目录默认在系统临时目录，生产需设 `ATOMS_WORKSPACE_ROOT`。工作区“测试”步骤默认是产物内容校验（非空、≤2MB），不代表每个任务都跑全量测试。详见 `docs/t2-execution-isolation.md`。
- **T3 任务信封**：失败接管人目前只写 `task.takeover_required` 审计事件，不自动派发接管任务；超时只约束 Agent 调用本身；`ATOMS_MAILBOX_MAX_DELIVERIES` 未接入页面配置。旧任务回填使用确定性默认值，无法还原真实接管责任。详见 `docs/t3-task-envelope.md`。
- **T4 证据账本**：独立验证依赖调用方声明采集者身份（单账号登录下无法强制权限隔离）；自动采集覆盖工作区产物流程，外部测试/构建/截图需经 API 补录；证据内容上限 32K 字符；历史 Run 不回填，升级前交付需显式补录。详见 `docs/t4-evidence-ledger.md`。
- **T5 治理**：风险规则基于持久化字段与项目租户，跨租户判定依赖 `run.tenant_id` 与 `project.tenant_id` 一致；高风险审批目前仍为单级人工决策，升级只记录并等待人工，不自动创建接管任务；补偿内置仅处理产物标记 `skipped`，外部副作用需注入 executor，`unknown` 不会自动重试；审批/升级超时依赖调度恢复扫描收敛，默认超时 30 分钟。详见 `docs/t5-governance.md`。
- **编排阶段 4**：计划版本/重规划、审批门禁、租户配额与成本、补偿、Prometheus 与 W3C trace 已落地；重规划为显式触发（未内建自动重规划），审批为单级人工决策，成本按字符估算，租户隔离目前覆盖 Run 与用量维度（登录仍为单账号）。Prometheus 为抓取端点、未内置 OTLP exporter。生产化人工事项见 `docs/phase4-operations.md`。
- **恢复边界**：Checkpoint 仍落在任务边界，任务执行中途退出会按租约把 Attempt 记为 `lost` 并重试整项任务，不承诺工具级断点续跑；非幂等外部副作用需按 `side_effect_log` 人工确认。
- **Agent 引擎**：通过 `lib/llm/` 接入 OpenAI-compatible Chat Completions；Macro 由 LLM 动态拆解并按需求分配任务。未配置 `ATOMS_LLM_API_KEY` / `ATOMS_LLM_BASE_URL` 或规划失败时，降级到 `lib/agents.ts` 的离线规则并在计划中明确标注；离线规则按固定角色顺序拆解，仅用于演示兜底。
- **动态规划**：依赖按拓扑序串行执行；空计划、未知 Agent、重复任务、未知依赖和依赖成环会触发一次重试，仍失败则降级并给出原因。显式 `@Agent` 和短问答不走 LLM 规划。
- **直接回答**：日期/时间与不含 coding 关键词的短问句由 Macro 直接回答；分类基于关键词/句式启发式，混合了 coding 与闲聊的请求会保守地走规划流程。
- **思考过程**：仅在响应包含 `reasoning_content` / `reasoning` / `thinking` 字段时展示，否则留空；回退到离线输出时没有思考内容。
- **登录**：Demo 级单账号登录，不包含用户注册、找回密码、角色权限或多用户隔离。
- **失败注入**：演示 token `[fail:<agent>]` 会从用户消息中隐藏，仅用于验证失败传播/重试。
- **定时任务**：`cron` 频率可保存但不自动排期；跨实例/补跑不在范围。
- **D6 未完成**：移动端侧栏抽屉、定时任务表格转卡片、菜单方向键、自动截图回归；当前 <768 为 64px 图标栏、表格横向滚动。
- **产出**：未实现导出打包与产物内容预览（详情 API 已存在）；启动时未清理超 1h 的 `.tmp-*`（原子写已保证不产生半截文件）。
- 文件夹错误码沿用方案 §5.2 命名；重绑会清理旧目录中属于本项目的 `.atoms-project.json`。
