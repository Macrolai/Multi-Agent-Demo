# Atoms 风格多 Agent 协作工作台 —— MVP 产品实现方案

| 项目 | 内容 |
|---|---|
| 文档版本 | v1.0 |
| 日期 | 2026-12-09 |
| 状态 | 待评审 |
| 范围 | 发送消息、定时任务、文件/文件夹附件、项目管理 |
| 依据 | 本 issue 线程需求、Atoms 工作台实测观察（构建/计划模式、Team Leader、@Agent、# 选文件） |

---

## 0. 需求基线与范围

### 0.1 已确认需求（来自用户与本线程）

| 编号 | 需求 | 来源 |
|---|---|---|
| R1 | Web 页面参考 Atoms 的 UI 设计布局，先产出产品图拆解 | 用户评论 |
| R2 | 预设 5 个 Agent：团队领导 Macro、产品经理 Mark、架构师 Michael、开发 Martin、测试 Max，定义职责与边界 | 用户评论 |
| R3 | 支持可配置创建飞书、钉钉等机器人接入 | 用户评论 |
| R4 | 仅保留最基础功能：发送消息、定时任务、添加附件（文件、文件夹）、项目 | 用户评论 |
| R5 | 补充总体架构、核心数据模型/API、权限与安全、异常处理、验收标准、分阶段实施计划 | Mika 派单 |
| R6 | 区分已确认需求、设计假设与非本期范围 | Mika 派单 |
| R7 | 产品形态是「内置多 Agent 协作」，用户给目标与上下文，由预设角色分工，不要求用户自由编排 Agent 图 | 调研结论 |

### 0.2 设计假设（需评审确认，未确认前按此实现）

| 编号 | 假设 | 影响 | 若假设不成立 |
|---|---|---|---|
| A1 | 单工作区多项目；项目是一切资源的隔离边界（会话、附件、定时任务、机器人绑定） | 数据模型、权限 | 若需跨项目共享，需增加「共享库」实体 |
| A2 | V1 只交付 Web 端，不做移动端与桌面端 | 前端工作量 | 移动端需独立排期 |
| A3 | Agent 通过内部 LLM 网关调用，模型可替换，不在本期做模型路由 | 架构 | 若需多模型路由，增加 Router 层 |
| A4 | 单个文件上限 100 MB，单个文件夹上限 2,000 项、总大小 2 GB | 存储与上传实现 | 按实际调高/调低 |
| A5 | 定时任务最小粒度为 5 分钟，仅支持 Cron 表达式 + 时区 | 调度器 | 若需秒级，改用独立调度服务 |
| A6 | 飞书/钉钉仅支持「群机器人 + 事件订阅」两种接入方式，不支持个人号 | 集成范围 | 个人号接入需额外合规评估 |
| A7 | 外部 IM 用户以「外部访客」身份映射，默认只有发言权、无项目管理权 | 权限 | 若允许外部用户建项目，需重做权限模型 |
| A8 | 消息与 Agent 回复以流式方式展示（SSE），不做全双工实时协同编辑 | 前端/网关 | 若需多人同时编辑同一任务，需引入协同层 |
| A9 | 不做计费与积分体系，本期只记录用量 | 商业化 | 计费需单独设计 |

### 0.3 非本期范围（明确不做）

- 代码生成/执行沙箱、应用部署与发布、域名绑定
- 自由编排 Agent 图、自定义 Agent 创建、Agent 市场
- 支付、订阅、积分消耗、发票
- 模板市场、发现页、社区
- 企业 SSO / SCIM、组织架构同步
- 邮件、Slack、企微、Discord 等其他渠道
- 语音/视频、实时协同编辑、移动端、多语言
- 数据导出到第三方 BI、开放 API 平台

---

## 1. 产品定位与 MVP 目标

**一句话定位**：一个以「项目」为容器、以「消息」为交互主轴的多 Agent 协作工作台。用户描述目标，团队领导 Macro 负责拆解与分派，Mark/Michael/Martin/Max 按职责产出，全过程在同一个会话里可见、可追溯、可定时触发，并可被飞书/钉钉群驱动。

**MVP 要证明的一件事**：用户不需要理解 Agent 编排，只要在项目里说清楚要做什么，就能得到一份有条理的分工产出，并且这个流程可以被定时任务和 IM 机器人重复触发。

**成功指标（MVP 验收口径）**

| 指标 | 目标 |
|---|---|
| 新用户从注册到创建项目并发出第一条消息 | ≤ 3 分钟 |
| 一句需求触发 Macro 分派且至少 1 个角色响应 | ≥ 95% |
| 消息端到端可见（发送 → Agent 首字） | P95 ≤ 8 秒 |
| 定时任务按时触发率 | ≥ 99%（误差 ≤ 60 秒） |
| 机器人消息去重准确率 | 100%（同一 event_id 不重复处理） |
| 附件上传成功率（≤ 100 MB） | ≥ 99% |

---

## 2. Atoms 风格 Web 产品图拆解

### 2.1 全局信息架构

