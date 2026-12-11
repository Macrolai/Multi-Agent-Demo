# T5 风险分级、超时升级、审批状态机与补偿工作流

本阶段在 T4 证据账本与完成门禁之上补齐生产治理闭环。所有数据均为 additive：
新增 `run_escalation` 表与若干列，旧库启动自动补齐；删除新表/列后核心读取仍可用。

## 1. 风险分级

实现：`lib/risk.ts`。风险只由持久化事实推导，同一输入每次得到相同的等级与原因。

### 判定规则

| 原因码 | 触发条件 | 权重 | 单独等级 |
| --- | --- | ---: | --- |
| `requires_approval` | `task.requires_approval = 1` | 4 | high |
| `external_side_effects` | `task.external_side_effects = 1` | 4 | high |
| `sensitive_data` | `task.sensitive_data = 1` | 4 | high |
| `critical_token_budget` | `task.token_budget >= 200000` | 6 | critical |
| `high_token_budget` | `task.token_budget >= 50000` | 3 | medium |
| `unknown_takeover` | `failure_takeover_key` 不在 `macro/mark/michael/martin/max` | 6 | critical |
| `cross_tenant_data` | `run.tenant_id != project.tenant_id` | 6 | critical |
| `missing_expected_artifacts` | `expected_artifacts` 为空 | 2 | medium |
| `long_running_budget` | `timeout_ms > 30min` | 2 | medium |

分数 → 等级：`< 2` low，`< 4` medium，`< 6` high，`>= 6` critical。

持久化字段：`task.risk_level`、`task.risk_reasons_json`、`task.risk_scored_at`；
Run 级字段按任务最高等级与跨租户信号聚合。等级/原因变化时写 `risk.scored` /
`run.risk_scored` 事件。

### 执行门禁

`high`/`critical` 任务在创建 Attempt 前必须有通过的审批。该判断位于
`lib/runs.ts#executeTask`，不读取任何“跳过审批”的环境变量，因此无法被配置旁路。
审批拒绝后任务以 `error_class=policy` 失败。

### 完成门禁

`lib/evidence.ts#evaluateTaskCompletionGate` 在 T4 规则之上：

- `high`/`critical` 必须存在通过的 `approval` 证据（`risk_approval_missing`）；
- `high`/`critical` 声明的关键产物必须有通过的 `artifact` 证据（`risk_artifact_missing`）；
- `critical` 默认要求 `independently_verified` 证据；`high` 可通过
  `ATOMS_RISK_REQUIRE_INDEPENDENT_HIGH=1` 提升；
- 原有 `ATOMS_EVIDENCE_MIN_LEVEL` 仍作为下限，风险要求只能提高、不能降低。

## 2. 超时升级链

实现：`lib/escalation.ts`，持久化表 `run_escalation`。

```text
重试耗尽 / 租约丢失耗尽
        │
        ▼
retry_exhausted  ──► takeover（记录失败接管人）
        │
        ├── 低风险/未开启人工决策 ──► terminal
        │
        └── 高风险 / ATOMS_ESCALATION_HUMAN_DECISION=1
                    │
                    ▼
              human_decision（Run=waiting_input，任务回到 todo）
                    │
          ┌─────────┴──────────┐
       批准续跑              拒绝 / 超时
          │                    │
          ▼                    ▼
       resolved            terminal（policy 失败）
```

- 每一步写 `escalation.created/takeover/waiting_input/resolved/terminal` 事件，携带
  `task_id`、`attempt_id`、`correlation_id`。
- 批准后为新 Attempt 增加 `max_attempts` 预算，避免重试耗尽后无法续跑。
- 升级决策超时（`ATOMS_ESCALATION_TIMEOUT_MS`，默认 30 分钟）由恢复扫描
  `expireEscalations` 收敛为终态，任务以 `escalation_timeout`（policy）失败。
- 重启后 `hasPendingEscalation` 阻止重新领取任务，Run 保持 `waiting_input`。

## 3. 审批状态机

`run_decision` 状态：`pending → approved | rejected | expired | escalated`。

新增列：`risk_level`、`deadline_at`、`decided_basis`、`escalation_id`。

- `requestApproval` 生成 deadline（`ATOMS_APPROVAL_TIMEOUT_MS`，默认 30 分钟；`0` 关闭）；
- 超时策略 `ATOMS_APPROVAL_TIMEOUT_ACTION`：
  - `reject`（默认）：决策 `expired`，任务 `approval_expired`（policy）失败，Run 失败；
  - `escalate`：决策 `escalated`，转入升级链等待人工；
