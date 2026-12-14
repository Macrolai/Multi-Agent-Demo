import {
  AGENTS,
  WORKER_ORDER,
  directMention,
  planRun,
  type AgentKey,
  type ProjectContext,
} from "@/lib/agents";
import { createOpenAIStreamer, describeLlmError } from "@/lib/llm";
import { isDirectMacroQuestion } from "@/lib/direct-answer";
import {
  DEFAULT_TASK_TIMEOUT_MS,
  MAX_TASK_TIMEOUT_MS,
  MIN_TASK_TIMEOUT_MS,
  type FailureTakeoverKey,
} from "@/lib/task-envelope";
import type { LlmConfig, LlmStreamer } from "@/lib/llm";
import {
  defaultCapabilitiesForAgent,
  isCapability,
  type Capability,
} from "@/lib/security/policy-engine";

export type WorkerAgentKey = Exclude<AgentKey, "macro">;
export type PlanSource = "llm" | "fallback" | "direct";

export interface PlannedTask {
  /** 计划内稳定 id，用于依赖引用（t1、t2…）。 */
  id: string;
  title: string;
  goal: string;
  assigneeKey: WorkerAgentKey;
  rationale: string;
  instructions: string;
  acceptanceCriteria: string[];
  /** 依赖的计划内任务 id，已按拓扑序排列。 */
  dependsOn: string[];
  /** 产出文件名/用途，沿用原有 artifact 约定。 */
  purpose: string;
  /** T3：预期产物（信封必填），默认回退为任务标题。 */
  expectedArtifacts: string[];
  /** T3：失败接管人；缺省由 Macro（编排者）接管。 */
  failureTakeoverKey: FailureTakeoverKey;
  /** T3：单次 Attempt 执行预算（毫秒）。 */
  timeoutMs: number;
  /** 阶段 4：执行前需要人工审批（策略门禁）。 */
  requiresApproval: boolean;
  /** T5：风险分级提示（可选，缺省为 false/0）。 */
  externalSideEffects?: boolean;
  sensitiveData?: boolean;
  tokenBudget?: number;
  /** T7：任务执行所需能力；缺省按 Agent 角色推导。 */
  requiredCapabilities?: Capability[];
  /** T7：可选的测试命令（argv 直传，不经 shell）；由沙箱真实执行并产出证据。 */
  testCommand?: { command: string; args: string[] } | null;
}

export interface PlanOutcome {
  kind: "answer" | "direct" | "decompose";
  source: PlanSource;
  title: string;
  tasks: PlannedTask[];
  /** 降级/失败原因；LLM 成功时为空。 */
  error?: string;
}

export interface CreateRunPlanOptions {
  /** 当前生效的 LLM 配置；null 表示离线。 */
  config: LlmConfig | null;
  /** 测试注入；缺省使用真实 OpenAI-compatible 客户端。 */
  streamer?: LlmStreamer;
  sessionId?: string;
  project?: ProjectContext | null;
  /** 统一上下文装配器输出；规划与 Worker 共用。 */
  contextText?: string;
  /** 定时任务等显式指定 Agent 的场景，跳过 Macro 规划。 */
  directAgent?: WorkerAgentKey | null;
  onThinking?: (text: string) => void;
  isCancelled?: () => boolean;
  /** 阶段 4：重规划时携带上一次失败的反馈。 */
  feedback?: string;
}

export class PlanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanValidationError";
  }
}

const MAX_TASKS = 8;
const MIN_TASKS = 1;

