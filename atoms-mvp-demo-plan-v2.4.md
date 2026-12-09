# Atoms 风格多 Agent 协作 —— 产品 Demo 实施方案（v2.4 · 项目绑定本地文件夹）

| 项目 | 内容 |
|---|---|
| 版本 | v2.4（v2.3 增量修订） |
| 日期 | 2026-12-09 |
| 基线 | v2.3 交互方案 |
| 本版主题 | 侧栏项目列表；项目绑定本地文件夹；Agent 产出落盘与留存 |
| 范围 | 除本文件列出的变更外，其余与 v2.3 一致 |

---

## 0. 变更摘要与关键决策

### 0.1 本版变更

| # | 变更 | 章节 |
|---|---|---|
| C1 | 恢复侧栏「项目」：项目以列表形式出现在侧栏，主内容区仍不平铺项目卡片 | §1 |
| C2 | 「项目」标题旁的 `+` = 新建项目；具体项目行旁的 `+` = 在该项目下新建任务/会话 | §1.3 |
| C3 | 新建项目必须选择并绑定本地文件夹，未绑定不能创建 | §2 |
| C4 | 所有 Agent 产出写入该文件夹并保留；应用删除数据不删除文件夹内容 | §4、§6.4 |
| C5 | 目录授权的建立、运行时校验、重新校验触发与状态机 | §5 |
| C6 | 写入失败分类、重试、降级、补写与留存语义 | §6 |
| C7 | 数据模型、API、验收标准、边界场景同步更新 | §7–§10 |

### 0.2 架构决策：目录权限放在运行时，不放在浏览器

浏览器无法把用户选择的目录授权给服务端进程。因此本期明确采用**本地运行时绑定**：

| 方案 | 机制 | 结论 |
|---|---|---|
| **运行时绑定（本期）** | 应用运行在本机，服务端进程直接持有该目录的 OS 写权限；「选择文件夹」由运行时调起系统目录对话框，返回绝对路径 | **采用**。页面关闭后仍可写、失败可重试、可校验，演示稳定 |
| 浏览器目录授权（File System Access API） | 页面通过 `showDirectoryPicker()` 拿到句柄，由前端写盘 | 延期。仅 Chromium 支持、页面关闭即无法写、与服务端产出流耦合复杂 |

**权限模型因此分两层**：

1. **授权（建立）**：运行时打开系统目录选择器 → 用户选定 → 服务端校验（存在、是目录、可写、在允许根内、未被其他项目占用）→ 写入标记文件 → 记录绑定。
2. **重新校验（每次使用）**：打开项目、发送消息前、每次写盘前、页面重新可见、定时任务触发前，都重新校验路径与权限；任一失败即进入对应状态并阻断新写入。

> 说明：浏览器本身不申请目录权限；本文所说的「目录权限」是运行时进程的 OS 级文件系统权限。这是本方案能保证「产出必落盘」的前提。

### 0.3 保持不变

首页/项目/定时任务导航结构（项目恢复为侧栏列表）、五角色、消息流与执行过程、最近 10 条、附件真实上传、上下文关联、两种定时模式、v2.3 的 `+` 菜单与问候语规则。**不加入**登录、计费、RBAC、IM。

---

## 1. 侧栏与项目

### 1.1 最终侧栏

```text
┌──────────────────────────┐
│  ◆ Atoms                 │
│                          │
│  ▸ 首页                   │
│                          │
│  项目                 +   │  ← 标题旁 +：新建项目
│   ├ 📁 官网改版        +  │  ← 行内 +：在该项目下新建任务
│   │   ├ 登录页改版方案     │
│   │   └ 首页结构调整       │
│   ├ 📁 移动端调研      +  │
│   └ …                     │
│                          │
│  ▸ 定时任务               │
└──────────────────────────┘
```

| 元素 | 规格 |
|---|---|
| 侧栏宽 | 240（折叠 64）；分组标题 11/500 大写距 4em |
| 「项目」标题行 | 高 28；左侧文字，右侧 `+`（24×24，悬停才显示） |
| 项目行 | 高 32，圆角 8，内边距 0 8；文件夹图标 16、名称 13/500 单行省略；悬停背景 `--bg-hover` |
| 项目行右侧 | 悬停显示 `+`（新建任务）与 `⋯`（重命名/重新绑定/删除），各 24×24，间距 2 |
| 项目状态点 | 6px，位于名称左侧或文件夹图标右下角；`ok` 绿色、`missing/not_writable/replaced` 红/琥珀色；`ok` 时默认不显示，异常时常显 |
| 展开任务 | 点击项目行左侧三角展开，缩进 20，任务行高 28，13/400；最多显示最近 5 个，底部「查看全部」 |
| 当前选中 | 项目行或任务行背景 `--brand-tint-8` + 左侧 2px 品牌竖条 |
| 底部 | 无「清空演示数据」 |

