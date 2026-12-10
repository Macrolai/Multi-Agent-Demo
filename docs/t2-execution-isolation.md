# T2：执行隔离、配额入口一致性与基线清理

> 范围：为每个 Task/Attempt 建立隔离执行工作区，统一所有创建 Run 入口的配额检查，
> 记录分支/提交处置结论，并给出测试与可重复验证方式。
> 本文只描述本仓库内的实现与已执行验证；不构成人工验收结论。

## 1. 结论

- **隔离工作区**：已为每次 Attempt 建立独立目录与 `task_workspace` 记录，包含基线提交、
  负责人、Task/Attempt、创建时间与生命周期（`active → committed → under_review → merged|discarded`）。
- **完成流程**：任务产出先在 Attempt 工作区暂存，再按“产出提交 → 生成 diff → 执行测试 →
  审查 → 合并或丢弃”推进；合并是唯一的显式落盘步骤。
- **配额入口**：`createRun` 现在统一执行租户并发/预算检查；正常发送、重试、定时任务三条
  创建 Run 的路径不再存在旁路。恢复路径只接管已有 Run，不创建新 Run。
- **提交处置**：3 个本地提交（`b51c91a`、`b6d3b96`、`438f01a`）的处置记录见第 5 节；
  不推送、不改写历史。
- **结论**：T2 范围内具备进入 T3 的技术条件；仍需人工验收与独立的真实网关/多实例验证。

## 2. 隔离执行工作区

实现：`lib/workspaces.ts`，数据表 `task_workspace`（additive）。

| 字段 | 作用 |
| --- | --- |
| `run_id` / `task_id` / `attempt_id` | 追溯 Run → Task → Attempt |
| `owner` | 负责人（Agent key） |
| `baseline_commit` | 创建时 `git rev-parse HEAD`；无 Git 环境记为 `unversioned` |
| `root_path` | 本次 Attempt 唯一目录，默认 `ATOMS_WORKSPACE_ROOT` 或系统临时目录 |
| `status` | `active` / `committed` / `under_review` / `merged` / `discarded` |
| `diff_text` | 相对空基线的统一 diff（新增文件） |
| `test_status` / `test_command` / `test_exit_code` / `test_output` | 测试步骤结果 |
| `review_decision` / `reviewer` / `review_note` | 审查结果 |
| `created_at` / `updated_at` / `released_at` | 生命周期时间 |

隔离保证：

- 目录按 `run_id/task_id/attempt_id` 分组，不同 Agent/Task/Attempt 不会写入同一目录。
- `stageWorkspaceFile` 只允许工作区内相对路径，拒绝 `..`/绝对路径越界。
- `mergeWorkspace` 只有在“已提交 + 测试通过 + 审查批准”后才允许，并以临时文件 + rename
  原子写入目标目录。
- `discardWorkspace` 只清理本工作区目录，不修改已合并产物或其它工作区。

与 git worktree 的关系：Atoms 的 Agent 产出是 Markdown 产物而非仓库源码补丁，因此采用
“等价隔离工作区”（独立目录 + 基线提交 + 生命周期 + 显式合并），而不是为每次 Attempt
创建 git worktree。两者在“互不覆盖、可追溯、显式合并”上的目标一致。

## 3. 配额与策略入口统一

| 入口 | 位置 | T2 前 | T2 后 |
| --- | --- | --- | --- |
| 正常发送 | `startRunForConversation` | 检查配额 | 保持检查（写用户消息前） |
| 重试 | `app/api/runs/[id]/retry/route.ts` → `createRun` | **绕过配额** | `createRun` 统一检查，超限返回 429 |
| 定时任务 | `lib/schedules.ts` → `createRun` | **绕过配额** | `createRun` 统一检查，超限记录失败且不留下空会话 |
| 恢复 | `sweepOrchestration` / `executeRun` | 只接管已有 Run | 保持只接管已有 Run，不创建新 Run |

- 统一错误：`RunQuotaExceededError`（`code = quota_concurrent | budget_exceeded`，`status = 429`）。
- 策略门禁（`evaluateTaskPolicy`）位于任务执行入口，正常、重试、定时、恢复都经过同一个
  `executeRun`/`executeTask`，因此策略检查天然统一；T2 新增了定时任务路径的策略测试。
- 恢复路径不创建 Run，因此不存在新的配额旁路；测试断言恢复扫描不会新增 Run。

## 4. 迁移与回滚

- `task_workspace` 为新增表，旧库启动自动创建，不改动既有表结构。
- 回滚演练：删除 `task_workspace` 后核心 Run/Task/Attempt 读取仍可用；工作区是隔离与审计
  设施，不是执行主链路的硬依赖。工作区创建失败时记录日志并降级为原有直接落盘。

## 5. 3 个本地提交与 D7–D11 混杂改动处置

基线：`main = c38d6f2`，当前分支 `feat/macr-20-orchestration-stage-2` 领先 3 个提交，
无 git remote，未推送。