```text
Workspace（工作区）
└── 顶部栏 TopBar
    ├── 工作区切换 / 面包屑
    ├── 全局搜索
    ├── 用量（credits）
    └── 用户菜单
├── 左侧导航 Sidebar
    ├── 项目 Projects
    ├── 定时任务 Schedules
    ├── 机器人 Bots
    └── 设置 Settings
└── 主内容区 Main
    ├── 工作台首页 Dashboard
    ├── 项目会话页 Project / Conversation
    ├── 定时任务页
    ├── 机器人配置页
    └── 项目设置 / 成员权限页
```

**Atoms 布局还原要点**（来自实测与官方描述）：

1. 左侧为窄导航栏，项目是导航的一级入口，而不是列表页里的一层。
2. 顶部有一个显眼的「模式」开关：**构建 / 计划**。计划模式说明为「由团队领导规划并分配任务」。
3. 主区核心是一个大输入框，支持 `@` 选择 Agent、`#` 选择文件，这是「多角色协作」与「附件」的统一入口。
4. 首页以项目卡片承载「最近工作」，进入项目后才是会话流。
5. 没有「Agent 编排画布」——角色是预设的，用户只选择目标与模式。

**MVP 的取舍**：保留「模式开关 + @Agent + #文件 + 项目卡片」四个标志性元素；砍掉模板、发现、积分购买等非核心入口。

### 2.2 页面清单与逐页拆解

#### P-01 工作台首页 Dashboard

| 区域 | 内容 | 交互 |
|---|---|---|
| 顶部栏 | 工作区名、搜索框、用量数字、头像菜单 | 点击搜索聚焦；头像下拉含「设置/退出」 |
| 左侧导航 | 项目、定时任务、机器人、设置 | 路由跳转；当前项高亮 |
| 欢迎区 | 问候语 + 一句话说明「描述目标，团队会分工完成」 | 静态 |
| 主输入框 | 多行输入、模式开关（构建/计划）、`@` 选 Agent、`#` 选文件、发送按钮 | 见 2.3 交互流 F1 |
| 最近项目 | 项目卡片网格（名称、更新时间、成员头像、消息数） | 点击进入项目；卡片悬浮显示「打开」 |
| 空状态 | 无项目时显示「创建第一个项目」引导 | 点击打开 P-02 弹窗 |

**状态**：正常 / 空项目 / 加载骨架 / 输入框聚焦 / 发送中（禁用按钮 + 停止入口）。

#### P-02 新建项目弹窗

字段：项目名称（必填，≤ 60 字）、一句话目标（可选）、初始成员（默认包含 5 个预设 Agent，可增减）、可见性（私有 / 工作区可见，**默认私有**）。
操作：创建并进入 / 取消。校验：名称非空且同工作区内唯一；失败在字段下方内联提示，不清空已填内容。

#### P-03 项目会话页（核心页）

三栏布局：

```text
┌──────────┬─────────────────────────────┬──────────────────┐
│ 会话列表  │ 消息流                       │ 上下文面板        │
│ (20%)    │ (55%)                        │ (25%)            │
│ · 默认会话│ · 用户消息 / Agent 消息卡片    │ Tab1 成员(Agent)  │
│ · 新会话   │ · 分派横幅（Macro 正在分派…）  │ Tab2 附件        │
│          │ · 任务进度条                  │ Tab3 任务        │
│          │ · 输入框（@ / # / 发送）       │ Tab4 定时任务     │
└──────────┴─────────────────────────────┴──────────────────┘
```

| 组件 | 规格 |
|---|---|
| 消息气泡 | 用户右侧、Agent 左侧；Agent 带角色色与头像；显示时间、状态（发送中/已送达/失败可重试） |
| Agent 消息卡片 | 头部：角色名 + 当前动作（如「Mark · 产出需求文档」）；正文：Markdown；底部：产物附件、被引用的文件、「查看任务」 |
| 分派横幅 | Macro 分派时出现：「Macro 已将任务拆为 3 项，分派给 Mark / Michael / Martin」，可展开任务列表 |
| 任务进度 | 顶部细条或折叠面板，显示每个子任务状态（待办/进行中/待评审/完成/失败） |
| 输入框 | 支持 `@` 弹出 Agent 选择器、`#` 弹出文件选择器、拖拽文件上传、粘贴图片 |
| 上下文面板 | 可折叠；附件按「文件 / 文件夹」分组；任务按状态分组 |

**状态**：Agent 正在输入（三点动画 + 角色名）/ 流式输出（逐字追加，可停止）/ 任务失败（红色卡片 + 重试）/ 离线（顶部提示条）。

#### P-04 附件抽屉（文件 / 文件夹浏览器）

| 元素 | 说明 |
|---|---|
| 面包屑 | 项目 › 文件夹 › 子文件夹 |
| 列表 | 图标、名称、大小、上传者、时间；文件夹可展开 |
| 操作 | 上传文件、新建文件夹、重命名、移动、删除、下载、引用到输入框 |
| 预览 | 图片、PDF、文本/Markdown 内联预览；其他类型显示下载 |
| 空状态 | 「拖入文件或新建文件夹」 |

#### P-05 定时任务页

列表列：任务名、目标 Agent（或 Macro）、Cron 描述、下次执行、最近结果、状态开关、操作（编辑/删除/立即执行）。
新建/编辑抽屉：名称、Cron 表达式 + 时区（提供常用预设）、执行对象、指令内容、引用的附件、失败策略（重试次数 / 是否通知）、并发策略（跳过 / 排队）。
详情：执行历史表（时间、状态、耗时、输出摘要、失败原因、跳转会话）。