### 1.2 点击行为

| 点击对象 | 主内容区 |
|---|---|
| 首页 | 无项目态问候 + 输入框 |
| 项目行 | 该项目首页态：问候「今天想在 {项目名} 项目做点什么」+ 输入框；恢复最近任务 |
| 任务行 | 该任务的消息流 |
| 定时任务 | 定时任务列表 |

> 主内容区不出现项目卡片网格；项目只存在于侧栏列表。

### 1.3 两个 `+` 的语义（明确）

| 位置 | 语义 | 行为 |
|---|---|---|
| 「项目」标题右侧 `+` | **新建项目** | 打开新建项目向导（§2），必须绑定文件夹 |
| 项目 `xxx` 行内 `+` | **在该项目下新建任务/会话** | 立即创建 `project_id = xxx` 的新会话，切换到该项目并聚焦输入框；项目未绑定或权限异常时禁用 |
| 输入框左侧 `+` | 附件 / 上下文 / 定时任务 | 沿用 v2.3 §2.4，不涉及项目创建 |

三者视觉一致但 Tooltip 不同：`新建项目`、`在「xxx」中新建任务`、`添加附件或上下文`。

**项目行内 `+` 的前置条件**：项目 `folder_status = ok`。若为异常状态，`+` 置灰，Tooltip 显示「请先恢复文件夹权限」。

### 1.4 项目行 `⋯` 菜单

| 项 | 行为 |
|---|---|
| 重命名 | 小弹窗仅改名称 |
| 重新绑定文件夹 | 打开文件夹选择，替换 `folder_path`；可选迁移（§6.4） |
| 在文件管理器中打开 | 调用运行时打开目录（可选，失败 Toast） |
| 删除项目 | 确认框显示任务数与「文件夹内容不会被删除」；确认后仅删应用数据 |

---

## 2. 新建项目向导

### 2.1 表单

```text
┌ 新建项目 ─────────────────────────────────────────┐
│ 名称                                               │
│ [                                              ]   │
│                                                    │
│ 描述（可选）                                        │
│ [                                              ]   │
│                                                    │
│ 本地文件夹 *                                       │
│ [ /Users/macrolai/Work/demo/官网改版        ] [选择]│
│ ✓ 目录可写 · 将创建 .atoms-project.json 与 runs/    │
│                                                    │
│ 产出规则：Mark / Michael / Martin / Max 的输出、     │
│ Macro 的计划与汇总都会写入该文件夹。                 │
│                                                    │
│                            [取消]  [创建项目]        │
└────────────────────────────────────────────────────┘
```

| 字段 | 规则 |
|---|---|
| 名称 | 必填，1–40 字，全局唯一 |
| 描述 | ≤200 字，可空 |
| 本地文件夹 | **必填**；通过「选择」调起系统目录对话框，或手动输入绝对路径；必须通过校验才能提交 |
| 创建按钮 | 未选择或校验未通过时禁用 |

### 2.2 文件夹选择与校验

```text
点击「选择」
  → GET /api/runtime/folder-picker
  → 运行时调起系统目录对话框（macOS: osascript choose folder；Windows: PowerShell FolderBrowserDialog；Linux: zenity）
  → 返回绝对路径
  → 前端立即调用 POST /api/runtime/folders/validate {path}
  → 展示校验结果（可写 / 不存在 / 不可写 / 越界 / 已被占用）
  → 用户确认后提交创建
```

| 校验项 | 失败提示 |
|---|---|
| 路径存在 | 「路径不存在」 |
| 是目录 | 「这不是一个文件夹」 |
| 有写权限（创建临时文件探测） | 「没有写入权限，请选择其他文件夹或修改权限」 |
| 在允许根内（`ATOMS_ALLOWED_ROOTS`，默认用户主目录） | 「该路径不在允许范围内」 |
| 非系统目录（`/System`、`/etc`、`C:\Windows` 等） | 「不能绑定系统目录」 |
| 未被其他项目绑定 | 「该文件夹已绑定到项目「X」」 |
| 标记文件兼容 | 无标记或标记属于当前待创建项目 → 通过；标记属于其他项目 → 冲突 |

**校验结果状态**

| 状态 | UI |
|---|---|
| idle | 灰字「尚未选择文件夹」 |
| checking | 12px 旋转指示 + 「正在校验…」 |
| ok | 绿色对勾 + 「目录可写」+ 路径以 mono 12 显示 |
| error | 红色感叹 + 具体原因 + 修复建议；创建按钮禁用 |
| conflict | 红色 + 「已绑定到项目 X」+ 「换一个文件夹」 |

