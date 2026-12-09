# Atoms Demo

Atoms 风格的多 Agent 协作工作台 Demo。当前完成 **D1（骨架、令牌与侧栏）** 的可运行切片，并包含 D2/D3 的最小前置能力（项目创建与文件夹绑定、任务创建与首条消息），后续阶段按 `atoms-mvp-demo-plan-v3.0.md` 继续。

## 技术栈

- Next.js 16（App Router）+ React 19 + TypeScript
- Tailwind CSS 3，设计令牌以 CSS 变量挂在 `:root`（`app/globals.css`），再映射到 Tailwind theme
- SQLite（better-sqlite3，WAL 模式），完整数据表按方案 §10 建好
- Vitest + Testing Library（42 个测试）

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

同时落地的最小前置能力：

- 项目创建与本地文件夹绑定：校验绝对路径、存在、目录、可写、允许根、系统目录、重复绑定、标记冲突；写 `.atoms-project.json`、`runs/` 与 `README.md`（方案 §5.2–5.3、§11.2）。
- 侧栏项目行 `+` 新建任务（复用空任务），发送首条消息时自动生成任务标题（§3.4、§11.3–11.4 的最小子集）。
- Header 最近任务切换器、项目路径/状态点（§3.2）。

## 目录

```text
app/                 页面与 REST 路由
components/          侧栏、Header、输入区、新建项目弹窗等
lib/                 领域与边界：db、projects、conversations、folders
tests/               Vitest（领域/API/组件）
scripts/             seed / reset（开发脚本）
data/                本地 SQLite（gitignore）
demo-workspace/      seed 生成的演示项目文件夹（gitignore）
```

## 尚未实现（按方案后续阶段）

- **D2 剩余**：编辑/删除项目、重新校验与重新绑定/迁移、`⋯` 菜单、系统目录选择器（当前为手动输入路径 + 校验）、目录异常横幅的恢复动作、项目任务抽屉。
- **D3**：五角色与 Macro 拆解、Run/RunEvent、SSE、执行过程块、最近 10 条分页、停止与失败传播。
- **D4**：Artifact 落盘、原子写、重试/补写、产出抽屉、消息卡片状态行。
- **D5**：附件真实上传、上下文关联、定时任务两种模式与项目作用域。
- **D6**：完整响应式抽屉、键盘走查、对比度、reduce motion 全量验证、截图回归。

## 实现说明与已知偏差

- 文件夹校验错误码采用方案 §5.2 的命名（`relative_path`、`path_not_found` 等），创建接口复用同一套；§11.2 的另一套命名（`folder_not_found` 等）未重复实现。
- 目录选择暂为手动输入路径 + 服务端校验；系统目录对话框（osascript 等）属于 D2。
- 项目路径的「中间省略」用字符截断 + CSS 截断近似，完整路径在 `title` 中。
- 375px 下的移动端抽屉导航属于 D6；当前 <768 时侧栏收为 64px 图标栏，已验证无横向溢出。
- 侧栏任务行在项目页高亮项目；任务页暂不高亮所属项目（需要跨路由上下文，D3 处理）。