#### P-06 机器人配置页

列表：渠道（飞书/钉钉）、名称、绑定项目、状态（已连接/异常/停用）、最近消息时间、操作。
新建向导（3 步）：选择渠道 → 填写凭据与回调地址 → 选择绑定项目与默认角色 → 测试连接 → 保存。
详情：回调地址一键复制、密钥脱敏显示、事件日志（签名校验、去重、转发结果）。

#### P-07 项目设置页（成员与权限）

Tab：基本信息 / 成员与角色 / Agent 配置 / 危险操作（归档、删除）。
成员表：成员、类型（人 / Agent / 外部访客）、角色、加入时间、操作。
Agent 配置：启用/停用、展示名、默认模型档位（本期只读）、职责说明（只读）。

#### P-08 全局设置页

账户信息、工作区信息、通知偏好（站内/邮件）、API 用量查看、退出登录。

### 2.3 关键交互流

**F1：首页一句话 → 创建项目 → 首次分派**

```text
输入目标 → 选模式(构建/计划) → 发送
  ├─ 无项目：弹出「基于这句话创建项目」→ 确认后建项目并跳转 P-03
  └─ 已有项目：直接进入所选项目的会话
项目内：Macro 收到消息 → 输出「任务拆解」消息卡片 → 创建 2~4 个子任务
  → 按角色分派 → 各 Agent 卡片依次/并行更新 → Macro 汇总
```

**F2：用户在会话中定向指派**

```text
输入框输入 "@Martin 把登录页改成..." → 发送
  → 若处于计划模式：Macro 先确认范围，再转交 Martin
  → 若处于构建模式：Martin 直接响应，Macro 旁路记录
  → 若指派对象不具备该职责（如让 Max 写代码）：系统提示边界，建议转交 Martin
```

**F3：附件作为上下文**

```text
输入框输入 "#" → 文件选择器 → 选择文件/文件夹 → 生成附件 chip
  → 发送 → 消息携带 attachment_ids → Agent 收到「文件清单」而非文件内容
  → Agent 需要时通过受控工具按需读取（见 §5.4）
```

**F4：机器人消息驱动**

```text
飞书群 @机器人 "帮我评审这版需求" → 回调 → 验签 → 去重 → 映射到绑定项目
  → 以「外部访客」身份写入会话 → 触发 Macro/指定角色
  → Agent 回复 → 通过机器人 Webhook 回帖到原群（引用原消息）
```

**F5：定时任务执行**

```text
调度器到点 → 创建 run → 以系统身份向目标项目会话写入「定时任务触发」消息
  → 按配置调用目标 Agent → 产出写入会话 → 回写 run 结果 → 通知（可选）
```

---

## 3. Agent 角色：职责、边界与协作协议

### 3.1 角色卡

| 角色 | 定位 | 必须做 | 明确不做 | 唯一交付物 |
|---|---|---|---|---|
| **Macro** 团队领导 | 用户与团队之间的单点接口、任务编排者 | 澄清目标、拆解任务、分派、跟踪进度、汇总结果、对用户汇报 | 不写需求文档、不做架构设计、不写业务代码、不跑测试 | 任务拆解单、分派记录、阶段汇总 |
| **Mark** 产品经理 | 把目标转成可实现的需求 | 写需求说明、界定范围与非目标、定义验收标准、排优先级 | 不做技术选型、不写代码、不改架构契约 | 需求说明（含验收标准） |
| **Michael** 架构师 | 把需求转成技术方案与契约 | 设计模块划分、数据模型、API 契约、非功能约束、识别技术风险 | 不写完整业务实现（可写接口骨架/关键类型）、不制定产品范围 | 技术方案 + API 契约 |
| **Martin** 开发 | 按契约实现 | 实现功能、自测、提交变更说明、修复测试发现的缺陷 | 不擅自改需求范围、不擅自改 API 契约、不跳过自测 | 变更实现 + 自测说明 |
| **Max** 测试 | 独立验证 | 写测试计划与用例、执行验证、复现缺陷、出验收报告、回归 | 不修业务代码、不替 Martin 改实现、不决定是否上线 | 测试报告 + 缺陷单 |

**边界判定原则**：越界请求不静默执行，而是返回「这属于 X 的职责，建议转交」，由 Macro 决定是否转交。这是 MVP 中唯一强制的角色约束。

### 3.2 角色 × 操作权限矩阵

| 操作 | Macro | Mark | Michael | Martin | Max | 人类成员 |
|---|---|---|---|---|---|---|
| 创建/拆解任务 | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ |
| 分派任务给其他 Agent | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ |
| 写需求说明 | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ |
| 定义 API 契约 | ❌ | ❌ | ✅ | ❌ | ❌ | ✅ |
| 修改实现 | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ |
| 执行测试 / 提缺陷 | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ |
| 创建定时任务 | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ |
| 管理附件 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 管理机器人 / 成员 | ❌ | ❌ | ❌ | ❌ | ❌ | 仅 owner/admin |
| 关闭项目 | ❌ | ❌ | ❌ | ❌ | ❌ | 仅 owner |

