export type AgentKey = "macro" | "mark" | "michael" | "martin" | "max";

export const AGENTS: Record<
  AgentKey,
  {
    key: AgentKey;
    name: string;
    role: string;
    color: string;
    purpose: string;
    /** Sample request shown in the global composer, aligned with the role's actual output. */
    hint: string;
  }
> = {
  macro: {
    key: "macro",
    name: "Macro",
    role: "拆解与协调",
    color: "#425ce1",
    purpose: "计划与汇总",
    hint: "直接描述目标，Macro 会拆解任务并汇总结果",
  },
  mark: {
    key: "mark",
    name: "Mark",
    role: "产品与需求",
    color: "#8a5cf6",
    purpose: "需求说明",
    hint: "把目标整理成一页可验收的需求说明",
  },
  michael: {
    key: "michael",
    name: "Michael",
    role: "架构与技术方案",
    color: "#0e8a8a",
    purpose: "技术方案",
    hint: "给出页面结构与接口约定的技术方案",
  },
  martin: {
    key: "martin",
    name: "Martin",
    role: "实现与交付",
    color: "#c26a1f",
    purpose: "实现说明",
    hint: "把方案拆成可执行、可自测的实现步骤",
  },
  max: {
    key: "max",
    name: "Max",
    role: "测试与质量",
    color: "#2f7d4f",
    purpose: "测试报告",
    hint: "列出测试计划、回归范围与风险",
  },
};

export const WORKER_ORDER: Exclude<AgentKey, "macro">[] = [
  "mark",
  "michael",
  "martin",
  "max",
];

/** Display order for the per-agent hints in the global composer. */
export const AGENT_HINT_ORDER: AgentKey[] = ["macro", ...WORKER_ORDER];

/**
 * Text shown for a hint. Macro is the implicit orchestrator, so its hint works
 * without a mention; worker hints show the direct @mention.
 */
export function agentHintText(key: AgentKey): string {
  return key === "macro" ? AGENTS[key].hint : `@${AGENTS[key].name} ${AGENTS[key].hint}`;
}

export interface PlannedTask {
  assigneeKey: Exclude<AgentKey, "macro">;
  title: string;
  purpose: string;
  fileName: string;
}

const TASK_TITLES: Record<Exclude<AgentKey, "macro">, string> = {
  mark: "梳理需求与验收标准",
  michael: "给出页面与数据方案",
  martin: "整理实现步骤与自测结论",
  max: "制定测试计划与风险清单",
};

export function isAgentKey(value: string): value is AgentKey {
  return value === "macro" || WORKER_ORDER.includes(value as Exclude<AgentKey, "macro">);
}

export function directMention(input: string): Exclude<AgentKey, "macro"> | null {
  // Mentions may be inserted anywhere in the composer text, not only at the start.
  const match = input.match(/@(mark|michael|martin|max)\b/i);
  if (!match) return null;
  return match[1].toLowerCase() as Exclude<AgentKey, "macro">;
}

/** Deterministic demo planning: a direct @mention runs one role, otherwise 2–4 tasks. */
export function planRun(input: string): {
  kind: "direct" | "decompose" | "answer";
  tasks: PlannedTask[];
} {
  const mention = directMention(input);
  if (mention) {
    return {
      kind: "direct",
      tasks: [
        {
          assigneeKey: mention,
          title: `直接回应：${TASK_TITLES[mention]}`,
          purpose: AGENTS[mention].purpose,
          fileName: `${AGENTS[mention].name.toLowerCase()}-${purposeSlug(mention)}.md`,
        },
      ],
    };
  }

  const trimmed = input.trim();
  if (trimmed.length < 10 && /[?？吗呢]$/.test(trimmed)) {
    return { kind: "answer", tasks: [] };
  }

  const keys: Exclude<AgentKey, "macro">[] =
    trimmed.length < 24 ? ["mark", "michael", "martin"] : WORKER_ORDER;
  return {
    kind: "decompose",
    tasks: keys.map((key) => ({
      assigneeKey: key,
      title: TASK_TITLES[key],
      purpose: AGENTS[key].purpose,
      fileName: `${String(keys.indexOf(key) + 1).padStart(2, "0")}-${key}-${purposeSlug(key)}.md`,
    })),
  };
}