| 提交 | 内容 | 混杂情况 | 处置 |
| --- | --- | --- | --- |
| `b51c91a` | 编排阶段 1+2（Attempt/租约/DAG/mailbox） | **混入 D7–D11**（登录、设置、上下文、草稿、引用回复等），112 文件 | 不现场拆分/改写历史（需 force-push，未授权）。以 `438f01a` 为后续基线；T2 及后续 diff 保持干净；如需拆分，另开授权分支用 `git format-patch`/cherry-pick 重放 |
| `b6d3b96` | 编排阶段 3（压力基线/可观测性/快照/归档） | 主要为阶段 3 改动，触及共享文件 `lib/runs.ts`、`lib/schema.ts`、`lib/attempts.ts` | 保留；范围可审查 |
| `438f01a` | 编排阶段 4（治理/配额/审批/补偿/导出） | 主要为阶段 4 改动 | 保留；作为 T2–T5 基线 SHA |

未跟踪文件仅 `.agent_context/`、`.multica-issue-description.md`、`.quick-create-description.md`
等临时文件，均未纳入提交。T2 改动不包含任何未说明的 D7–D11 代码夹带。

后续拆分方案（未执行，需另行授权）：在独立分支上以 `438f01a` 为基线，按 Agent 运行时 /
上下文 / UI 三组用 `git format-patch` + `git am` 重放，重放后逐组运行测试；当前不推送、
不 force-push。

## 6. 已执行验证（本 Agent 实际执行，可复现）

证据分级：`platform_fact` = 仓库/提交/表结构等客观事实；`agent_claim` = 本次 Agent 自述或
自执行结果（按用户条件 GO，码农-2号的验证属于 `agent_claim`，不是独立验证）。

| 命令 | 退出码 | 关键输出 | 证据级别 |
| --- | --- | --- | --- |
| `npm run typecheck` | 0 | 无类型错误 | `agent_claim` |
| `npm test` | 0 | 40 个测试文件、345 个用例全部通过（含新增 T2 用例） | `agent_claim` |
| `npm run build` | 0 | `next build` 成功，路由产物完整 | `agent_claim` |
| `npm run smoke`（本地服务、离线 LLM、临时库、并发 2、保留期 7 天） | 0 | 18 项检查全部 `ok`（Run 完成、4 任务、6 产物、README、定时任务） | `agent_claim` |
| `git show --stat b51c91a b6d3b96 438f01a` | 0 | 提交范围见第 5 节 | `platform_fact` |
| `task_workspace` 表存在性 | — | `lib/schema.ts` 新增表，测试覆盖创建/合并/丢弃 | `platform_fact` |

T2 新增测试：`tests/t2-isolation.test.ts`，覆盖：

1. 两个 Agent 修改同一相对路径时，各自工作区内容与 diff 互不覆盖；合并一个、丢弃另一个
   不影响已合并产物。
2. 工作区可追溯到基线提交、Task、Attempt、负责人与时间；测试未通过不能批准、未批准不能合并。
3. 真实 Run 中每个 Task 对应一个 `merged` 工作区，且带基线提交、Attempt、diff。
4. `createRun`（重试入口）在并发配额耗尽时抛出 `RunQuotaExceededError`。
5. 定时任务在配额耗尽时记录失败、`runId = null`，不产生幽灵 Run。
6. 定时任务路径同样执行策略门禁（拒绝时不创建 Attempt）。
7. 恢复扫描只接管已有 Run，不新增 Run。

## 7. 未覆盖 / 剩余风险

- 真实 LLM 网关端到端、浏览器视觉检查、多实例服务级并发、OTLP 导出与外部告警路由仍未验证，
  按用户要求保留为后续独立验收项。
- 工作区“测试”步骤默认是产物内容校验（非空、≤2MB）；未在每次任务中运行完整 `npm test`。
  完整测试仍由 CI/人工在合并前执行，工作区的测试状态是可插拔的审计步骤，不应被解读为
  “每个任务都跑过全量测试”。
- 合并目标仍沿用既有 artifact 唯一路径与原子写；同一 canonical 路径的并发覆盖由
  `(project_id, relative_path)` 唯一约束与串行调度保证，未实现文件级跨进程锁。
- 隔离工作区目录默认在系统临时目录；生产需通过 `ATOMS_WORKSPACE_ROOT` 指向持久卷，
  否则重启后目录可能丢失（数据库记录与 diff 仍保留）。
- 分支仍未推送；3 个提交仅存在于本地，需在获得授权后推送或归档。

## 8. 是否具备进入 T3 的条件

具备。T2 的隔离工作区、配额入口统一与提交处置均已落地并有可重复测试；T3 可以在
`438f01a` + T2 改动之上继续，但应保持 diff 干净、不触碰 `b51c91a` 混入的 D7–D11 文件。
最终验收仍由人工决定。