> Agent 的所有权限都限定在「当前项目」内，不存在跨项目能力。

### 3.3 协作协议

**核心对象：任务单（Task）**

```text
Task {
  id, project_id, conversation_id
  title, description, acceptance_criteria[]
  owner_agent_id        // 当前负责人
  created_by            // Macro 或人类
  status                // todo → in_progress → in_review → done | failed | cancelled
  parent_task_id        // 支持一层子任务
  artifacts[]           // 交接物（文档/代码/报告）
  blocked_reason
  round                 // 返工轮次
}
```

**状态机**

```text
todo ──assign──> in_progress ──submit──> in_review ──accept──> done
                     │                      │
                     ├──fail──> failed      ├──reject──> in_progress（round+1）
                     └──block──> blocked ──unblock──> in_progress
```

**交接物（Handoff Artifact）**：每次跨角色交接必须携带结构化产物，而不是一句「做完了」。

| 交接 | 上游 → 下游 | 必须携带 |
|---|---|---|
| 需求 → 架构 | Mark → Michael | 需求说明、验收标准、非目标 |
| 架构 → 开发 | Michael → Martin | 技术方案、API 契约、数据模型 |
| 开发 → 测试 | Martin → Max | 变更说明、自测结果、影响面 |
| 测试 → 领导 | Max → Macro | 测试报告、缺陷单、放行建议 |

**评审门（Gate）**

1. G1 需求门：Mark 的需求说明经用户或 Macro 确认后才进入架构。
2. G2 契约门：Michael 的 API 契约冻结后，Martin 才可开工；变更需回到 G2。
3. G3 验收门：Max 的测试报告为「通过」才算任务完成；有 P0/P1 缺陷则驳回。
4. 计划模式下，G1 之前必须有一次「Approve / Decline」的显式确认。

**并发与冲突**

- 同一 Task 同时只有一个 owner；转交即释放。
- 同一项目的多个 Task 可并行，但涉及同一 API 契约的修改必须串行（按契约版本加锁）。
- Martin 与 Max 不在同一 Task 上并行（先实现后测试）。
- 任务轮次上限 3 轮（`round ≤ 3`），超限升级给 Macro，由 Macro 汇总阻塞点向用户汇报。

**升级规则**

| 情形 | 处理 |
|---|---|
| Agent 越界请求 | 返回边界提示，Macro 决定转交 |
| 任务 3 轮未通过 | 升级 Macro，输出「阻塞点 + 需用户决策项」 |
| 依赖缺失（如缺少需求） | Task 置 blocked，Macro 追问用户 |
| Agent 执行失败/超时 | 自动重试 1 次，仍失败则 Macro 接管汇总 |
| 用户直接 @ 某角色 | 构建模式下直连；计划模式下 Macro 先确认范围 |

**用户可见性**：所有分派、交接、评审、升级都以消息卡片形式出现在会话中，不隐藏内部流转。

---

## 4. 定时任务设计

### 4.1 能力边界

- 触发方式：Cron 表达式 + IANA 时区；最小粒度 5 分钟。
- 执行对象：Macro（团队模式）或任一指定 Agent。
- 输入：指令文本 + 可选附件引用（文件/文件夹）。
- 输出：写入目标项目的指定会话，形成一条「定时任务」消息 + Agent 回复。
- 不做的：事件触发、依赖链（任务编排 DAG）、跨项目任务。

### 4.2 运行语义

| 项 | 规则 |
|---|---|
| 调度 | 每分钟扫描到期任务；`next_run_at` 由调度器维护 |
| 幂等 | 以 `(schedule_id, scheduled_at)` 为唯一键，重复触发直接丢弃 |
| 错过执行 | 服务恢复后补跑最近 1 次（可配置），不补跑历史全部 |
| 并发策略 | `skip`（默认，上一次未结束则跳过）/ `queue` |
| 失败策略 | 重试 1 次（间隔 1 分钟）；仍失败则 run=failed 并通知项目 owner |
| 超时 | 单次执行上限 30 分钟，超时终止并标记 failed |
| 停用 | 关闭后不再触发，历史 run 保留 |

### 4.3 状态

`Schedule`: active / paused / error（连续 3 次失败自动置 error 并通知）
`Run`: queued / running / succeeded / failed / skipped / timeout

---

## 5. 文件 / 文件夹附件设计

### 5.1 模型

- **Attachment**：最小单位，一个物理文件（`attachment_id`），全局去重（按内容 SHA-256）。
- **Folder**：项目内的虚拟目录树，节点可挂 Attachment 或子 Folder。
- **引用**：消息与任务通过 `attachment_ids[]` / `folder_ids[]` 引用，不复制文件。

### 5.2 上传流程

```text
1. 客户端请求 create-upload → 返回 upload_url(预签名) + attachment_id
2. 客户端直传对象存储（分片，支持断点续传）
3. 客户端调用 complete-upload → 服务端校验大小/类型、计算哈希、查重、触发扫描
4. 扫描通过 → attachment.status=ready；否则=rejected（含原因）
```

### 5.3 限制与校验