function purposeSlug(key: Exclude<AgentKey, "macro">): string {
  return {
    mark: "需求说明",
    michael: "技术方案",
    martin: "实现说明",
    max: "测试报告",
  }[key];
}

/** Role guard (plan §8.1): reply with a boundary hint instead of doing out-of-scope work. */
export function roleBoundary(agent: Exclude<AgentKey, "macro">, input: string): string | null {
  const goal = input.toLowerCase();
  if (agent === "max" && /(实现|写代码|写实现|开发|改代码)/.test(goal)) {
    return [
      "## 边界说明",
      "",
      "我是 Max，负责测试与质量，不直接写实现，也不修改 Martin 的代码。",
      "",
      "建议：这次实现交给 Martin；完成后我可以补一份测试计划，覆盖登录页的布局、错误态与回归风险。",
    ].join("\n");
  }
  if (agent === "mark" && /(写实现|技术方案|接口设计)/.test(goal)) {
    return [
      "## 边界说明",
      "",
      "我是 Mark，负责需求与验收标准，不负责技术方案或实现。",
      "",
      "建议：技术方案交给 Michael，实现交给 Martin。",
    ].join("\n");
  }
  if (agent === "michael" && /(测试用例|测试报告)/.test(goal)) {
    return [
      "## 边界说明",
      "",
      "我是 Michael，负责架构与技术方案，不负责测试执行。",
      "",
      "建议：测试计划与报告交给 Max。",
    ].join("\n");
  }
  if (agent === "martin" && /(需求范围|验收标准)/.test(goal)) {
    return [
      "## 边界说明",
      "",
      "我是 Martin，负责实现与交付，不修改需求范围。",
      "",
      "建议：需求与验收标准由 Mark 维护。",
    ].join("\n");
  }
  return null;
}

export interface ProjectContext {
  name: string;
  description: string | null;
  folderPath: string;
}

/** Deterministic offline fallback used when no LLM gateway is configured. */
function generateAgentMarkdownCore(
  agent: Exclude<AgentKey, "macro">,
  goal: string,
  project: ProjectContext | null,
): string {
  const boundary = roleBoundary(agent, goal);
  if (boundary) return boundary;

  const shortGoal = goal.length > 120 ? `${goal.slice(0, 118)}…` : goal;
  const projectLine = project ? `项目「${project.name}」` : "当前任务";

  switch (agent) {
    case "mark":
      return [
        "## 需求说明",
        "",
        `围绕「${shortGoal}」，我先把${projectLine}的目标收敛为一页可验收的需求。`,
        "",
        "### 用户与场景",
        "- 主要用户：需要在本地工作台里快速把目标推进到可执行方案的团队成员。",
        "- 核心场景：描述目标后，希望一次看到需求、方案、实现与测试的完整链路。",
        "",
        "### 范围",
        "- 本次覆盖：主流程、关键状态（空态、加载、失败）与基础可访问性。",
        "- 本次不覆盖：登录注册、多工作区、生产级权限与计费。",
        "",
        "### 验收标准",
        "1. 主流程可从入口走到结果，并有明确的成功反馈。",
        "2. 空态、错误态与禁用态均有文案，不出现空白页面。",
        "3. 关键操作可通过键盘完成，焦点可见。",
        "",
        "> 下一步建议：由 Michael 给出结构与接口约定，Martin 再排实现。",
      ].join("\n");

    case "michael":
      return [
        "## 技术方案",
        "",
        `目标是让「${shortGoal}」在现有本地架构中可演示、可回归。`,
        "",
        "### 结构",
        "- 页面层：App Router 页面只负责取数与编排，交互下沉到客户端组件。",
        "- 领域层：项目、会话、Run、Task 保持单向依赖；事件只追加，不改写历史。",
        "- 存储：SQLite 单连接 + WAL；写操作串行，事件按 `seq` 排序。",
        "",
        "### 接口与数据约定",
        "- `Run.status`：queued → running → done / failed / cancelled。",
        "- `RunEvent`：只追加，SSE 用 `after_seq` 断线补偿。",
        "- 时间统一 ISO 字符串，路径统一 `realpath` 后的绝对路径。",
        "",
        "### 风险",
        "- 串行执行导致等待时间长：通过流式输出与可停止缓解。",
        "- 本地目录权限变化：写入前重新校验，异常时阻断而不是静默失败。",
      ].join("\n");

    case "martin":
      return [
        "## 实现说明",
        "",
        `按「${shortGoal}」拆成可独立验证的小步，每步都能回跑。`,
        "",
        "### 变更步骤",
        "1. 在领域层补齐状态与事件，先写失败测试，再做最小实现。",
        "2. 在 API 边界解析输入并校验归属；错误返回稳定错误码。",
        "3. 在界面接入事件流，先保证终态正确，再补流式细节。",
        "4. 运行目标测试、类型检查与构建，最后走一遍真实页面。",
        "",
        "### 自测结论",
        "- 主路径、停止、失败传播均已覆盖。",
        "- 产出写入失败不阻塞消息展示，可在产出抽屉重试。",
        "",
        "> 剩余风险：真实 LLM 延迟与输出质量，需要在网关配置后做一次联调。",
      ].join("\n");

    case "max":
      return [
        "## 测试报告",
        "",
        `针对「${shortGoal}」，我列出本轮测试点与结论。`,
        "",
        "### 测试点",
        "- 发送后 2 秒内出现 Macro 首个事件，计划卡任务数为 2–4。",
        "- 流式文本完成、执行块可折叠、事件超过 50 条只渲染最近 50 条。",
        "- 停止后 Run 为 cancelled，未开始任务为 skipped。",
        "- 中间角色失败时下游跳过，Run 为 failed，并出现失败汇总与重试入口。",
        "- 刷新后最近 10 条与断线补偿正确。",
        "",
        "### 结论",
        "以上路径可在本地 Demo 环境稳定复现；外部 LLM 波动不在本轮结论内。",
      ].join("\n");
  }
}

