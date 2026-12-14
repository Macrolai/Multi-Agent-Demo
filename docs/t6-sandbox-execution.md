# T6 真实 sandbox 执行（P0-1 最小纵向切片）

## 目标

把“Agent 声称执行过测试”升级为“平台在工作区内真实执行命令，并以平台事实写入证据”。
本切片只负责一次命令的执行事实，不改变既有编排、工作区生命周期与门禁规则。

## 调用边界

```text
GET  /api/runs/[id]/sandbox   -> 当前策略（白名单、超时、输出上限、网络模式）
POST /api/runs/[id]/sandbox   -> 在 workspace_id 对应的工作区内执行命令
```

请求体：

```json
{
  "workspace_id": "ws_...",
  "command": "npm",
  "args": ["test"],
  "kind": "test",
  "timeout_ms": 120000,
  "cwd": ".",
  "collector": "sandbox-runner",
  "correlation_id": "optional"
}
```

`command` 只能是白名单内的可执行文件名，不能包含路径分隔符；`args` 以数组直传，
不经过 shell。工作区必须属于路径中的 Run，否则按不存在处理。

## 执行语义

| 维度 | 行为 |
|---|---|
| 工作目录 | `cwd` 解析后必须位于工作区内（realpath 校验），越界或不存在直接拒绝 |
| 命令白名单 | 默认 node/npm/npx/pnpm/yarn/python/python3/pytest/go/cargo/make/tsc/vitest/jest |
| 超时 | 默认 120s，`ATOMS_SANDBOX_TIMEOUT_MS` 可调，上限 600s；超时后直接 SIGKILL 整个进程组 |
| 输出留存 | stdout/stderr 各按 `ATOMS_SANDBOX_MAX_OUTPUT_BYTES`（默认 12KB）封顶，保留头尾并插入截断标记；字节数单独记录 |
| 环境变量 | 只注入 PATH/LANG/TZ/TMPDIR/HOME；TMPDIR/HOME 指向按执行唯一的临时目录，结束后删除 |
| 网络 | 默认 deny：macOS `sandbox-exec`、Linux `unshare -n`；无强制手段时 fail closed。`ATOMS_SANDBOX_NETWORK=allow` 显式放行 |
| 并行 | 不共享临时目录；命令只能写工作区与自己的临时目录（文件系统写白名单尚未实现） |

策略拒绝（白名单、参数、cwd、无网络隔离手段）发生在启动进程之前，不会留下证据。

## 证据

每次执行自动写入一条证据：

- `kind`: `test_output`（`kind=test`）或 `build_output`（`kind=build`）
- `source_level`: `platform_fact`
- `result`: 退出码为 0 且未超时/未启动失败时为 `passed`，否则 `failed`
- `exit_code`: 进程退出码；被信号终止时为 `null`
- `command`: 实际命令与参数（纯文本，仅用于展示）
- `content`: 命令、cwd、退出码、信号、超时、耗时、网络模式、stdout、stderr
- `uri`: `sandbox:<executionId>`
- `metadata`: executionId、workspaceId、durationMs、timeoutMs、timedOut、signal、
  spawnError、stdout/stderr 字节数与截断标记、networkPolicy、networkEnforcement

证据内容仍受 T4 的 32K 字符上限与 sha256 摘要校验约束。

## 失败门禁

失败执行写入 `result=failed` 的 `test_output`/`build_output` 证据。T4 门禁对
`platform_fact` 的失败验证证据返回 `verification_failed`：

- 任务被标记 `done` 后，`acceptance_status=blocked`；
- Run 结束时 `acceptance_status=blocked`，不会进入可人工验收状态。

执行状态与验收状态保持分离：命令失败不会直接改写 Task 状态，但会让“完成”无法通过门禁。

## 安全边界与限制

已强制：无 shell 执行、命令白名单、cwd 越界校验、进程组超时终止、输出上限、
宿主环境变量清洗、默认网络拒绝。

未实现（后续切片）：

- 内存/CPU 硬限额（需要 cgroup/rlimit 封装）；
- 文件系统写白名单与只读挂载（当前进程可写工作区之外的用户可写路径）；
- 容器/VM 级隔离与镜像固定；
- LLM 工具调用接线（当前由 API 显式触发）。

因此本切片能证明“命令确实执行、退出码与输出真实”，但不是完整的不可信代码容器。
生产使用前必须配合固定白名单、受限系统账号与容器化运行。

## 验证

`tests/t6-sandbox.test.ts` 覆盖：

- 白名单外命令与绝对路径在启动前被拒，且不产生证据；
- cwd 越界/不存在被拒；
- 白名单命令真实执行并写入 `platform_fact` 证据；
- 失败命令使已 `done` 的 Task/Run 门禁 `blocked`；
- 超时杀死进程组并记为失败；
- 输出截断保留头尾；
- 宿主环境变量不泄漏、临时目录隔离；
- shell 元字符不被解释；
- 默认网络 deny（无强制手段时跳过）；
- HTTP API 执行、策略查询与未完成任务门禁保持 `pending`。