const PLAN_SYSTEM_PROMPT = [
  "你是 Atoms 多 Agent 团队的 Macro，负责拆解与协调。",
  "根据用户的真实需求，把工作分配给最合适的 Agent；不要机械地给每个 Agent 平均派活。",
  "只输出严格 JSON（不要 markdown 代码块、不要解释文字），格式：",
  '{"tasks":[{"id":"t1","title":"短标题","goal":"任务目标","assignee":"mark","rationale":"为什么由该 Agent 负责","instructions":"执行说明","acceptance_criteria":["可验收标准"],"expected_artifacts":["预期产物文件名或说明"],"depends_on":[],"failure_takeover":"mark","timeout_minutes":10,"requires_approval":false,"required_capabilities":["fs.read"],"test_command":{"command":"npm","args":["test"]}}]}',
  "规则：1–8 项任务；id 唯一；assignee 只能是 mark/michael/martin/max；依赖只能引用已出现的 id 且不能成环；没有依赖时 depends_on 为空数组；只有高风险或需要人工确认的任务才把 requires_approval 设为 true。",
  "required_capabilities 可选，只能是 fs.read/fs.write/command.exec/network.http/artifact.read/artifact.write/git.commit/external.deploy；省略时按角色使用默认最小能力。",
  "test_command 可选，只在任务必须运行真实测试时给出：command 是可执行文件名，args 是参数数组，不得写成 shell 字符串；平台会真实执行并以退出码判定成败。",
  "每项任务必须给出 expected_artifacts（至少一项）、failure_takeover（失败时接管的 Agent，可用 mark/michael/martin/max/macro）与 timeout_minutes（1–1440，单次执行预算）。",
].join("\n");

const AGENT_CAPABILITIES = WORKER_ORDER.map(
  (key) => `- ${key}（${AGENTS[key].name}，${AGENTS[key].role}）：${AGENTS[key].purpose}`,
).join("\n");

function planningPrompt(
  input: string,
  project: ProjectContext | null,
  contextText?: string,
  feedback?: string,
): string {
  const lines = [
    "可用 Agent：",
    AGENT_CAPABILITIES,
    "",
    `用户需求：${input.trim()}`,
  ];
  if (project) {
    lines.push(
      `项目：${project.name}${project.description?.trim() ? `（${project.description.trim()}）` : ""}`,
    );
  }
  if (contextText?.trim()) {
    lines.push("", "已装配上下文（可能已按预算截断）：", contextText.trim());
  }
  lines.push(
    "",
    "请判断真正需要哪些角色、各自负责什么；同一角色可以承担多项边界清晰的任务，也可以跳过不需要的角色。",
    "每项任务必须有明确目标、执行说明和可验收标准；必要时用 depends_on 表达前置依赖。",
  );
  if (feedback?.trim()) {
    lines.push(
      "",
      "上一次计划执行失败，反馈如下（请据此重新规划，保留仍然有效的任务思路）：",
      feedback.trim(),
    );
  }
  return lines.join("\n");
}

function agentKey(value: unknown): WorkerAgentKey | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if ((WORKER_ORDER as string[]).includes(normalized)) {
    return normalized as WorkerAgentKey;
  }
  const byName = WORKER_ORDER.find(
    (key) => AGENTS[key].name.toLowerCase() === normalized,
  );
  return byName ?? null;
}

function requiredString(
  value: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PlanValidationError(`任务缺少有效的 ${field}`);
  }
  const trimmed = value.trim();
  if (Array.from(trimmed).length > maxLength) {
    throw new PlanValidationError(`${field} 不能超过 ${maxLength} 个字符`);
  }
  return trimmed;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PlanValidationError(`任务缺少 ${field} 数组`);
  }
  return value.map((item) => requiredString(item, field, 500));
}

const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** T7：显式声明的能力必须全部合法；缺省按 Agent 角色给出最小默认集。 */
function capabilityList(value: unknown, agentKey: WorkerAgentKey): Capability[] {
  if (value === undefined || value === null) {
    return defaultCapabilitiesForAgent(agentKey);
  }
  if (!Array.isArray(value)) {
    throw new PlanValidationError("required_capabilities 必须是数组");
  }
  const capabilities = value.map((item) => {
    if (!isCapability(item)) {
      throw new PlanValidationError(`未知能力：${String(item)}`);
    }
    return item;
  });
  return Array.from(new Set(capabilities));
}

/**
 * T7：测试命令只接受「可执行文件名 + argv 数组」，不接受 shell 字符串：
 * 避免 `npm test && rm -rf` 之类的拼接在沙箱内被解释。
 */