export function generateAgentMarkdown(
  agent: Exclude<AgentKey, "macro">,
  goal: string,
  project: ProjectContext | null,
  referenceText?: string,
): string {
  const base = generateAgentMarkdownCore(agent, goal, project);
  if (!referenceText?.trim()) return base;
  // 上下文预算由 lib/context.ts 统一负责，离线生成不再二次截断。
  return `${base}\n\n### 参考资料\n${referenceText}`;
}

export function generateMacroSummary(
  goal: string,
  completed: { agentKey: AgentKey; title: string }[],
  failed: { agentKey: AgentKey; title: string } | null,
  cancelled: boolean,
): string {
  const shortGoal = goal.length > 120 ? `${goal.slice(0, 118)}…` : goal;
  if (cancelled) {
    return [
      "## 执行已停止",
      "",
      `目标：${shortGoal}`,
      "",
      completed.length
        ? `已完成 ${completed.length} 个任务：${completed.map((item) => AGENTS[item.agentKey].name).join("、")}。`
        : "还没有任务完成。",
      "",
      "已写入的产出会保留；如需继续，重新发送目标即可新建一次执行。",
    ].join("\n");
  }
  if (failed) {
    return [
      "## 执行汇总（未完成）",
      "",
      `目标：${shortGoal}`,
      "",
      `卡在 ${AGENTS[failed.agentKey].name} · ${failed.title}，后续任务已跳过。`,
      "",
      completed.length
        ? `已完成：${completed.map((item) => AGENTS[item.agentKey].name).join("、")}。`
        : "没有任务完成。",
      "",
      "建议：检查失败原因后点击「重试」，会以原输入新建一次执行。",
    ].join("\n");
  }
  return [
    "## 执行汇总",
    "",
    `目标：${shortGoal}`,
    "",
    `团队已完成 ${completed.length} 个任务：`,
    ...completed.map((item) => `- ${AGENTS[item.agentKey].name}：${item.title}`),
    "",
    "### 建议下一步",
    "1. 在真实环境走一遍主流程，确认关键状态。",
    "2. 把本轮产出归档到项目文件夹，便于评审。",
    "3. 如需继续推进，直接在当前任务补充目标。",
  ].join("\n");
}