### 2.3 创建时服务端动作

1. 再次校验路径（防止前端校验后被替换）。
2. 生成 `folder_marker_id`（UUID）。
3. 写入 `<folder>/.atoms-project.json`：

   ```json
   {
     "schema": 1,
     "project_id": "prj_01",
     "project_name": "官网改版",
     "marker_id": "9f2c…",
     "created_at": "2026-12-09T11:40:00Z"
   }
   ```

4. 创建 `runs/` 目录与 `README.md`（项目索引，失败不阻塞创建，仅告警）。
5. 写入 `Project` 记录（`folder_status = ok`）。
6. 返回项目；侧栏立即插入并选中。

> 若第 3 步失败，整个创建回滚，不留下半成品项目。

---

## 3. 项目态首页与产出入口

### 3.1 主内容 Header（项目态）

```text
[ 📁 官网改版 ]  [ /Users/macrolai/Work/demo/官网改版 ]  ● 可写   [ 产出 ]
```

| 元素 | 规格 |
|---|---|
| 项目名 | 15/500 |
| 文件夹路径 | mono 12，`--ink-secondary`，最大宽 320 中间省略；悬停显示完整路径 |
| 状态点 | 绿「可写」；异常时红/琥珀 + 文案 |
| 产出按钮 | Secondary Small，打开产出抽屉（§4.5） |
| 位置 | Header 左侧，项目名与路径间距 8，路径与状态间距 8 |

### 3.2 问候语

沿用 v2.3：`今天想在 {项目名} 项目做点什么`，副标题 `描述目标，团队会分工完成`；项目名以「项目」结尾时不重复追加。

### 3.3 任务列表

- 项目行展开显示最近 5 个任务；「查看全部」打开任务抽屉（简单列表，按更新时间）。
- 任务标题自动取首条消息前 20 字；空任务显示「新任务」。

---

## 4. 产出写入

### 4.1 写入范围（什么算「Agent 产出」）

| 来源 | 是否写入 | 文件名 |
|---|---|---|
| Macro 计划卡 | 是 | `00-macro-计划.md` |
| Mark 输出 | 是 | `01-mark-需求说明.md` |
| Michael 输出 | 是 | `02-michael-技术方案.md` |
| Martin 输出 | 是 | `03-martin-实现说明.md` |
| Max 输出 | 是 | `04-max-测试报告.md` |
| Macro 汇总 | 是 | `99-macro-汇总.md` |
| 用户消息、执行事件、中间流式片段 | 否 | — |

序号按实际角色顺序动态生成，缺失角色不占号；文件名中的角色与用途固定，便于识别。

### 4.2 目录结构

```text
<项目文件夹>/
├── .atoms-project.json          # 绑定标记（运行时维护）
├── README.md                    # 项目索引：最近运行与产出列表
└── runs/
    └── 2026-12-09_1140_a1b2c3/  # 时间戳 + runId 前 6 位
        ├── 00-macro-计划.md
        ├── 01-mark-需求说明.md
        ├── 02-michael-技术方案.md
        ├── 03-martin-实现说明.md
        ├── 04-max-测试报告.md
        └── 99-macro-汇总.md
```

| 规则 | 说明 |
|---|---|
| 运行目录 | 每次 Run 一个目录，名称 `YYYY-MM-DD_HHmm_<runId6>`，同一 Run 重试不新建目录 |
| 文件命名 | `<两位序号>-<角色>-<用途>.md`；文件名清洗非法字符（`/ \ : * ? " < > |`）与路径分隔符 |
| 内容 | 原始 Markdown，不做二次包装；开头 6 行 front-matter 记录 run/task/agent/时间 |
| 编码 | UTF-8，LF |
| README | 列出最近 20 次 Run 与文件链接（相对路径），每次 Run 完成后重写 |
| 覆盖 | 同一 artifact 重写覆盖同路径；不同 artifact 路径唯一 |
| 保留 | 应用内删除项目/会话/运行**不删除**磁盘文件 |

### 4.3 写入时序

```text
Task 完成
  → 生成 Artifact 记录（status=pending）
  → 写入前重新校验项目目录（§5.3）
      ├ 通过 → 写 .tmp 文件 → rename 为最终文件 → status=written
      └ 失败 → 按 §6 分类重试 / 标记 failed
  → 更新 Run.artifact_write_status
  → Run 完成后重写 README.md（best-effort）
  → 前端消息卡片显示写入结果
```

