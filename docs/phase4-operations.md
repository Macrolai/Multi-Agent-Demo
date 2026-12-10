# 编排阶段 4：治理、配额与生产化说明

> 范围：计划版本/有界重规划、waiting_input 审批与策略门禁、多租户配额/成本、补偿、Prometheus/OTel 接入的最小实现。
> 对应代码提交：阶段 4 独立提交（当前分支）。

## 1. 验收对照

| 能力 | 实现 | 可验证结果 |
| --- | --- | --- |
| 计划版本替换 | `run_plan`、`task.plan_version`、`replacePlan` | 每次替换生成新版本；旧版本保留；已完成的 Task/Attempt/产物不变；未开始任务清理或跳过 |
| 有界重规划 | `ATOMS_MAX_PLAN_VERSIONS`、`POST /api/runs/:id/replan` | 超过版本上限返回 `plan_version_limit`；重规划后 Run 从新计划继续执行 |
| waiting_input 审批 | `run_decision`、`requestApproval`、`decideRun`、`POST /api/runs/:id/decisions/:id` | 需要审批的任务在创建 Attempt 前暂停；批准后继续；拒绝后任务以 `policy` 失败 |
| 策略门禁 | `lib/policy.ts`、`ATOMS_POLICY_DENY_AGENTS`、`ATOMS_POLICY_REQUIRE_APPROVAL` | 拒绝的任务不创建 Attempt；审批任务进入 waiting_input |
| 租户配额/成本 | `tenant`、`tenant_usage`、`run.tenant_id`、`checkTenantQuota` | 正常发送在写用户消息前返回 429；`createRun`（重试/定时任务）统一抛出 `RunQuotaExceededError`（T2 修复旁路）；终态一次性记账 |
| 数据隔离 | `project.tenant_id` → `run.tenant_id`、租户维度用量 | Run 的 tenant 来自项目；用量按租户隔离；API 返回 `tenantId` |
| 补偿工作流 | `compensation_action`、`enqueueArtifactCompensations`、`runCompensations` | 失败任务的产物登记补偿并标记 `skipped`，不删除用户文件；重复执行幂等 |
| Prometheus | `metricsToPrometheus`、`GET /api/runtime/metrics?format=prometheus` | 文本暴露 runs/tasks/attempts/mailbox/告警等指标 |
| OTel trace | `lib/tracing.ts`、`run.trace_id`、`GET /api/runtime/trace/:runId` | 接受 W3C `traceparent` 并持久化 trace_id；单 Run trace 视图可关联 Task/Attempt/事件 |

## 2. 容量与配额模型

- **执行容量**：沿用阶段 3 基线（见 `docs/orchestration-baseline.md`）。SQLite 在 1–8 个竞争 Worker 下领取 p95 ≤0.9ms；完成写 p95 约 1–42ms。默认全局并发 1，需要显式开启。
- **默认租户配额**：`max_concurrent_runs=4`（只统计 `running/waiting_input`，排队中的 Run 不占并发）、`max_plan_tasks=8`、月度预算 $10。可用 `upsertTenant` 调整或新增租户。
- **成本估算**：当前没有供应商 usage 透传，按 Run 的 Task 输出与消息正文估算 tokens（约 4 字符/token），单价读取 `ATOMS_COST_PER_1K_TOKENS`；未配置时 tokens 仍记录、成本为 0。接入真实 usage 后替换 `recordRunUsageOnce` 的估算逻辑即可。
- **预算告警**：`/api/runtime/usage` 返回 `usagePercent`；生产应在其上接阈值告警（见第 5 节人工事项）。
- **事件容量**：在线事件建议保持 <200k；`ATOMS_EVENT_RETENTION_DAYS` 开启后由调度器每 tick 归档。归档表不自动清理，需按合规要求制定冷存储策略。

## 3. 迁移与回滚

阶段 4 全部为 additive：

- 新表：`run_plan`、`run_decision`、`tenant`、`tenant_usage`、`compensation_action`。
- 新列：`run.tenant_id/plan_version/trace_id/usage_recorded`、`task.plan_version/requires_approval`、`project.tenant_id`。
- 旧库启动时 `createDatabase` 自动建表/补列，并 seed `default` 租户；既有 Run/Task/Project 默认归入 `default`。

回滚演练（自动化测试 `tests/phase4.test.ts`）：

1. 删除上述新表与新列模拟回滚；
2. 核心读取（`getRun`、`getRunDetail`、`listRunEvents`、归档）仍可用；
3. 计划/决策/补偿列表在表缺失时返回空数组，不阻塞主链路。

注意：回滚会丢失计划版本、审批记录、租户用量与补偿账本；生产回滚前应先导出这些表。**不要**通过删除 `task`/`run` 行回滚。

## 4. 测试与验证入口

- `npm test`：覆盖计划版本上限、审批批准/拒绝、策略拒绝、配额/预算、租户隔离、补偿幂等、Prometheus、traceparent、阶段 4 迁移/回滚。
- `npm run typecheck` / `npm run build` / `npm run smoke`。
- `npm run bench:pressure`：阶段 3 基线，阶段 4 未改变写路径（除新增可选表写入）。

## 5. 仍需人工决策的生产化事项

1. **身份 → 租户映射**：当前登录为单账号，`tenant_id` 来自项目；生产需要把用户/组织映射到租户，并在 API 层强制行级隔离（现在只做到 Run/用量维度）。
2. **策略归属**：`ATOMS_POLICY_DENY_AGENTS` / `ATOMS_POLICY_REQUIRE_APPROVAL` 是演示级配置；生产策略应由权限系统/管理员界面维护并审计变更。
3. **审批模型**：当前为单级、人类决策；是否需要多级审批、超时自动拒绝/升级、审批人权限，需要产品决策。
4. **成本口径**：估算 token 与真实计费可能偏差；应接入供应商 usage、定价表与租户账单，并决定预算超限是拒绝、降级还是告警。
5. **Prometheus/OTel 后端**：目前提供抓取端点与 W3C trace 传播，未内置 OTLP exporter/Collector 配置；需决定部署形态、保留期、采样率与告警路由。
6. **补偿语义**：内置补偿只把产物标记为 `skipped`，不删除文件；外部工具补偿需要定义责任人与是否可自动执行。
7. **重规划触发**：当前为显式 API/人工触发；是否允许执行器在 validation 失败后自动重规划、以及成本上限，需要产品确认。
8. **跨实例配额**：并发配额目前按数据库状态统计，跨实例共享；若迁移 PostgreSQL，应改为事务级配额/行锁。

## 6. 已知限制

- 审批只有一层，UI 只提供批准/拒绝。
- `requires_approval` 由计划生成；离线降级计划不会主动要求审批。
- 成本按字符估算，非供应商真实计费。
- trace 为 W3C context 传播与单 Run 视图，未生成完整 span 树或 OTLP 导出。
- 自动重规划未内建（显式调用），避免失败路径隐式放大 LLM 成本。