function testCommandFor(
  item: Record<string, unknown>,
): { command: string; args: string[] } | null {
  const rawObject = item.test_command ?? item.testCommand;
  let command: unknown;
  let args: unknown;
  if (rawObject && typeof rawObject === "object" && !Array.isArray(rawObject)) {
    const object = rawObject as Record<string, unknown>;
    command = object.command;
    args = object.args ?? [];
  } else if (rawObject !== undefined && rawObject !== null) {
    command = rawObject;
    args = item.test_args ?? item.testArgs ?? [];
  } else {
    return null;
  }
  if (typeof command !== "string" || !COMMAND_NAME.test(command.trim())) {
    throw new PlanValidationError("test_command 必须是可执行文件名，不能包含路径或空格");
  }
  if (!Array.isArray(args) || args.length > 256) {
    throw new PlanValidationError("test_args 必须是最多 256 项的字符串数组");
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.length > 8192 || arg.includes("\0")) {
      throw new PlanValidationError("test_args 每项必须是不超过 8192 字符的字符串");
    }
  }
  return { command: command.trim(), args: args as string[] };
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/** T3：失败接管人允许 macro（编排者）或任一 Worker。 */
function takeoverKey(value: unknown): FailureTakeoverKey | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "macro") return "macro";
  return agentKey(normalized);
}

/** T3：单次执行预算按分钟输入，归一为毫秒并限制在允许区间。 */
function timeoutMsFor(value: unknown, taskTitle: string): number {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_TASK_TIMEOUT_MS;
  }
  const minutes = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new PlanValidationError(`任务「${taskTitle}」的 timeout_minutes 不合法`);
  }
  const ms = Math.round(minutes * 60_000);
  if (ms < MIN_TASK_TIMEOUT_MS || ms > MAX_TASK_TIMEOUT_MS) {
    throw new PlanValidationError(`任务「${taskTitle}」的 timeout_minutes 超出允许范围`);
  }
  return ms;
}

function extractJson(text: string): unknown {
  const cleaned = text
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new PlanValidationError("Macro 返回的计划不是 JSON 对象");
  }
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new PlanValidationError("Macro 返回的计划不是有效 JSON");
  }
}