**原子写**：先写 `<file>.tmp-<uuid>`，成功后 rename；失败清理临时文件。避免中断留下半截文件。

### 4.4 段落级可见性

Agent 消息卡片底部显示一行：

```text
📄 runs/2026-12-09_1140_a1b2c3/03-martin-实现说明.md   ✓ 已保存
```

| 状态 | 展示 |
|---|---|
| writing | 「正在保存…」+ 12px 旋转 |
| written | 绿色对勾 + 相对路径（mono 12，点击复制） |
| failed | 红色 + 「保存失败」+ 「重试」链接 |
| skipped | 灰色 + 「未保存」+ 原因 Tooltip |

### 4.5 产出抽屉

项目 Header「产出」打开右侧抽屉（480 宽）：

- 按 Run 分组，折叠显示时间、任务数、写入状态（全部成功 / N 项失败）。
- 每行：文件名、Agent、大小、状态、时间；失败项带「重试」。
- 底部：「重试全部失败项」「在文件管理器中打开文件夹」。
- 空状态：「这个项目还没有产出」。

---

## 5. 目录权限：授权与重新校验

### 5.1 授权建立

| 步骤 | 说明 |
|---|---|
| 1 | 用户点击「选择」→ 运行时调起系统目录对话框 |
| 2 | 用户选定目录 → 返回绝对路径 |
| 3 | 服务端 `realpath` 规范化，解析符号链接 |
| 4 | 校验：存在、是目录、可写探测、在允许根内、非系统目录、标记兼容 |
| 5 | 写入 `.atoms-project.json` 标记 |
| 6 | 记录 `folder_path`、`folder_marker_id`、`bound_at`、`last_verified_at` |

**允许根**：`ATOMS_ALLOWED_ROOTS`（默认 `~`）。路径必须落在某个允许根下；配置为空时拒绝所有绑定（防误配开放全盘）。

**写权限探测**：在目标目录创建 `.atoms-write-test-<uuid>`，写入 1 字节后删除；失败即判定不可写。

### 5.2 权限状态

| 状态 | 含义 | 判定 |
|---|---|---|
| `ok` | 正常 | 路径存在、可写、标记匹配 |
| `missing` | 文件夹被移动/删除 | `fs.stat` 失败 |
| `not_writable` | 无写权限 | 写探测失败 |
| `replaced` | 目录还在但标记不匹配（被替换或重新绑定到别处） | 标记文件缺失或 `marker_id` 不一致 |
| `outside_root` | 路径越出允许根（配置变更后） | `realpath` 不在允许根内 |
| `unbound` | 从未绑定（历史数据） | `folder_path` 为空 |

### 5.3 重新校验触发点

| 触发 | 行为 |
|---|---|
| 打开/切换项目 | 校验一次，更新状态与 `last_verified_at` |
| 发送消息前 | 校验；异常则阻断并提示 |
| 每次写盘前 | 校验；避免运行中目录被移走 |
| 页面重新可见（`visibilitychange`） | 校验，刷新状态点 |
| 定时任务触发前 | 校验；异常则本次标记 `folder_unavailable`，不执行 |
| 用户点击「重新校验」 | 手动触发 |

单次校验开销约 1–3ms（stat + 写探测），不做缓存，确保及时。

### 5.4 异常状态下的产品行为

| 状态 | 允许查看历史 | 允许新建任务 | 允许发送 | 界面 |
|---|---|---|---|---|
| ok | 是 | 是 | 是 | 正常 |
| missing / replaced / outside_root | 是 | 否 | 否 | 顶部横幅：「项目文件夹不可用」+「重新绑定」 |
| not_writable | 是 | 否 | 否 | 横幅：「没有写入权限」+「重新选择文件夹」+ 修复建议 |
| unbound | 是 | 否 | 否 | 横幅：「尚未绑定文件夹」+「立即绑定」 |

> 严格策略：产出必须落盘，因此权限异常时不允许产生新产出。历史消息与已写入文件不受影响。

### 5.5 定时任务

- 触发前校验项目目录；异常则本次 `ScheduleRun.status = failed`，`error_code = folder_unavailable`，不创建 Run、不调用模型。
- 恢复后下一次正常执行；不自动补跑。

---

## 6. 写入失败、重试、降级与留存

### 6.1 错误分类