- 每个决策结果（含 expired/escalated）都写入 T4 `approval` 证据，
  `evidence_key = decision:<id>`，原始决策行不可变。

## 4. 补偿工作流

实现：`lib/compensation.ts`，表 `compensation_action`。

```text
pending → running → succeeded
                 ├── failed（重试耗尽，保留现场）
                 └── unknown（外部副作用结果未知，不自动重试）
```

新增列：`attempts`、`max_attempts`、`next_attempt_at`、`lease_until`、`unknown_reason`。

- 失败重试采用有界指数退避（250ms 起，封顶 4s）；
- 达到上限写 `compensation.failed` 并告警，可人工处置；
- executor 抛 `CompensationUnknownError` 或返回 `{ unknown: true }` 时保留 `unknown`，
  写 `compensation.unknown`，不再自动重试；
- 执行器在运行中崩溃时，恢复扫描 `recoverStaleCompensations` 将过期 running 动作
  标记 `unknown`（`executor_lost`）；
- 失败、取消与重规划统一调用 `enqueueRunCompensations`；内置 `artifact_cleanup` 只标记
  `skipped`、不删除文件，外部副作用通过注入 executor 实现；
- 人工入口：`POST /api/runs/[id]/compensations/[compensationId]`
  `{ "action": "retry" | "abandon", "note": "..." }`。

## 5. 查询与指标

### `GET /api/runs/[id]/governance`

返回：

```json
{
  "data": {
    "runId": "...",
    "runStatus": "waiting_input",
    "risk": { "run": { "level": "high", "reasons": [] }, "tasks": [] },
    "escalations": [],
    "approvals": { "decisions": [], "counts": {} },
    "compensations": [],
    "evidence": { "total": 0, "bySourceLevel": {}, "byKind": {} },
    "gate": { "acceptanceStatus": "pending", "riskLevel": "high", "tasks": [] }
  }
}
```

`GET /api/runs/[id]` 的 detail 同步新增 `riskLevel`、`riskReasons`、`escalations`。

### 指标与告警

`/api/runtime/metrics` 与 Prometheus 新增：

- `governance.risk`、`runsAtRisk`；
- `governance.escalations`（open/waiting_input/resolved/terminal）；
- `governance.approvals`（pending/approved/rejected/expired/escalated）；
- `governance.compensations`（pending/running/succeeded/failed/unknown/skipped）。

告警码：`high_risk_tasks`、`escalation_waiting_input`、`escalation_terminal`、
`compensation_unknown`（critical）、`compensation_failed`、`approval_timeout`。

## 6. 迁移与回滚

新增表：`run_escalation`。
新增列：

- `run`：`risk_level`、`risk_reasons_json`、`risk_scored_at`；
- `task`：`external_side_effects`、`sensitive_data`、`token_budget`、`risk_level`、
  `risk_reasons_json`、`risk_scored_at`；
- `run_decision`：`risk_level`、`deadline_at`、`decided_basis`、`escalation_id`；
- `compensation_action`：`attempts`、`max_attempts`、`next_attempt_at`、`lease_until`、
  `unknown_reason`。

全部通过 `ensureColumn` 增量添加，旧库启动自动升级；历史任务默认 `low`，不批量回填。
回滚时删除上述表/列即可，`getRun`/`getRunDetail` 对缺失列使用确定性默认值。

## 7. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ATOMS_APPROVAL_TIMEOUT_MS` | `1800000` | 审批超时；`0` 关闭 |
| `ATOMS_APPROVAL_TIMEOUT_ACTION` | `reject` | `reject` 或 `escalate` |
| `ATOMS_ESCALATION_TIMEOUT_MS` | `1800000` | 人工升级决策超时 |
| `ATOMS_ESCALATION_HUMAN_DECISION` | 未设置 | 低风险任务也进入人工决策（`1`/`true`/`always`） |
| `ATOMS_RISK_REQUIRE_INDEPENDENT_HIGH` | 未设置 | `high` 也要求独立验证 |
| `ATOMS_COMPENSATION_MAX_ATTEMPTS` | `3` | 补偿默认重试上限 |

风险等级本身不读取环境变量；环境变量只影响审批/证据策略，且不能降低 T4 门禁或
绕过高风险审批。

## 8. 已知限制

- 高风险审批仍为单级人工决策，升级记录不会自动创建接管任务；
- 外部副作用补偿需要注入 executor，内置只处理产物标记 `skipped`；
- 审批/升级超时依赖调度器恢复扫描（默认 30s tick）收敛；
- 风险规则基于当前字段，若需要业务自定义权重需引入策略配置与版本审计。
