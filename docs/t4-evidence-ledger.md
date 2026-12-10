# T4：统一证据账本与完成门禁

T4 在 T3 的任务信封与 handoff 契约之上，把“任务做完了”从 Agent 自述变成可追溯、
可校验的事实：代码、diff、测试/构建输出、截图、审批和交付产物都关联到
Run / Task / Attempt，并按来源等级区分 Agent 自述、平台事实与独立验证。

## 1. 数据模型

新增 `evidence_record`（additive，删除该表不影响执行主链路）：

| 列 | 说明 |
| --- | --- |
| `run_id` / `task_id` / `attempt_id` | 证据关联的三级追溯键；`task_id` 可空（Run 级证据） |
| `kind` | `claim` / `commit` / `diff` / `test_output` / `build_output` / `screenshot` / `approval` / `artifact` / `other` |
| `source_level` | `agent_claim` / `platform_fact` / `independently_verified` |
| `result` | `passed` / `failed` / `info` / `unknown` |
| `collector` | 采集者：`agent:<key>`、worker id、`human:<id>`、`verifier:<id>` 等 |
| `command` / `exit_code` | 实际执行的命令与退出码（适用时） |
| `content` / `content_digest` | 内容（最多保留 32K 字符）与对应 sha256；重启后可重算校验 |
| `uri` | 提交、diff、产物路径或决策 id 等外部引用 |
| `evidence_key` | 幂等键；同一键重放返回原记录，不新增、不覆盖 |
| `metadata_json` | 额外结构化事实（workspaceId、artifactId、验收条件等） |
| `collected_at` / `created_at` | 采集时间与入账时间 |

证据只追加。冲突的 Agent 自述、平台事实与独立验证结果各自保留原始行，任何门禁
计算都不会改写历史记录。

`run` 与 `task` 新增 `acceptance_status` 列：

- 任务：`pending`（未完成）/ `ready` / `blocked`
- Run：`pending`（未结束）/ `ready` / `blocked` / `not_required`（无任务、失败或取消）

执行状态与验收状态分离：任务即使 `done`，只要门禁不通过，就保持
`acceptance_status = blocked`，Run 也不会进入 `ready`。

## 2. 来源等级与自动采集

| 等级 | 含义 | 典型来源 |
| --- | --- | --- |
| `agent_claim` | Agent 自述 | 任务回复中的“已完成”声明（`kind=claim`） |
| `platform_fact` | 平台可复现事实 | 隔离工作区基线提交、diff、产物验证命令与退出码、产物写入（`runs/...`）、人工审批决策 |
| `independently_verified` | 独立于执行 Agent 的验证 | 外部验证者经 API 写入的测试/构建/截图证据 |

`executeTask` 成功路径自动写入：

- `claim`：Agent 的完成声明与其完整回复（`agent_claim`，永不单独满足门禁）。
- `commit`：Attempt 隔离工作区的基线提交（`platform_fact`，`info`）。
- `diff`：工作区生成的 diff（`platform_fact`，`info`）。
- `test_output`：产物验证命令（当前为 `artifact-content-validation`）的命令、退出码与输出。
- `artifact`：交付产物写入结果与路径（仅为项目上下文存在时）。

`decideRun` 在审批/拒绝时写入 `approval` 证据（`platform_fact`，采集者为
`human:<decidedBy>`）。

## 3. 完成门禁规则

`evaluateTaskCompletionGate` 对每个已完成任务检查：

1. **不是只靠自述**：账本中必须存在非 `agent_claim` 的证据；只有自述返回
   `claim_only`。
2. **达到最低来源等级**：默认 `ATOMS_EVIDENCE_MIN_LEVEL=platform_fact`；设为
   `independently_verified` 时，必须至少有一条独立验证且结果不是 failed 的
   验证类证据。验证类证据为 `commit` / `diff` / `test_output` / `build_output` /
   `screenshot` / `artifact`；审批是执行前门禁，不算产出验证。
3. **无失败验证**：任一验证类证据 `result=failed` 返回 `verification_failed`。
4. **审批证据**：任务 `requires_approval` 时必须存在 `kind=approval` 且通过的记录。
5. **摘要可校验**：任何证据内容与 `content_digest` 不一致返回
   `evidence_digest_mismatch`。