| 类别 | 错误码 | 例子 | 处理 |
|---|---|---|---|
| 瞬时 | `EBUSY` `EAGAIN` `EMFILE` `ENFILE` | 文件被占用、句柄耗尽 | 自动重试 3 次 |
| 权限 | `EACCES` `EPERM` `EROFS` | 目录只读、权限被收回 | 不自动重试，标记 `failed`，提示重新授权 |
| 路径 | `ENOENT` `ENOTDIR` | 目录被移动/删除 | 不重试，项目转 `missing`，阻断后续 |
| 空间 | `ENOSPC` `EDQUOT` | 磁盘满 | 不重试，提示清理空间后手动重试 |
| 标记 | `marker_mismatch` | 目录被替换 | 转 `replaced`，要求重新绑定 |
| 内容 | `content_invalid` | 内容为空或超长 | 标记 `skipped`，记录原因 |

### 6.2 重试策略

```text
attempt 1 → 失败(瞬时) → 200ms
attempt 2 → 失败(瞬时) → 600ms
attempt 3 → 失败(瞬时) → 1.5s
attempt 4 → 仍失败 → failed
```

- 自动重试仅针对瞬时错误；其他错误立即进入 `failed`。
- `failed` 的 artifact 在产出抽屉与消息卡片提供「重试」，手动重试不受次数限制。
- 重试幂等：同一 artifact 覆盖写同一路径，不产生重复文件。
- 批量重试：项目恢复为 `ok` 后，抽屉提供「补写全部未写入产出」，逐条串行执行并汇总结果。

### 6.3 降级语义

| 情形 | 降级 |
|---|---|
| 单文件持续失败 | 该 artifact `failed`，消息卡片标红；Run 其余输出继续 |
| Run 内部分失败 | `Run.artifact_write_status = partial`；Run 状态仍 `done`，但顶部横幅「N 个产出未保存」 |
| 全部失败 | `artifact_write_status = failed`；横幅 + 抽屉全部可重试 |
| 目录不可用 | 阻断新任务与发送；已生成但未写的 artifact 保持 `pending`，恢复后可补写 |
| 恢复后 | 提供「补写」入口，不自动无限重试；补写成功更新状态 |

**重要**：降级不代表丢弃。Agent 产出始终保存在应用数据库（`Artifact.content_md`），即使未写入文件夹也能在界面查看、复制与稍后补写。文件夹是权威留存位置，数据库是恢复来源。

### 6.4 留存语义

| 操作 | 磁盘文件 | 应用记录 |
|---|---|---|
| 删除会话/任务 | **保留** | 删除会话与消息，Artifact 保留（标记孤立）或随会话删除？→ **保留**，归属改为项目级 |
| 删除 Run 记录 | **保留** | 删除 Run 与事件，Artifact 仍保留 |
| 删除项目 | **保留全部文件**（含 runs/ 与 README） | 删除项目、会话、消息、Artifact 记录；删除 `.atoms-project.json` 标记以允许重新绑定 |
| 重新绑定文件夹 | 旧目录文件保留 | 更新路径；可选迁移 |
| 迁移 | 将旧目录中缺失的产出复制到新目录（按相对路径），不删除旧文件 | 更新 `relative_path` 不变 |

**迁移规则**：重新绑定时若旧路径仍可访问，默认勾选「迁移已有产出」；逐文件复制，目标已存在且 hash 相同则跳过，不同则写为 `<name>.conflict-<n>`。旧目录不删除。

---

## 7. 数据模型（增量）

```text
Project                                   -- 修改
  id TEXT PK
  name TEXT UNIQUE
  description TEXT
  folder_path TEXT NOT NULL               -- 绝对路径（realpath）
  folder_name TEXT NOT NULL               -- 展示名
  folder_marker_id TEXT NOT NULL          -- 与 .atoms-project.json 对应
  folder_status TEXT NOT NULL             -- ok | missing | not_writable | replaced | outside_root | unbound
  bound_at DATETIME NOT NULL
  last_verified_at DATETIME
  created_at, updated_at

Artifact                                  -- 新增
  id TEXT PK
  project_id TEXT NOT NULL FK → Project ON DELETE CASCADE
  conversation_id TEXT NULL FK → Conversation ON DELETE SET NULL
  run_id TEXT NULL FK → Run ON DELETE SET NULL
  task_id TEXT NULL FK → Task ON DELETE SET NULL
  agent_key TEXT NOT NULL
  seq INTEGER NOT NULL                     -- 两位序号
  file_name TEXT NOT NULL
  relative_path TEXT NOT NULL              -- runs/<dir>/<file>
  content_md TEXT NOT NULL
  content_hash TEXT NOT NULL               -- sha256
  size INTEGER NOT NULL
  status TEXT NOT NULL                     -- pending | writing | written | failed | skipped
  attempts INTEGER DEFAULT 0
  last_error_code TEXT
  last_error_message TEXT
  written_at DATETIME
  created_at DATETIME

FileWriteLog                              -- 新增
  id TEXT PK
  artifact_id TEXT NOT NULL FK → Artifact ON DELETE CASCADE
  attempt INTEGER NOT NULL
  status TEXT NOT NULL                     -- success | failed
  error_code TEXT
  error_message TEXT
  duration_ms INTEGER
  created_at DATETIME

FolderCheckLog                            -- 新增（可裁剪）
  id TEXT PK
  project_id TEXT NOT NULL FK → Project ON DELETE CASCADE
  trigger TEXT NOT NULL                    -- open | send | write | visibility | schedule | manual
  result TEXT NOT NULL                     -- ok | missing | not_writable | replaced | outside_root
  duration_ms INTEGER
  checked_at DATETIME

Run                                       -- 修改
  …
  artifact_write_status TEXT               -- pending | writing | all_written | partial | failed
```