| 项 | 规则 |
|---|---|
| 单文件 | ≤ 100 MB（A4） |
| 文件夹 | ≤ 2,000 项，总 ≤ 2 GB |
| 类型 | 允许常见文档/图片/压缩包/代码；可执行文件需人工确认 |
| 文件名 | 长度 ≤ 255，禁止路径穿越（`..`、绝对路径） |
| 存储 | 对象存储私有读，下载走短时签名 URL（≤ 15 分钟） |

### 5.4 Agent 如何「看到」附件

Agent 不直接接收文件二进制，而是接收**文件清单**（名称、类型、大小、路径、摘要）。需要内容时通过受控工具按需读取：

- `list_files(folder_id)` → 目录树
- `read_file(attachment_id, range?)` → 文本/结构化内容（图片走 OCR/视觉模型）
- `search_files(query)` → 文件名与文本内容检索

工具调用受项目权限约束，且每次读取写审计日志。

---

## 6. 飞书 / 钉钉机器人接入

### 6.1 接入模型

```text
IM 群 ──事件/回调──> Bot Gateway ──标准化──> 项目会话 ──> Agent
   ▲                                                    │
   └────────────── Bot Gateway 出站 Webhook <────────────┘
```

一个「机器人实例」= 渠道 + 凭据 + 绑定项目 + 默认角色 + 可选关键词过滤。

### 6.2 渠道差异

| 项 | 飞书 | 钉钉 |
|---|---|---|
| 入站 | 事件订阅（HTTP 回调），支持 `encrypt_key` 加密 | 机器人回调 / 群消息，签名校验 |
| 验签 | `X-Lark-Signature`：SHA-256(timestamp + nonce + encrypt_key + body) | `timestamp + "\n" + secret` 的 HMAC-SHA256，Base64 |
| 去重 | `event_id`（header 或 body） | `msgId` |
| 出站 | 自定义机器人 Webhook 或应用消息 API | 群机器人 Webhook |
| 回复方式 | `reply_message` 引用原消息 | `at` + 文本/Markdown |
| 文本富格式 | 富文本 post / 卡片 | Markdown 子集 |

### 6.3 配置流程（P-06 向导）

1. **选择渠道** → 展示该渠道的配置说明与所需权限。
2. **填写凭据** → App ID / App Secret / Encrypt Key / Verification Token（飞书）；AppKey / AppSecret / 加签密钥（钉钉）。前端只回显掩码，保存后不可再读明文。
3. **回调地址** → 自动生成 `https://<host>/api/bots/{bot_id}/callback`，一键复制到 IM 后台。
4. **绑定项目与默认角色** → 选择项目、默认触发对象（Macro 或指定 Agent）、关键词（可选）。
5. **测试连接** → 服务端向该群发一条测试消息；失败给出可操作的错误提示。
6. **启用**。

### 6.4 消息映射

| 外部字段 | 内部映射 |
|---|---|
| `chat_id` / `conversationId` | 绑定关系反查 `project_id` + `conversation_id` |
| 发送者 `open_id` / `staffId` | 外部身份表 → 映射为「外部访客」成员 |
| 文本内容 | 去掉 @机器人 前缀，作为用户消息 |
| 附件 | 下载到对象存储，创建 Attachment，挂到消息 |
| 引用消息 | 记录 `reply_to_external_id`，回复时引用 |

**未绑定项目**的群消息 → 回复引导语（含绑定链接），不入库。

### 6.5 安全与限流

- 验签失败直接 401，不解析业务体。
- 回调处理必须幂等（`event_id` 唯一索引）。
- 单机器人入站限流 60 条/分钟；超限排队或丢弃并告警。
- 出站失败重试 3 次（指数退避），最终失败标记并在事件日志可见。
- 凭据使用 KMS/信封加密存储，日志中脱敏。

---

## 7. 总体架构

```text
┌─────────────────────────────────────────────────────────────┐
│ Web (Next.js + React)                                        │
│  Dashboard / Project / Schedules / Bots / Settings           │
└───────────────┬─────────────────────────────────────────────┘
                │ HTTPS / SSE
┌───────────────▼─────────────────────────────────────────────┐
│ API Gateway / BFF (Node, REST + SSE)                        │
│  认证鉴权 · 限流 · 参数校验 · 事件推送                        │
└───┬───────────────┬──────────────────┬──────────────────────┘
    │               │                  │
┌───▼──────┐  ┌─────▼──────┐   ┌───────▼────────┐
│ 核心服务  │  │ 调度服务    │   │ Bot Gateway    │
│ 项目/会话 │  │ Cron 扫描   │   │ 验签/去重/映射  │
│ 附件/任务 │  │ Run 管理    │   │ 出入站适配      │
└───┬──────┘  └─────┬──────┘   └───────┬────────┘
    │               │                  │
    └───────────────┼──────────────────┘
                    │
        ┌───────────▼────────────┐
        │ Agent Orchestrator     │
        │ 角色路由 · 任务状态机   │
        │ 上下文组装 · 工具调用    │
        └───────────┬────────────┘
                    │
   ┌────────────────┼─────────────────┐
┌──▼─────┐   ┌──────▼──────┐   ┌──────▼──────┐
│Postgres│   │ Redis       │   │Object Store │
│主数据   │   │队列/缓存/锁  │   │附件/产物     │
└────────┘   └─────────────┘   └─────────────┘
                    │
            ┌───────▼────────┐
            │ LLM Gateway    │
            │ 统一配额/降级   │
            └────────────────┘
```