/** 校验并归一化 LLM 计划；空计划、未知 Agent、重复任务、成环依赖都会报错。 */
export function validatePlanPayload(payload: unknown): PlannedTask[] {
  if (!payload || typeof payload !== "object") {
    throw new PlanValidationError("计划必须是 JSON 对象");
  }
  const rawTasks = (payload as { tasks?: unknown }).tasks;
  if (!Array.isArray(rawTasks)) {
    throw new PlanValidationError("计划缺少 tasks 数组");
  }
  if (rawTasks.length < MIN_TASKS) {
    throw new PlanValidationError("计划为空：Macro 没有分配任何任务");
  }
  if (rawTasks.length > MAX_TASKS) {
    throw new PlanValidationError(`任务数量不能超过 ${MAX_TASKS} 项`);
  }

  const ids = new Set<string>();
  const titles = new Set<string>();
  const goals = new Set<string>();
  const tasks: PlannedTask[] = rawTasks.map((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new PlanValidationError(`第 ${index + 1} 项任务格式不正确`);
    }
    const item = raw as Record<string, unknown>;
    const id = requiredString(item.id, "id", 40);
    if (ids.has(id)) throw new PlanValidationError(`任务 id 重复：${id}`);
    ids.add(id);

    const title = requiredString(item.title, "title", 80);
    const goal = requiredString(item.goal, "goal", 1000);
    const key = agentKey(item.assignee);
    if (!key) {
      throw new PlanValidationError(
        `未知 Agent「${String(item.assignee ?? "")}」，可用：${WORKER_ORDER.join("、")}`,
      );
    }
    const rationale = requiredString(item.rationale, "rationale", 800);
    const instructions = requiredString(item.instructions, "instructions", 3000);
    const acceptanceCriteria = stringArray(
      item.acceptance_criteria ?? item.acceptanceCriteria,
      "acceptance_criteria",
    );
    // T3：预期产物为信封必填；规划适配层在 LLM 缺省时回退为任务标题。
    const rawExpected = item.expected_artifacts ?? item.expectedArtifacts;
    const expectedArtifacts =
      rawExpected === undefined || rawExpected === null
        ? [title]
        : stringArray(rawExpected, "expected_artifacts");
    // T3：失败接管人缺省由 Macro（编排者）接管；显式给出时必须合法。
    const rawTakeover = item.failure_takeover ?? item.failureTakeover;
    let failureTakeoverKey: FailureTakeoverKey = "macro";
    if (rawTakeover !== undefined && rawTakeover !== null && rawTakeover !== "") {
      const parsedTakeover = takeoverKey(rawTakeover);
      if (!parsedTakeover) {
        throw new PlanValidationError(
          `任务「${title}」的失败接管人「${String(rawTakeover)}」不合法`,
        );
      }
      failureTakeoverKey = parsedTakeover;
    }
    const timeoutMs = timeoutMsFor(
      item.timeout_minutes ?? item.timeoutMinutes,
      title,
    );
    const rawDepends = item.depends_on ?? item.dependsOn ?? [];
    if (!Array.isArray(rawDepends)) {
      throw new PlanValidationError("depends_on 必须是数组");
    }
    const dependsOn = rawDepends.map((dep) => requiredString(dep, "depends_on", 40));

    if (titles.has(normalize(title))) {
      throw new PlanValidationError(`重复任务：「${title}」`);
    }
    titles.add(normalize(title));
    if (goals.has(normalize(goal))) {
      throw new PlanValidationError(`重复任务目标：「${title}」`);
    }
    goals.add(normalize(goal));

    const requiresApproval =
      item.requires_approval === true || item.requiresApproval === true;
    const rawTokenBudget = item.token_budget ?? item.tokenBudget ?? 0;
    const tokenBudget =
      typeof rawTokenBudget === "number" && Number.isFinite(rawTokenBudget) && rawTokenBudget > 0
        ? Math.round(rawTokenBudget)
        : 0;
    return {
      id,
      title,
      goal,
      assigneeKey: key,
      rationale,
      instructions,
      acceptanceCriteria,
      dependsOn,
      purpose: title,
      expectedArtifacts,
      failureTakeoverKey,
      timeoutMs,
      requiresApproval,
      externalSideEffects:
        item.external_side_effects === true || item.externalSideEffects === true,
      sensitiveData: item.sensitive_data === true || item.sensitiveData === true,
      tokenBudget,
      requiredCapabilities: capabilityList(
        item.required_capabilities ?? item.requiredCapabilities,
        key,
      ),
      testCommand: testCommandFor(item),
    };
  });

  const byId = new Map(tasks.map((task) => [task.id, task]));
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (dep === task.id) {
        throw new PlanValidationError(`任务「${task.title}」不能依赖自身`);
      }
      if (!byId.has(dep)) {
        throw new PlanValidationError(
          `任务「${task.title}」依赖不存在的任务 ${dep}`,
        );
      }
    }
  }

  // 依赖成环检测（DFS），并给出可操作的环路径。
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string) => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)!.dependsOn) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep].join(" → ");
        throw new PlanValidationError(`依赖成环：${cycle}`);
      }
      if (depState === 0) visit(dep);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const task of tasks) {
    if ((state.get(task.id) ?? 0) === 0) visit(task.id);
  }

  // 稳定拓扑排序：同层任务保持 Macro 给出的顺序。
  const remaining = new Set(tasks.map((task) => task.id));
  const ordered: PlannedTask[] = [];
  while (remaining.size > 0) {
    const next = tasks.find(
      (task) =>
        remaining.has(task.id) &&
        task.dependsOn.every((dep) => !remaining.has(dep)),
    );
    if (!next) {
      throw new PlanValidationError("依赖成环，无法确定执行顺序");
    }
    ordered.push(next);
    remaining.delete(next.id);
  }
  return ordered;
}