**约束**

| 约束 | 说明 |
|---|---|
| `Project.folder_path` UNIQUE（软约束） | 同一路径不允许绑定两个项目 |
| `Artifact(project_id, relative_path)` UNIQUE | 防重复写同一文件 |
| `Artifact.seq` 在 Run 内唯一 | 顺序稳定 |
| 删除项目 | 级联删除 Artifact/FileWriteLog/FolderCheckLog 记录，磁盘文件不动 |
| 删除会话 | `conversation_id` 置空，Artifact 保留 |

---

## 8. 接口（增量）

### 8.1 运行时目录

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/runtime/folder-picker` | 调起系统目录对话框，返回 `{ path }`；用户取消返回 204 |
| POST | `/api/runtime/folders/validate` | `{ path }` → 校验结果（不写标记） |
| POST | `/api/runtime/folders/open` | `{ path }` → 在文件管理器中打开（best-effort） |

校验响应：

```json
{
  "ok": true,
  "path": "/Users/macrolai/Work/demo/官网改版",
  "writable": true,
  "inside_allowed_root": true,
  "marker": { "exists": false, "project_id": null },
  "errors": []
}
```

失败示例：

```json
{
  "ok": false,
  "path": "/System/Library",
  "errors": [{ "code": "system_directory", "message": "不能绑定系统目录" }]
}
```

### 8.2 项目

| 方法 | 路径 | 变更 |
|---|---|---|
| POST | `/api/projects` | 必填 `folder_path`；服务端二次校验并写标记 |
| PATCH | `/api/projects/{id}` | 仅名称/描述；不含路径 |
| POST | `/api/projects/{id}/folder/verify` | 立即重新校验，返回最新状态 |
| POST | `/api/projects/{id}/folder/rebind` | `{ folder_path, migrate }` 重新绑定 |
| GET | `/api/projects/{id}/folder/status` | 当前状态与最近校验时间 |
| DELETE | `/api/projects/{id}` | 不删除磁盘文件；删除标记文件 |

创建请求：

```json
{ "name": "官网改版", "description": "登录页与首页改版", "folder_path": "/Users/macrolai/Work/demo/官网改版" }
```

错误码：`folder_required`、`folder_not_found`、`folder_not_directory`、`folder_not_writable`、`folder_outside_allowed_roots`、`folder_system_directory`、`folder_already_bound`、`folder_marker_conflict`、`folder_write_failed`。

### 8.3 产出

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects/{id}/artifacts?run_id=` | 产出列表（含状态、路径） |
| GET | `/api/artifacts/{id}` | 详情与内容 |
| POST | `/api/artifacts/{id}/retry` | 手动重试写入 |
| POST | `/api/projects/{id}/artifacts/retry-failed` | 批量补写失败/待写项 |
| GET | `/api/projects/{id}/artifacts/export` | 打包下载（兜底，可选） |

### 8.4 发送前校验

`POST /api/conversations/{id}/messages` 增加前置行为：

- 项目目录状态非 `ok` → 返回 409 `folder_unavailable`，前端展示横幅与恢复入口，不创建 Run。
- 无项目（普通会话）→ 不校验目录，行为同 v2.3。

### 8.5 定时任务

- 创建时若选择项目，校验目录状态；异常时禁止绑定该项目（提示先恢复）。
- 触发前校验；异常则 `ScheduleRun.failed`，`error_code = folder_unavailable`。

---

## 9. 状态机

**Project.folder_status**

```text
unbound ──bind──> ok ──verify──> ok
                    ├──missing──> missing ──rebind──> ok
                    ├──not_writable──> not_writable ──rebind / 修复权限──> ok
                    ├──replaced──> replaced ──rebind──> ok
                    └──outside_root──> outside_root ──rebind──> ok
```

**Artifact.status**

```text
pending → writing → written
                 ├→ failed ──retry──> writing
                 └→ skipped
```