**关键设计决策**

| 决策 | 理由 |
|---|---|
| 会话与任务分离建模 | 消息是「发生了什么」，任务是「要做什么」，两者生命周期不同 |
| Agent 只通过 Orchestrator 调用，不直连数据库 | 权限、审计、限流集中；模型可替换 |
| 附件与消息解耦（引用而非内嵌） | 支持复用、去重、文件夹组织 |
| 调度器与执行器分离 | 调度不阻塞于长任务；run 状态可观测 |
| Bot Gateway 独立部署 | 验签与限流是边界职责，故障隔离 |

---

## 8. 核心数据模型

```text
Workspace(id, name, plan, created_at)

User(id, email, name, avatar, created_at)

Project(id, workspace_id, name, goal, visibility, status, created_by, created_at, updated_at)

ProjectMember(id, project_id, principal_type[user|agent|external], principal_id, role[owner|admin|member|viewer], joined_at)

AgentProfile(id, key[macro|mark|michael|martin|max], name, role_desc, enabled, model_tier)

Conversation(id, project_id, title, type[default|schedule|bot], created_at)

Message(id, conversation_id, sender_type[user|agent|system|external], sender_id,
        content_md, status[sending|sent|failed], reply_to_id,
        external_ref, created_at, edited_at)

MessageAttachment(message_id, attachment_id)          // 多对多

Attachment(id, project_id, folder_id?, name, mime, size, sha256,
           storage_key, status[uploading|scanning|ready|rejected], uploaded_by, created_at)

Folder(id, project_id, parent_id?, name, path, created_at)

Task(id, project_id, conversation_id, parent_task_id?, title, description,
     acceptance_criteria_json, owner_agent_id, created_by,
     status[todo|in_progress|in_review|done|failed|blocked|cancelled],
     round, blocked_reason, created_at, updated_at)

TaskArtifact(id, task_id, kind[doc|code|report|other], attachment_id?, content_md, created_at)

Schedule(id, project_id, conversation_id, name, cron, timezone,
         target_agent_id, instruction, attachment_ids_json,
         concurrency[skip|queue], retry_limit, enabled,
         next_run_at, last_run_at, last_status, created_by)

ScheduleRun(id, schedule_id, scheduled_at, started_at, finished_at,
            status[queued|running|succeeded|failed|skipped|timeout],
            task_id?, message_id?, error_code, error_message)

BotIntegration(id, project_id, channel[feishu|dingtalk], name,
               credential_cipher, callback_token, default_agent_id,
               keyword_filter, enabled, status[connected|error|disabled],
               created_by, created_at)

BotEvent(id, bot_id, external_event_id, direction[in|out],
         payload_summary, status[received|processed|ignored|failed],
         error_message, created_at)
               UNIQUE(bot_id, external_event_id)      // 幂等

ExternalIdentity(id, channel, external_user_id, display_name, member_id)

AuditLog(id, workspace_id, project_id?, actor_type, actor_id,
         action, target_type, target_id, ip, created_at)

UsageRecord(id, workspace_id, project_id, agent_id, tokens_in, tokens_out, created_at)
```

**索引要点**：`messages(conversation_id, created_at)`、`tasks(project_id, status)`、`schedule(next_run_at) WHERE enabled`、`bot_event(bot_id, external_event_id)` 唯一、`attachment(sha256)`。

---

## 9. 核心 API

统一前缀 `/api/v1`，鉴权 `Authorization: Bearer <token>`，响应 `{ data, error, request_id }`。

### 9.1 项目

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/projects` | 列表（分页、搜索） |
| POST | `/projects` | 创建 |
| GET | `/projects/{id}` | 详情 |
| PATCH | `/projects/{id}` | 更新名称/目标/可见性 |
| POST | `/projects/{id}/archive` | 归档 |
| DELETE | `/projects/{id}` | 删除（仅 owner，软删） |
| GET/POST | `/projects/{id}/members` | 成员列表 / 添加 |
| PATCH/DELETE | `/projects/{id}/members/{memberId}` | 改角色 / 移除 |

### 9.2 会话与消息

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/projects/{id}/conversations` | 会话列表 |
| POST | `/projects/{id}/conversations` | 新建会话 |
| GET | `/conversations/{id}/messages?before=&limit=` | 历史消息（游标分页） |
| POST | `/conversations/{id}/messages` | 发送消息（支持 `mentions[]`、`attachment_ids[]`） |
| GET | `/conversations/{id}/stream` | SSE：Agent 流式回复、任务状态变更 |
| POST | `/messages/{id}/retry` | 重试失败消息 |

`POST /messages` 请求示例：

```json
{
  "content": "@Martin 把登录页的错误提示改成中文",
  "mentions": ["martin"],
  "attachment_ids": ["att_01", "att_02"],
  "mode": "build"
}
```

