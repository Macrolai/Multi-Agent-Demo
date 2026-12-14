# T7 权限、工具网关与真实测试闭环

本切片在 T2（隔离工作区）、T4（证据账本）、T5（风险与审批）、T6（沙箱执行）之上，
补齐“权限不能由模型自行扩大、外部能力统一经过审计网关、成功必须由真实证据判定”。

## 能力模型

策略由 `能力 × 资源范围 × 操作类型 × 审批方式 × 有效期` 组成，实现在
`lib/security/policy-engine.ts`：

| 能力 | observe | develop | autonomous |
|---|---|---|---|
| `fs.read` | allow | allow | allow |
| `artifact.read` | allow | allow | allow |
| `fs.write` | deny | allow | allow |
| `artifact.write` | deny | allow | allow |
| `command.exec` | deny | allow | allow |
| `git.commit` | deny | allow | allow |
| `network.http` | deny | deny | allow（仅出口白名单） |
| `external.deploy` | deny | deny | approval |

`custom` 预设由 `ATOMS_POLICY_CAPABILITIES` 显式声明，例如
`fs.read,fs.write,network.http:approval`。

无论预设如何，以下操作一律要求人工审批，不能被自动化放行：

- 主分支推送、合并、发布 tag；
- 生产部署；
- 删除数据或产物；
- 发送外部消息、付款；
- 授权或权限修改。

## 冻结策略快照

- Run 创建时写入 `run_policy_snapshot`（`lib/security/policy-store.ts`），并计算 sha256 摘要。
- 执行期只读取快照；之后修改环境变量或页面配置不会扩大正在运行的 Run 的权限。
- 执行开始时写入追加式审计事件 `policy.resolved`。
- 任务可在计划中声明 `required_capabilities`；未声明时按角色使用最小默认集。
  能力不足时任务直接失败（`capability.denied` / `error_class=capability`），
  需要审批时 Run 进入 `waiting_input`，不会静默降级为成功。

## Tool Gateway

`lib/tools/registry.ts` 是所有外部能力的唯一入口：

1. 按冻结快照判定 `allow / approval / deny`；
2. 需要审批时消费一次性令牌，绑定 Run、能力、目标、操作、参数摘要与策略摘要；
3. 调用前后写入 `tool.invoked` / `tool.completed` / `tool.failed`，参数先经凭据 broker 脱敏。

已注册工具：

- `lib/tools/fs.ts`：`fs.read` / `fs.write` / `fs.search`。
  路径规范化后用 `realpath` 校验，阻止 `../`、绝对路径和符号链接逃逸。
- `lib/tools/command.ts`：`command.exec`，参数以 argv 直传 `spawn`，不经 shell；
  命令白名单、cwd 越界、超时、输出上限与默认网络拒绝由 T6 沙箱强制。
- `lib/tools/http.ts`：`network.http`，只允许经过出口代理的 https 请求。

产物与 Git 能力已进入策略模型，但尚未注册独立工具（产物仍由现有 artifact 流程落库，
Git 操作仍由工作区合并流程完成）；这是下一阶段的工作。

## 受控联网

`lib/network/egress-proxy.ts` 强制：

- 仅 https；域名、端口、方法、路径前缀白名单；
- 每次请求（含每次重定向）重新解析 DNS 并校验全部地址；
- 拦截回环、私网、链路本地、云元数据（169.254.169.254）与保留地址；
- 请求固定到已校验 IP，防止 DNS 重绑定；TLS 使用默认校验；
- 限制响应大小、超时与重定向次数；
- 重定向后不重放请求体。

环境变量：

```
ATOMS_POLICY_PRESET=observe|develop|autonomous|custom
ATOMS_POLICY_CAPABILITIES=fs.read,fs.write,network.http:approval
ATOMS_EGRESS_ALLOWLIST=api.example.com,*.trusted.dev
ATOMS_EGRESS_METHODS=GET,HEAD
ATOMS_EGRESS_PORTS=443
ATOMS_EGRESS_PATH_PREFIXES=/v1
ATOMS_EGRESS_MAX_BYTES=2097152
ATOMS_EGRESS_TIMEOUT_MS=10000
ATOMS_EGRESS_MAX_REDIRECTS=3
ATOMS_APPROVAL_GRANT_TTL_MS=300000
```

## 凭据

`lib/security/credential-broker.ts`：

- Agent 只拿到 `cred://name` handle，真实密钥保存在 broker；
- 只在受控工具真正发请求时解析；
- 审计事件、工具参数预览与返回值先脱敏；
- 沙箱环境变量只有 PATH/LANG/TZ/TMPDIR/HOME，不含任何凭据。

## 审批令牌

`lib/security/approvals.ts` 与 `approval_grant` 表：

- 默认一次性、5 分钟有效（可调到最长 60 分钟）；
- 绑定 Run、能力、目标、操作、参数摘要、策略快照摘要；
- 参数、目标或操作变化、令牌过期或已被使用都会拒绝并要求重新审批；
- 消费在单条原子 `UPDATE` 中完成。

## 真实测试与 Run 状态

- 计划任务可声明 `test_command: { command, args }`。只接受可执行文件名 + argv 数组，
  不接受 shell 字符串。
- 声明后由沙箱在工作区内真实执行，退出码、信号、超时、输出与耗时写入
  `test_output`（`platform_fact`）证据；测试失败或超时任务直接失败。
- “内容非空且小于 2MB”不再是测试，也不再写入 `test_output` 证据。
- 交付了文件但没有真实测试/构建证据时，完成门禁返回 `code_delivered_without_tests`。
- LLM 调用失败（含已流出部分正文）不再按成功处理。
- 已配置 LLM 但规划超时/失败时，Run 标记为 `degraded`，验收状态 `blocked`；
  未配置 LLM 的确定性离线模式仍按正常完成处理（这是产品显式行为，不是故障降级）。

## 已知限制（未完成）

- LLM 尚未进行 Tool Calling 循环；Gateway 已可供调用，但 Agent 不会自行发起工具调用。
- `artifact.*` 与 `git.commit` 尚未注册独立工具。
- 出口代理未接入 Agent 运行时（Agent 目前的联网仍取决于模型服务本身）。
- 审批令牌没有 UI/API 签发入口；目前由测试与后续审批接口调用。
- 沙箱仍缺少 CPU/内存硬限额、容器/VM 级隔离与文件系统写白名单（沿用 T6 边界）。
- 未推送、未创建 PR、未部署、未重启服务。

## 验证

```
npx vitest run tests/t7-policy-tooling.test.ts
npx vitest run
npx tsc --noEmit
npm run build
```

`tests/t7-policy-tooling.test.ts` 覆盖：能力拒绝、不可逆操作强制审批、快照冻结、
路径与符号链接逃逸、工具审计、一次性审批绑定、SSRF/DNS 重绑定/重定向防护、
凭据不进入事件、真实测试成功与失败、内容校验不再冒充测试。