function directPlan(agent: WorkerAgentKey, input: string): PlanOutcome {
  return {
    kind: "direct",
    source: "direct",
    title: "直接执行",
    tasks: [
      {
        id: "t1",
        title: `直接执行：${AGENTS[agent].purpose}`,
        goal: input.trim(),
        assigneeKey: agent,
        rationale: "用户明确指定该 Agent 负责",
        instructions: `直接回应用户目标，输出${AGENTS[agent].purpose}。`,
        acceptanceCriteria: ["回应覆盖用户请求", "输出结构清晰、可读"],
        dependsOn: [],
        purpose: AGENTS[agent].purpose,
        expectedArtifacts: [AGENTS[agent].purpose],
        failureTakeoverKey: "macro",
        timeoutMs: DEFAULT_TASK_TIMEOUT_MS,
        requiresApproval: false,
        requiredCapabilities: defaultCapabilitiesForAgent(agent),
        testCommand: null,
      },
    ],
  };
}

function fallbackPlan(input: string, reason: string): PlanOutcome {
  const legacy = planRun(input);
  if (legacy.kind === "answer") {
    return { kind: "answer", source: "fallback", title: "直接回答", tasks: [], error: reason };
  }
  const tasks: PlannedTask[] = legacy.tasks.map((task, index) => ({
    id: `t${index + 1}`,
    title: task.title,
    goal: task.title,
    assigneeKey: task.assigneeKey,
    rationale: "离线规则降级：按固定角色顺序拆解，未使用 Macro 动态规划",
    instructions: `完成「${task.title}」，输出${task.purpose}。`,
    acceptanceCriteria: ["产出完整、可读，并覆盖目标中的明确要求"],
    dependsOn: [],
    purpose: task.purpose,
    expectedArtifacts: [task.purpose],
    failureTakeoverKey: "macro",
    timeoutMs: DEFAULT_TASK_TIMEOUT_MS,
    requiresApproval: false,
    requiredCapabilities: defaultCapabilitiesForAgent(task.assigneeKey),
    testCommand: null,
  }));
  return {
    kind: legacy.kind,
    source: "fallback",
    title: `Macro 安排了 ${tasks.length} 项任务（离线降级）`,
    tasks,
    error: reason,
  };
}

/** 优先由 Macro 的 LLM 生成动态计划；显式 @ 指定与短问答保持确定性。 */
export async function createRunPlan(
  input: string,
  options: CreateRunPlanOptions,
): Promise<PlanOutcome> {
  if (options.directAgent) return directPlan(options.directAgent, input);
  const mention = directMention(input);
  if (mention) return directPlan(mention, input);

  if (isDirectMacroQuestion(input)) {
    return { kind: "answer", source: "direct", title: "直接回答", tasks: [] };
  }

  if (!options.config) {
    return fallbackPlan(input, "未配置 LLM，使用离线规则降级");
  }

  const streamer =
    options.streamer ??
    createOpenAIStreamer({
      ...options.config,
      maxTokens: Math.min(options.config.maxTokens, 4096),
    });
  const hooks = {
    sessionId: options.sessionId,
    timeoutMs: 60_000,
    onThinking: options.onThinking,
    isCancelled: options.isCancelled,
  };

  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const retryNote =
        attempt > 1
          ? `\n\n上一次计划未通过校验：${lastError}\n请重新输出严格 JSON。`
          : "";
      const result = await streamer.stream(
        {
          system: PLAN_SYSTEM_PROMPT,
          prompt: `${planningPrompt(
            input,
            options.project ?? null,
            options.contextText,
            options.feedback,
          )}${retryNote}`,
        },
        hooks,
      );
      if (result.cancelled) {
        return fallbackPlan(input, "规划被用户停止");
      }
      const tasks = validatePlanPayload(extractJson(result.text));
      return {
        kind: "decompose",
        source: "llm",
        title: `Macro 根据需求安排了 ${tasks.length} 项任务`,
        tasks,
      };
    } catch (error) {
      lastError =
        error instanceof PlanValidationError
          ? error.message
          : describeLlmError(error);
    }
  }

  return fallbackPlan(input, `Macro 规划失败：${lastError}`);
}