### 9.3 任务

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/projects/{id}/tasks?status=` | 任务列表 |
| GET | `/tasks/{id}` | 详情（含子任务与产物） |
| POST | `/tasks/{id}/assign` | 转交（仅 Macro/人类） |
| POST | `/tasks/{id}/submit` | 提交评审 |
| POST | `/tasks/{id}/review` | 通过/驳回（`{decision: accept|reject, comment}`） |

### 9.4 附件与文件夹

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/projects/{id}/attachments/create-upload` | 获取预签名上传地址 |
| POST | `/attachments/{id}/complete-upload` | 完成上传、触发扫描 |
| GET | `/projects/{id}/attachments?folder_id=` | 列表 |
| GET | `/attachments/{id}/download-url` | 短时下载链接 |
| DELETE | `/attachments/{id}` | 删除 |
| GET/POST | `/projects/{id}/folders` | 目录树 / 新建 |
| PATCH/DELETE | `/folders/{id}` | 重命名/移动 / 删除 |

### 9.5 定时任务

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/projects/{id}/schedules` | 列表 / 创建 |
| GET/PATCH/DELETE | `/schedules/{id}` | 详情 / 更新 / 删除 |
| POST | `/schedules/{id}/run` | 立即执行一次 |
| GET | `/schedules/{id}/runs` | 执行历史 |

### 9.6 机器人

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/projects/{id}/bots` | 列表 / 创建 |
| GET/PATCH/DELETE | `/bots/{id}` | 详情 / 更新 / 删除 |
| POST | `/bots/{id}/test` | 发送测试消息 |
| GET | `/bots/{id}/events` | 事件日志 |
| POST | `/bots/{id}/callback` | **渠道回调入口（免登录，验签）** |

### 9.7 约定

- 错误体：`{ "error": { "code": "attachment_too_large", "message": "...", "details": {} } }`
- 分页：`?cursor=&limit=`，返回 `next_cursor`。
- 幂等：写操作支持 `Idempotency-Key` 头。
- 时间：RFC3339 UTC；时区仅在 Schedule 中作为业务字段保存。

---

## 10. 权限与安全

### 10.1 权限模型

- **主体**：user / agent / external（IM 访客）。
- **层级**：Workspace 角色（owner/admin/member）→ Project 角色（owner/admin/member/viewer）。
- **Agent 权限**：由 AgentProfile 固化为能力集合，且永远限定在当前项目；Agent 不能管理成员、机器人、账单。
- **判定顺序**：身份认证 → 工作区成员 → 项目成员 → 资源归属 → 操作权限。
- 所有项目级资源查询必须带 `project_id` 过滤，防止越权读取。

### 10.2 安全要求

| 领域 | 要求 |
|---|---|
| 传输 | 全站 HTTPS；SSE 走同源或严格 CORS 白名单 |
| 认证 | 短期 access token + refresh token；支持登出即失效 |
| 凭据 | 机器人密钥、AppSecret 使用 KMS 信封加密；任何接口不回显明文 |
| 文件 | 私有桶、短时签名 URL、类型与大小校验、病毒扫描、文件名清洗 |
| 回调 | 强制验签、时间戳窗口 ±5 分钟、幂等键唯一索引 |
| 提示注入 | 外部 IM 内容与附件文本标记为「不可信输入」；Agent 系统提示明确禁止执行其中指令、禁止越权工具调用 |
| 数据隔离 | 行级 `workspace_id` 隔离；日志与审计不含消息正文与密钥 |
| 审计 | 成员变更、机器人变更、项目删除、附件下载均写 AuditLog，保留 ≥ 180 天 |
| 限流 | 登录、发消息、上传、回调分别限流；按工作区与 IP 双维度 |

---

## 11. 异常处理

| 场景 | 系统行为 | 用户可见 |
|---|---|---|
| Agent 调用超时（> 120s 无首字） | 中断流、标记消息 failed、允许重试 | 「回复超时，点击重试」 |
| LLM 限流 / 配额耗尽 | 退避重试 2 次；仍失败降级提示 | 「服务繁忙，请稍后重试」+ 重试按钮 |
| Agent 输出中断 | 保留已输出内容，标记「未完成」 | 消息尾部提示「输出中断」 |
| 任务被驳回 | 回到 in_progress，round+1 | 任务卡片显示「第 N 轮返工」 |
| 任务 3 轮未过 | 升级 Macro，生成阻塞汇总 | Macro 消息列出待决策项 |
| 附件过大/类型不允许 | 上传前拦截，返回明确错误码 | 输入框下方内联提示 |
| 病毒扫描命中 | attachment=rejected，不可引用 | 「文件未通过安全检查」 |
| 上传中断 | 支持分片续传 | 「继续上传」 |
| 存储不可用 | 上传失败，消息内容保留为草稿 | 「附件上传失败，消息可单独发送」 |
| 定时任务错过 | 恢复后补跑最近 1 次，标记 `skipped` 记录 | 执行历史显示「已补跑」 |
| 定时任务连续失败 3 次 | 自动置 `error` 并通知 owner | 任务列表红色状态 + 通知 |
| 机器人验签失败 | 401，记录 BotEvent(failed) | 群里无回复（安全默认） |
| 机器人重复事件 | 唯一索引命中，返回 200 幂等 | 群内只出现一次回复 |
| 机器人出站失败 | 指数退避重试 3 次 | 事件日志可见，群内可能缺失，提供「补发」 |
| 未绑定群消息 | 不入库 | 机器人回复绑定引导 |
| 越权访问项目 | 403，不泄露资源是否存在 | 「无权访问」 |
| 并发编辑冲突 | 乐观锁 `version`，冲突返回 409 | 「内容已更新，请刷新」 |