**Run.artifact_write_status**

```text
pending → writing → all_written
                 ├→ partial（部分失败）
                 └→ failed（全部失败或目录不可用）
```

**写入重试**：最多 3 次自动（仅瞬时错误），之后 `failed`；手动重试不限次数，重新进入 `writing`。

---

## 10. 视觉规格（增量）

沿用 v2.2/v2.3 令牌，新增：

| 组件 | 规格 |
|---|---|
| 侧栏项目行 | 高 32，圆角 8，内边距 0 8；图标 16，名称 13/500；悬停 `--bg-hover` |
| 标题行 `+` | 24×24，圆角 6；默认隐藏，悬停标题行显示 |
| 项目状态点 | 6px；`ok` 绿 `#2f7d4f`；异常红 `#c9444a`；`not_writable` 琥珀 `#b7791f` |
| 任务子行 | 高 28，缩进 20，13/400，`--ink-secondary`；选中转 `--ink-primary` |
| 文件夹路径 | IBM Plex Mono 12/18，`--ink-secondary`，最大 320 中间省略 |
| 校验结果行 | 12/18；成功绿 + 对勾；失败红 + 感叹号；spinner 12 |
| 产出状态行 | 12/18；路径 mono；written 绿、failed 红、writing 灰 + 旋转 |
| 顶部横幅 | 高 40，`--danger-tint` 或 `--warn` 浅底，12/500 文案 + 右侧「重新绑定」Small 按钮 |
| 产出抽屉 | 宽 480，分组标题 13/500，行高 56 |

**横幅位置**：Header 下方、消息区上方；不遮挡输入框；点击「×」仅本次会话隐藏，重新校验失败会再次出现。

---

## 11. 验收标准

### 11.1 功能

| ID | 场景 | 通过条件 |
|---|---|---|
| AC-01 | 侧栏项目 | 「项目」标题与项目列表可见；主内容区不出现项目卡片 |
| AC-02 | 新建项目入口 | 点击「项目」标题旁 `+` 打开新建项目向导 |
| AC-03 | 项目内新建任务 | 点击项目行 `+` 创建该项目下的新会话；无项目时不可点 |
| AC-04 | 文件夹必填 | 未选择文件夹时创建按钮禁用；后端缺 `folder_path` 返回 400 |
| AC-05 | 文件夹校验 | 不可写/不存在/系统目录/越界分别返回对应错误并显示原因 |
| AC-06 | 绑定标记 | 创建后在目标目录生成 `.atoms-project.json`，内容含正确 `project_id` 与 `marker_id` |
| AC-07 | 产出落盘 | 一次完整 Run 后，`runs/<dir>/` 下存在计划、各角色输出与汇总文件，数量与角色一致 |
| AC-08 | 文件内容 | 文件为 UTF-8 Markdown，含 front-matter，正文与界面一致 |
| AC-09 | 目录结构 | Run 目录名与文件名符合 §4.2；非法字符被清洗 |
| AC-10 | 权限异常阻断 | 删除/移动项目文件夹后发送消息被拒（409），横幅出现，历史可读 |
| AC-11 | 重新校验 | 点击「重新校验」或重新打开项目，状态点更新为实际状态 |
| AC-12 | 重新绑定 | 选择新文件夹后状态恢复 `ok`，后续产出写入新目录；旧文件保留 |
| AC-13 | 写入失败重试 | 注入只读目录/占用后，瞬时错误自动重试 3 次，最终 failed 可手动重试成功 |
| AC-14 | 部分失败降级 | 单个产出失败不影响其余产出；Run 标记 partial，抽屉可「补写」 |
| AC-15 | 留存 | 删除项目后磁盘 `runs/` 与文件仍在；应用内记录删除 |
| AC-16 | 迁移 | 重新绑定并勾选迁移，旧目录缺失文件被复制到新目录，冲突文件加后缀 |
| AC-17 | 定时任务 | 目录异常时触发失败且不创建 Run；恢复后正常 |
| AC-18 | 其余功能 | v2.3 的消息流、附件、上下文、五角色、最近 10 条行为不变 |

### 11.2 视觉

| ID | 场景 | 通过条件 |
|---|---|---|
| V-01 | 侧栏 | 项目标题行 28、项目行 32、任务子行 28；悬停显示两个操作按钮 |
| V-02 | 双 `+` | 标题旁与行内 `+` 位置正确，Tooltip 文案区分 |
| V-03 | 新建项目 | 文件夹字段有校验态（checking/ok/error），错误文案在字段下方 |
| V-04 | Header | 路径 mono 12、中间省略、悬停完整；状态点颜色正确 |
| V-05 | 产出状态 | 消息卡片底部状态行在 writing/written/failed 三态下视觉正确 |
| V-06 | 横幅 | 出现在 Header 下方，不遮挡输入框，按钮可键盘操作 |
| V-07 | 抽屉 | 480 宽，Run 分组折叠，失败项红色可重试 |
| V-08 | 响应式 | <768 侧栏为抽屉，项目列表可滚动，Header 路径隐藏只留状态点 |