6. **冲突保留并阻断**：同一种验证证据同时出现 passed/failed，或 Agent 声称完成
   但存在失败的平台/独立验证时返回 `evidence_conflict`；原始记录全部保留。

Run 级门禁汇总所有已完成任务：任一任务 blocked → Run `acceptance_status=blocked`；
全部 ready → `ready`；无任务、失败或取消 → `not_required`。状态变化写入
`task.acceptance_blocked/ready` 与 `run.acceptance_blocked/ready` 审计事件
（带 task/attempt/correlation 关联）。

## 4. 查询与管理入口

- `GET /api/runs/:id/evidence`：按 Run → Task → Attempt 返回证据链、每个任务的
  门禁结果、冲突与 `digestValid` 校验结果。
- `POST /api/runs/:id/evidence`：记录外部事实（测试/构建/截图/独立验证），
  可带 `evidence_key` 幂等重放；记录后重新计算任务与 Run 门禁。
- `GET /api/runs/:id` 的 detail 新增 `evidence` 数组，且 Run/Task 均返回
  `acceptanceStatus`，现有字段与 SSE 不变。

## 5. 迁移、兼容与回滚

- 新增 `evidence_record` 表与 `run.acceptance_status` / `task.acceptance_status`
  两列，全部为 additive；启动时 `ensureColumn` 自动补齐。
- 历史 Run 不批量回填：升级前已结束的 Run 保持 `pending`（未评估）；证据链 API
  会按当前账本实时计算门禁并返回，不修改历史记录。升级后新完成的 Run 正常写入门禁。
- 回滚：删除 `evidence_record` 与两列即可恢复旧行为；执行主链路、SSE 与现有
  API 不依赖该表。
- 证据与 T3 门禁的关系：T4 不绕过 `validateTaskEnvelope` / `claimTaskAttempt`；
  `task.contract_rejected`、`message.dead_letter`、`task.takeover_required`
  仍作为任务层审计来源保留。

## 6. 验证

`tests/t4-evidence.test.ts`（10 项）覆盖：

- 只有 Agent 自述（“已完成”）时任务/Run 门禁 blocked 并写审计事件。
- 平台事实 + 审批 + 独立验证通过，证据链可从 Run 追到 Task、Attempt 与每条证据，
  `digestValid` 为 true。
- 自述通过但独立验证失败时保留全部三条记录，冲突与失败同时阻断。
- `ATOMS_EVIDENCE_MIN_LEVEL=independently_verified` 时缺少独立验证被阻断，
  补充后通过。
- 关闭并重开数据库后证据关联与摘要仍可校验；篡改内容触发 `evidence_digest_mismatch`。
- 删除 T4 表/列模拟旧库，重开后自动补齐且证据写入、门禁评估正常。
- 审批决策写入不可变 `approval` 证据，重复决策不重复入账。
- 真实执行（离线 LLM）自动产生 claim/commit/diff/test_output 证据，Run 进入
  `acceptance_status=ready`。
- 证据 API 的 GET/POST、非法枚举 400，以及跨 Run 任务证据被拒绝。

## 7. 剩余风险与进入 T5 的条件

1. `independently_verified` 目前依赖调用方声明采集者身份；单账号登录下无法强制
   验证者与执行 Agent 的权限隔离。生产化需要用户/服务身份与写入授权。
2. 自动证据只覆盖工作区产物流程；真实的外部测试、构建与截图需由 CI/验证者通过
   API 写入，尚未内置采集器。
3. 证据内容上限 32K 字符，超大输出只保留前缀与摘要；完整日志应指向外部存储。
4. 历史 Run 不做回填，升级前的交付无法自动获得证据链，只能显式补录。
5. 门禁只阻断“可人工验收”状态，不阻止任务执行完成；这是有意的执行/验收分离。

进入 T5 的技术条件：T4 测试全绿、旧库升级与重启校验通过、证据链 API 可用；
T5 的风险分级、超时升级与补偿应以本账本的 `source_level` 与
`task/run.acceptance_status` 作为判定输入，不得绕过门禁直接宣告完成。
