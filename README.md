# Atoms Demo

Atoms 风格的多 Agent 协作工作台 Demo。当前完成 **D1（骨架、令牌与侧栏）** 与 **D2（项目与文件夹绑定）**，工作区可运行；D3–D6 按 `atoms-mvp-demo-plan-v3.0.md` 继续。

## 技术栈

- Next.js 16（App Router）+ React 19 + TypeScript
- Tailwind CSS 3，设计令牌以 CSS 变量挂在 `:root`（`app/globals.css`），再映射到 Tailwind theme
- SQLite（better-sqlite3，WAL 模式），完整数据表按方案 §10 建好
- Vitest + Testing Library（68 个测试）

## 启动

```bash
npm install            # 已带 .npmrc（legacy-peer-deps），规避 npm 10 arborist 的 peer 解析崩溃
npm run seed           # 可选：创建 demo-workspace/ 下两个演示项目与一条示例任务
npm run dev            # http://localhost:3000
```

常用命令：

| 命令 | 说明 |
|---|---|
| `npm test` | Vitest 全量测试 |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | 生产构建（Turbopack） |
| `npm run seed` | 开发用演示数据（不通过界面/公开 API 暴露） |
| `npm run demo:reset` | 开发用重置：只删本地 SQLite，不删项目文件夹 |

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ATOMS_DB_PATH` | `./data/atoms.db` | SQLite 路径 |
| `ATOMS_ALLOWED_ROOTS` | 用户主目录 | 允许绑定项目文件夹的根目录（逗号分隔） |

## D1 范围与验收

| 验收 | 实现 | 证据 |
|---|---|---|
| AC-F01 打开即用、侧栏三入口、无重置入口 | `components/sidebar.tsx`、`app/layout.tsx` | `tests/sidebar.test.tsx`、截图 |
| AC-F02 无项目起始态、空输入禁用、示例只填入 | `components/home-start.tsx`、`components/composer.tsx` | `tests/home.test.tsx` |
| AC-F03 项目态问候与「项目」去重 | `components/home-start.tsx` | `tests/home.test.tsx` |
| AC-F04 侧栏项目列表、主区无项目卡片 | `components/sidebar.tsx`、`lib/projects.ts` | `tests/projects.test.ts`、截图 |
| AC-F05 三个 `+` 的语义与 Tooltip | `components/sidebar.tsx`、`components/new-project-dialog.tsx`、`components/composer.tsx` | `tests/sidebar.test.tsx`、`tests/composer.test.tsx` |
| AC-V01–V05 字体/色板/侧栏/Header/首页 | `app/globals.css`、`tailwind.config.ts`、`components/header.tsx` | 1440/1024/768/375 截图 |

## D2 范围与验收

| 验收 | 实现 | 证据 |
|---|---|---|
| AC-F17 文件夹必填 | 创建与重绑均要求 `folder_path`，缺失 400 `folder_required` | `tests/projects.test.ts`、`tests/api.test.ts` |
| AC-F18 文件夹校验 | 绝对路径/存在/目录/可写探测/允许根/系统目录/重复绑定/标记冲突 | `tests/projects.test.ts` |
| AC-F19 绑定标记 | 创建写 `.atoms-project.json`（含 project_id / marker_id） | `tests/projects.test.ts` |
| AC-F20 权限异常阻断 | 侧栏禁用 `+`、发送与新建任务服务端返回 409 `folder_unavailable`、横幅提示 | `tests/conversations.test.ts`、`tests/api.test.ts` |
| AC-F21 重新校验 | 打开项目（服务端）、Header 状态点手动点击、页面重新可见、横幅 | `components/folder-status-badge.tsx`、`tests/banner.test.tsx` |
| AC-F22 重新绑定 | `⋯ → 重新绑定文件夹`，校验新目录、写新标记、旧目录保留 | `tests/projects.test.ts`、E2E |
| AC-F23 迁移 | 勾选迁移后复制缺失产出；内容相同跳过；不同写 `.conflict-N`；旧目录不删 | `tests/projects.test.ts` |
| AC-F24 删除项目 | 确认框显示任务数与「文件夹内容不会被删除」；删记录与标记，磁盘文件保留 | `tests/projects.test.ts`、`tests/api.test.ts`、E2E |
| AC-F25 项目唯一性 | 重名 409 `duplicate_name`；同文件夹重复绑定被拒 | `tests/projects.test.ts`、`tests/api.test.ts` |
| AC-V15 项目行与双 `+` | 行内 `+` 与 `⋯` 悬停出现，菜单四项 Tooltip 区分 | `tests/sidebar.test.tsx`、截图 |
| AC-V16 文件夹校验态 | 新建/重绑共用 idle/checking/ok/error/conflict 五态 | `tests/sidebar.test.tsx`、截图 |

D2 同时包含：

- 项目编辑（名称/描述，重名 409）、`⋯` 菜单（编辑/重新绑定/在文件管理器中打开/删除）、删除确认。
- 系统目录选择器（macOS `osascript`、Windows PowerShell、Linux `zenity`），不可用时自动降级为手动输入。
- 项目任务抽屉（`查看全部`，480 宽，按更新时间倒序）。
- 文件夹异常横幅（重绑动作、关闭、`visibilitychange` 重新校验）。

## 目录

```text
app/                 页面与 REST 路由
components/          侧栏、Header、输入区、弹窗、任务抽屉、Toast
lib/                 领域与边界：db、projects、conversations、folders、runtime
tests/               Vitest（领域/API/组件）
scripts/             seed / reset（开发脚本）
data/                本地 SQLite（gitignore）
demo-workspace/      seed 生成的演示项目文件夹（gitignore）
```

## 尚未实现（按方案后续阶段）

- **D3**：五角色与 Macro 拆解、Run/RunEvent、SSE、执行过程块、最近 10 条分页、停止与失败传播。
- **D4**：Artifact 落盘、原子写、重试/补写、产出抽屉、消息卡片状态行。
- **D5**：附件真实上传、上下文关联、定时任务两种模式与项目作用域。
- **D6**：完整响应式抽屉、键盘走查、对比度、reduce motion 全量验证、截图回归。

## 实现说明与已知偏差

- 文件夹校验错误码采用方案 §5.2 的命名（`relative_path`、`path_not_found` 等），创建/重绑接口复用同一套；§11.2 的另一套命名未重复实现。
- 重新绑定时会删除旧目录中属于本项目的 `.atoms-project.json`，避免旧目录被标记占用；旧目录中的用户文件与产出一律保留。方案未明确该标记的处理，这是一次可逆的工程取舍。
- 项目路径的「中间省略」用字符截断 + CSS 截断近似，完整路径在 `title` 中。
- 375px 下的移动端抽屉导航属于 D6；当前 <768 时侧栏收为 64px 图标栏，已验证无横向溢出。
- 侧栏任务行在项目页高亮项目；任务页暂不高亮所属项目（需要跨路由上下文，D3 处理）。
- 系统目录选择器在无桌面环境（CI/无 zenity）下返回 501，界面提示手动输入路径。