---

## 12. 边界场景

| # | 场景 | 期望 |
|---|---|---|
| B1 | 选择已绑定其他项目的文件夹 | 校验 `folder_already_bound`，提示项目名 |
| B2 | 文件夹内有 `.atoms-project.json` 但项目已删除 | 允许重新绑定；标记被覆盖 |
| B3 | 文件夹非空（有用户文件） | 允许；只新增 `runs/`、`README.md`、标记文件，不触碰其他内容 |
| B4 | 运行中文件夹被移走 | 当前写入失败转 `missing`；后续产出 `pending`；恢复后可补写 |
| B5 | 运行中磁盘写满 | `ENOSPC` → failed；提示清理空间后可重试 |
| B6 | 两个项目绑定同一路径 | 第二个被拒 |
| B7 | 手动输入相对路径 | 拒绝，提示使用绝对路径 |
| B8 | 符号链接指向允许根外 | `realpath` 后越界，拒绝 |
| B9 | 权限被系统收回（macOS 隐私设置） | `EACCES` → `not_writable`；提示去系统设置授权 |
| B10 | 项目删除后重建同名项目并绑定原文件夹 | 允许；旧产出仍在，新项目索引从新 Run 开始 |
| B11 | 重新绑定到新目录时旧目录不可访问 | 迁移跳过并提示；仅后续写入新目录 |
| B12 | 同一 Run 重试 | 复用原 run 目录，覆盖同名文件，不产生重复目录 |
| B13 | 产出内容为空 | 标记 `skipped`，不创建空文件 |
| B14 | 应用崩溃时正在写 | 临时文件残留；启动时清理 `*.tmp-*` 超过 1 小时的文件 |
| B15 | 定时任务触发时目录异常 | `ScheduleRun.failed`，不创建 Run，不调用模型 |
| B16 | 用户在系统对话框中取消选择 | 返回 204，表单保持原值 |

---

## 13. 实施计划（约 3 周）

| 阶段 | 周期 | 交付 | 出口 |
|---|---|---|---|
| D1 侧栏与项目 | 第 1–3 天 | 侧栏项目列表、双 `+`、项目态切换 | AC-01 ~ AC-03 |
| D2 文件夹绑定 | 第 4–6 天 | 目录选择接口、校验、标记、权限状态机、重新校验 | AC-04 ~ AC-06、AC-10 ~ AC-12 |
| D3 产出落盘 | 第 7–9 天 | Artifact 生成、原子写、命名与目录、README、状态行 | AC-07 ~ AC-09 |
| D4 失败与补写 | 第 10–11 天 | 错误分类、重试、降级、补写、迁移、留存 | AC-13 ~ AC-16 |
| D5 其余功能回归 | 第 12–13 天 | 消息流、附件、上下文、定时任务联动 | AC-17 ~ AC-18 |
| D6 视觉与演示 | 第 14–15 天 | 响应式、横幅、抽屉、V-01 ~ V-08 走查 | 全量 |

**相对 v2.3 增加约 3 天**：目录绑定与校验 2 天、产出落盘与失败处理 2 天，部分与 D5 缓冲重叠。

---

## 14. 风险与限制

| 风险 | 影响 | 处理 |
|---|---|---|
| 运行时写盘依赖本机部署 | 纯 Web 部署不可用 | 明确 Demo 为本地应用；浏览器 FSA 列入延期 |
| 系统目录对话框跨平台差异 | Linux 无 zenity 时失败 | 退化为手动输入路径 + 校验 |
| 用户文件夹结构被自行修改 | 标记失效 | `replaced` 状态 + 重新绑定；不自动修复 |
| 磁盘满/权限变化 | 产出缺失 | 分类错误 + 补写；数据库始终保留内容 |
| 严格阻断影响演示流畅 | 权限异常时无法继续 | 横幅一键「重新绑定」；历史只读可看 |
| 删除项目不删文件可能留下残留 | 磁盘占用 | 明确文案；提供「在文件管理器中打开」由用户自行清理 |

---

*v2.4 在 v2.3 基础上只增加「项目列表 + 本地文件夹绑定 + 产出落盘」一条链路；附件、上下文、消息流、五角色与定时任务其余语义不变。*
