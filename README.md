# Atoms Demo

Atoms 风格的多 Agent 协作工作台 Demo。按 `atoms-mvp-demo-plan-v3.0.md` 完成 **D1–D6**（D6 含响应式、键盘与截图回归）；工作区可运行。

## 技术栈

- Next.js 16（App Router）+ React 19 + TypeScript
- Tailwind CSS 3；设计令牌以 CSS 变量挂在 `:root`（`app/globals.css`），映射到 Tailwind theme
- SQLite（better-sqlite3，WAL）；方案 §10 全量表
- Vitest + Testing Library（123 个测试）
- SSE 实时事件；单进程 Orchestrator 与定时器（Demo 级）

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

环境变量：`ATOMS_DB_PATH`（默认 `./data/atoms.db`）、`ATOMS_ALLOWED_ROOTS`（默认用户主目录，逗号分隔）、`ATOMS_UPLOADS_DIR`（默认 `./data/uploads`）、`ATOMS_EXECUTOR_DISABLED`（测试用）。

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

## 验收与验证

- `npm test`：17 个文件 / **127 个测试通过**。
- `npm run typecheck`：0；`npm run build`：0，无警告。
- `npm run smoke`（真实服务）：项目→任务→Run→6 个产出→README→定时任务立即执行，全部通过。
- `npm run visual:check`：7 个视图（首页/项目/任务/定时任务 × 1440/375）哈希一致。
- 真实运行 E2E（Chrome 无头 + Next 生产构建）：
  - D1/D2：项目创建、改名、重绑、目录异常横幅与恢复、删除留存。
  - D3：发送 → 计划卡/流式输出 → 完成；停止 → cancelled；`[fail:michael]` → failed + 重试；消息分页。
  - D4：6 个产出文件 + README 落盘，抽屉显示 6 项全部成功，消息卡状态行。
  - D5：附件 + 上下文注入出现在角色「参考资料」；定时任务 UI 创建、立即执行 succeeded；把 `next_run_at` 置为过去后 5s 内单次触发并推进下次时间。
- 截图随 issue 评论交付。

## 目录

```text
app/                 页面与 REST/SSE 路由
components/          侧栏、Header、输入区、消息流、执行面板、抽屉、弹窗
lib/                 领域：projects、folders、conversations、runs、artifacts、attachments、schedules、runtime
tests/               Vitest（领域/API/组件）
scripts/             seed / reset
data/                SQLite 与上传文件（gitignore）
demo-workspace/      演示项目文件夹（gitignore）
```

## 偏差与剩余项

- **Agent 引擎**：未接入外部 LLM 网关，使用确定性离线输出（方案的「离线兜底」路径）；`lib/agents.ts` 是后续替换点。
- **失败注入**：演示 token `[fail:<agent>]` 会从用户消息中隐藏，仅用于验证失败传播/重试。
- **定时任务**：`cron` 频率可保存但不自动排期；跨实例/补跑不在范围。
- **D6 未完成**：移动端侧栏抽屉、定时任务表格转卡片、菜单方向键、自动截图回归；当前 <768 为 64px 图标栏、表格横向滚动。
- **产出**：未实现导出打包与产物内容预览（详情 API 已存在）；启动时未清理超 1h 的 `.tmp-*`（原子写已保证不产生半截文件）。
- 文件夹错误码沿用方案 §5.2 命名；重绑会清理旧目录中属于本项目的 `.atoms-project.json`。