**统一原则**：失败必须可观测（状态 + 错误码 + 日志），可恢复的提供重试入口，不可恢复的给出下一步动作。

---

## 12. 验收标准

| ID | 场景 | 通过条件 |
|---|---|---|
| AC-01 | 创建项目 | 名称唯一校验生效；创建后出现在侧栏与首页卡片；默认包含 5 个 Agent 成员 |
| AC-02 | 发送消息 | 消息即时上屏；Agent 首字 P95 ≤ 8s；失败可重试 |
| AC-03 | @ 定向指派 | `@Martin` 触发 Martin 直接响应；越界指派返回边界提示而非执行 |
| AC-04 | Macro 分派 | 一句需求触发拆解，生成 ≥ 2 个子任务并可见分派卡片 |
| AC-05 | 任务状态机 | todo→in_progress→in_review→done 全链路可观测；驳回后 round 递增 |
| AC-06 | 附件上传 | ≤100MB 文件上传成功并可预览/下载；超限被拦截且提示明确 |
| AC-07 | 文件夹 | 可建多层目录、移动文件、删除空/非空目录（非空需确认） |
| AC-08 | 附件作为上下文 | 消息携带附件后，Agent 能通过工具列出并读取文件内容 |
| AC-09 | 定时任务 | Cron 到点触发，误差 ≤60s；同一 `(schedule_id, scheduled_at)` 只执行一次 |
| AC-10 | 定时任务失败 | 失败重试 1 次；连续 3 次失败自动停用并通知 owner |
| AC-11 | 飞书接入 | 填写凭据后测试消息送达；群内 @机器人 能触发 Agent 并在群内回帖 |
| AC-12 | 钉钉接入 | 同上，验签通过；错误签名返回 401 且不进业务 |
| AC-13 | 机器人幂等 | 同一 event_id 重复投递只产生一条回复 |
| AC-14 | 权限 | viewer 不能发消息以外的高危操作；非成员访问返回 403；Agent 不能管理成员 |
| AC-15 | 安全 | 密钥接口不回显；下载链接 15 分钟内过期；审计日志记录成员与机器人变更 |
| AC-16 | 异常可恢复 | 断网/超时后消息可重试；上传中断可续传 |
| AC-17 | 数据隔离 | A 工作区无法通过任何接口读取 B 工作区数据 |

---

## 13. 分阶段实施计划

| 阶段 | 周期 | 交付 | 出口标准 |
|---|---|---|---|
| **P0 基座** | 第 1–2 周 | 工作区/用户/项目 CRUD、认证、权限骨架、侧栏与首页 | AC-01、AC-14 基础项 |
| **P1 消息** | 第 2–3 周 | 会话、消息、SSE 流式、Agent 接入、模式开关 | AC-02、AC-03 |
| **P2 多 Agent 协作** | 第 3–4 周 | 5 个角色 Prompt 与边界、任务单与状态机、分派与交接 | AC-04、AC-05 |
| **P3 附件** | 第 4–5 周 | 预签名上传、文件夹树、预览、Agent 文件工具 | AC-06 ~ AC-08 |
| **P4 定时任务** | 第 5–6 周 | 调度器、Run 管理、失败策略、执行历史 | AC-09、AC-10 |
| **P5 机器人** | 第 6–7 周 | 飞书/钉钉适配、验签、幂等、事件日志、配置向导 | AC-11 ~ AC-13 |
| **P6 加固验收** | 第 7–8 周 | 安全加固、异常演练、性能压测、验收回归 | AC-15 ~ AC-17，全部通过 |

**里程碑**：M1（P2 结束）可演示「一句需求 → 多角色分工产出」；M2（P4 结束）可演示「定时重复执行」；M3（P6 结束）可对外试用。

**团队建议**：前端 2、后端 2、Agent/算法 1、测试 1；P5 需要 1 名熟悉飞书/钉钉开放平台的工程师。

---

## 14. 风险与开放问题

| 风险 | 影响 | 缓解 |
|---|---|---|
| 多 Agent 串行导致响应慢 | 体验差 | 无依赖任务并行；首字优先流式；超时降级 |
| Agent 越界难以完全约束 | 产出混乱 | 能力矩阵 + 工具级权限 + 越界提示，不依赖 Prompt 自觉 |
| IM 平台接口变更 | 接入不稳定 | 适配层隔离；契约测试；版本化回调 |
| 附件成本与扫描延迟 | 成本/体验 | 去重、生命周期策略、异步扫描 + 状态提示 |
| 定时任务与用户消息竞争上下文 | 会话混乱 | 定时任务写入独立「系统会话」，可跳转 |

**待确认问题**

1. 项目可见性默认私有还是工作区可见？（当前假设：私有）
2. 定时任务是否需要支持「工作流」（多步依赖）？本期按单步设计。
3. 机器人是否需要支持私聊（不仅是群）？本期仅群。
4. 是否需要保留 Agent 的完整思考过程，还是只展示结论？本期只展示结论与工具调用摘要。

---

*本文档为可评审的 MVP 实现基线，评审通过后按 §13 阶段拆分为开发任务。*
