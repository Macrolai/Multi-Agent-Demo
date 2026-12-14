"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AGENTS, type AgentKey } from "@/lib/agents";
import { Markdown } from "@/components/markdown";

type LiveEventType =
  | "run.started"
  | "run.planning"
  | "plan.created"
  | "agent.started"
  | "agent.delta"
  | "agent.thinking"
  | "agent.message"
  | "task.completed"
  | "task.failed"
  | "task.skipped"
  | "run.summarizing"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | string;

interface LiveEvent {
  seq: number;
  type: LiveEventType;
  agentKey: string | null;
  taskId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface PlanTask {
  id: string;
  title: string;
  assigneeKey: Exclude<AgentKey, "macro">;
  status: string;
  goal?: string | null;
  rationale?: string | null;
  instructions?: string | null;
  acceptanceCriteria?: string[];
  dependsOn?: string[];
}

const TERMINAL = new Set(["run.completed", "run.failed", "run.cancelled"]);

function agentName(key: string | null): string {
  return key && key in AGENTS ? AGENTS[key as AgentKey].name : "Macro";
}

function agentColor(key: string | null): string {
  return key && key in AGENTS ? AGENTS[key as AgentKey].color : AGENTS.macro.color;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function eventDescription(event: LiveEvent): string {
  const payload = event.payload;
  switch (event.type) {
    case "run.started":
      return "收到目标，开始拆解";
    case "run.planning":
      return "Macro 正在根据需求规划任务";
    case "context.ready":
      return "上下文已装配";
    case "context.warning":
      return `上下文警告：${String(payload.message ?? "")}`;
    case "plan.created":
      return String(payload.title ?? "完成拆解");
    case "agent.started":
      return `开始：${String(payload.title ?? "任务")}${
        typeof payload.attemptNo === "number" && payload.attemptNo > 1
          ? `（第 ${payload.attemptNo} 次尝试）`
          : ""
      }`;
    case "attempt.failed":
      return `尝试失败，准备重试${payload.error_class ? `（${String(payload.error_class)}）` : ""}`;
    case "attempt.lost":
      return "执行者失联，已回收租约";
    case "attempt.fenced":
      return "旧执行者提交被拒绝";
    case "run.resumed":
      return "检测到未完成执行，从任务边界恢复";
    case "run.cancel_requested":
      return "收到停止请求";
    case "run.waiting_input":
      return "等待人工审批";
    case "approval.requested":
      return `等待审批：${String(payload.question ?? "")}`;
    case "approval.decided":
      return payload.status === "approved" ? "审批已通过" : "审批已拒绝";
    case "plan.replaced":
      return `计划已替换为 v${String(payload.toVersion ?? "")}`;
    case "compensation.queued":
      return "已登记补偿动作";
    case "compensation.completed":
      return "补偿已执行";
    case "compensation.failed":
      return "补偿执行失败";
    case "agent.thinking":
      return "正在思考";
    case "agent.message":
      return "输出完成";
    case "task.completed":
      return `完成：${String(payload.title ?? "任务")}`;
    case "task.failed":
      return `失败：${String(payload.message ?? "未知错误")}`;
    case "task.skipped":
      return `已跳过：${String(payload.reason ?? "")}`;
    case "message.handoff":
      return `已向 ${String(payload.toAgent ?? "下游")} 交接上游产出`;
    case "message.consumed":
      return `收到上游交接（${String(payload.count ?? 0)} 条）`;
    case "message.acknowledged":
      return "上游交接已确认";
    case "message.dead_letter":
      return `交接消息进入死信（${String(payload.count ?? 0)} 条）`;
    case "run.summarizing":
      return "正在汇总结果";
    case "run.completed":
      return "执行完成";
    case "run.failed":
      return "执行失败";
    case "run.cancelled":
      return "执行已停止";
    case "artifact.written":
      return "产出已保存";
    case "artifact.failed":
      return "产出保存失败";
    default:
      return event.type;
  }
}

export function RunLive({
  runId,
  initialStatus,
}: {
  runId: string;
  initialStatus: string;
  conversationId: string;
}) {
  const router = useRouter();
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [connection, setConnection] = useState<"connecting" | "live" | "reconnecting">(
    "connecting",
  );
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [visibleTimeline, setVisibleTimeline] = useState(50);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [now, setNow] = useState(Date.now());
  const finishedRef = useRef(false);
  const refreshTimerRef = useRef<number | null>(null);
  const lastSeqRef = useRef(0);

  useEffect(() => {
    const source = new EventSource(`/api/runs/${runId}/events?after_seq=0`);
    source.onopen = () => setConnection("live");
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as LiveEvent;
      lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
      setEvents((previous) => {
        if (previous.some((item) => item.seq === event.seq)) return previous;
        return [...previous, event].sort((a, b) => a.seq - b.seq);
      });
      if (TERMINAL.has(event.type) && !finishedRef.current) {
        finishedRef.current = true;
        setConnection("live");
        source.close();
        refreshTimerRef.current = window.setTimeout(() => router.refresh(), 600);
      }
    };
    source.onerror = () => {
      if (!finishedRef.current) setConnection("reconnecting");
    };
    return () => {
      source.close();
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [runId, router]);

  const hasTerminalEvent = events.some((event) => TERMINAL.has(event.type));
  useEffect(() => {
    if (hasTerminalEvent) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [hasTerminalEvent]);

  const terminal = events.find((event) => TERMINAL.has(event.type));
  const status = terminal
    ? terminal.type === "run.completed"
      ? "done"
      : terminal.type === "run.failed"
        ? "failed"
        : "cancelled"
    : initialStatus;
  const waitingApproval = status === "waiting_input";
  const running = status === "running" || status === "queued" || waitingApproval;

  const planEvent = events.find((event) => event.type === "plan.created");
  const planTasks = (planEvent?.payload.tasks as PlanTask[] | undefined) ?? [];
  const planSource = (planEvent?.payload.source as string | undefined) ?? null;
  const fallbackReason = (planEvent?.payload.fallbackReason as string | undefined) ?? null;
  const planTaskTitles = new Map(planTasks.map((task) => [task.id, task.title]));
  const taskStatus = new Map<string, string>();
  const taskAttemptNo = new Map<string, number>();
  for (const task of planTasks) taskStatus.set(task.id, "todo");
  for (const event of events) {
    if (!event.taskId) continue;
    if (event.type === "agent.started") {
      taskStatus.set(event.taskId, "running");
      const attemptNo = event.payload.attemptNo;
      if (typeof attemptNo === "number") taskAttemptNo.set(event.taskId, attemptNo);
    }
    if (event.type === "task.completed") taskStatus.set(event.taskId, "done");
    if (event.type === "task.failed") taskStatus.set(event.taskId, "failed");
    if (event.type === "task.skipped") taskStatus.set(event.taskId, "skipped");
  }

  const outputs: {
    agentKey: string;
    taskId: string | null;
    text: string;
    thinking: string;
    live: boolean;
  }[] = [];
  const deltas = new Map<string, { agentKey: string; text: string }>();
  const thinkings = new Map<string, { agentKey: string; text: string }>();
  for (const event of events) {
    // 新的 Attempt 开始后，重试不再拼接上一次失败尝试的增量文本。
    if (
      event.type === "agent.started" &&
      event.taskId &&
      typeof event.payload.attemptNo === "number" &&
      event.payload.attemptNo > 1
    ) {
      deltas.delete(event.taskId);
      thinkings.delete(event.taskId);
    }
    if (event.type === "agent.delta") {
      const key = event.taskId ?? event.agentKey ?? "macro";
      const current = deltas.get(key) ?? { agentKey: event.agentKey ?? "macro", text: "" };
      current.text += String(event.payload.text ?? "");
      deltas.set(key, current);
    }
    if (event.type === "agent.thinking") {
      const key = event.taskId ?? event.agentKey ?? "macro";
      const current = thinkings.get(key) ?? { agentKey: event.agentKey ?? "macro", text: "" };
      current.text += String(event.payload.text ?? "");
      thinkings.set(key, current);
    }
    if (event.type === "agent.message" && event.agentKey !== "macro") {
      const key = event.taskId ?? event.agentKey ?? "macro";
      outputs.push({
        agentKey: event.agentKey ?? "macro",
        taskId: event.taskId,
        text: String(event.payload.text ?? ""),
        thinking:
          String(event.payload.thinking ?? "") || thinkings.get(key)?.text || "",
        live: false,
      });
    }
  }
  if (running) {
    const keys = new Set([...deltas.keys(), ...thinkings.keys()]);
    for (const key of keys) {
      if (outputs.some((output) => (output.taskId ?? output.agentKey) === key)) continue;
      const delta = deltas.get(key);
      const thinking = thinkings.get(key);
      outputs.push({
        agentKey: delta?.agentKey ?? thinking?.agentKey ?? "macro",
        taskId: key,
        text: delta?.text ?? "",
        thinking: thinking?.text ?? "",
        live: true,
      });
    }
  }

  const pendingApproval = (() => {
    const requested = [...events]
      .reverse()
      .find((event) => event.type === "approval.requested");
    if (!requested) return null;
    const decisionId = String(requested.payload.decisionId ?? "");
    if (!decisionId) return null;
    const decided = events.some(
      (event) =>
        event.type === "approval.decided" &&
        String(event.payload.decisionId ?? "") === decisionId,
    );
    return decided ? null : { decisionId, payload: requested.payload, seq: requested.seq };
  })();
  const [deciding, setDeciding] = useState<"approved" | "rejected" | null>(null);

  async function decide(status: "approved" | "rejected") {
    if (!pendingApproval) return;
    setDeciding(status);
    try {
      await fetch(`/api/runs/${runId}/decisions/${pendingApproval.decisionId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
    } finally {
      setDeciding(null);
    }
  }

  const summary = (terminal?.payload.summary as string | undefined) ?? null;
  const summaryThinking = (terminal?.payload.thinking as string | undefined) ?? "";
  const startedAt = events[0]?.createdAt ?? null;
  const lastAt = events.at(-1)?.createdAt ?? startedAt;
  const elapsed = startedAt
    ? Math.max(
        0,
        Math.round(
          (new Date(lastAt ?? startedAt).getTime() + (running ? now - new Date(lastAt ?? startedAt).getTime() : 0) - new Date(startedAt).getTime()) /
            1000,
        ),
      )
    : 0;

  const timeline = events.filter(
    (event) => event.type !== "agent.delta" && event.type !== "agent.thinking",
  );
  const collapsible = timeline.length > 6 || elapsed > 30;
  const showTimeline = expanded ?? !collapsible;
  const currentEvent = [...events]
    .reverse()
    .find((event) => event.type !== "agent.delta" && event.type !== "agent.thinking");
  const currentText = currentEvent ? eventDescription(currentEvent) : "等待团队开始";
  const steps = timeline.length;

  async function stop() {
    setStopError(null);
    setStopping(true);
    try {
      const response = await fetch(`/api/runs/${runId}/stop`, { method: "POST" });
      if (!response.ok) throw new Error("stop request failed");
    } catch {
      setStopError("停止请求失败，请重试");
    } finally {
      setStopping(false);
    }
  }

  async function retry() {
    setRetrying(true);
    try {
      const response = await fetch(`/api/runs/${runId}/retry`, { method: "POST" });
      if (response.ok) router.refresh();
    } finally {
      setRetrying(false);
    }
  }

  const statusLabel =
    status === "done"
      ? "执行完成"
      : status === "degraded"
        ? "降级完成"
        : status === "failed"
          ? "执行失败"
          : status === "cancelled"
            ? "已停止"
            : waitingApproval
              ? "等待审批"
              : `执行中${connection === "reconnecting" ? " · 重连中" : ""}`;

  const statusColor =
    status === "failed" || status === "degraded"
      ? "bg-danger"
      : status === "cancelled"
        ? "bg-ink-tertiary"
        : waitingApproval
          ? "bg-brand"
          : status === "done"
            ? "bg-success"
            : "bg-brand live-ring";

  const doneCount = planTasks.filter((task) => taskStatus.get(task.id) === "done").length;
  const progress = planTasks.length > 0 ? doneCount / planTasks.length : 0;

  return (
    <div className="space-y-3" aria-live="polite">
      <div className="overflow-hidden rounded-l border-[.5px] border-line-subtle bg-surface-elevated shadow-card">
        <button
          type="button"
          aria-expanded={showTimeline}
          onClick={() => setExpanded(!showTimeline)}
          className="flex h-9 w-full items-center gap-2 bg-surface-secondary px-3 text-left text-caption text-ink-secondary transition-colors duration-120 hover:bg-hover"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${statusColor}`} />
          <span className="min-w-0 truncate">
            {statusLabel} · {running ? currentText : `${planTasks.length} 个任务 · ${steps} 步`} · 已用{" "}
            {elapsed}s
          </span>
          <svg
            aria-hidden
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            className={`ml-auto shrink-0 transition-transform duration-200 ease-out-quint ${showTimeline ? "rotate-180" : ""}`}
          >
            <path d="m3.5 6 4.5 4.5L12.5 6" />
          </svg>
        </button>

        {running ? (
          <div className="h-[2px] w-full overflow-hidden bg-brand-tint8" aria-hidden>
            <div
              className={`h-full bg-gradient-to-r from-[#5b7bff] to-brand transition-[width] duration-500 ease-out-quint ${
                planTasks.length === 0 ? "w-1/3 animate-pulse" : ""
              }`}
              style={planTasks.length > 0 ? { width: `${Math.max(4, progress * 100)}%` } : undefined}
            />
          </div>
        ) : null}

        {showTimeline ? (
          <div className="max-h-[240px] space-y-1 overflow-y-auto px-3 py-2 md:max-h-none">
            {timeline.length > visibleTimeline ? (
              <button
                type="button"
                onClick={() => setVisibleTimeline((value) => value + 50)}
                className="mb-1 text-caption text-brand-text hover:underline"
              >
                查看更早步骤（{timeline.length - visibleTimeline}）
              </button>
            ) : null}
            {timeline.slice(-visibleTimeline).map((event) => (
              <div
                key={event.seq}
                className="flex animate-enter items-center gap-2 rounded-r-s border-l border-line-subtle py-0.5 pl-2 text-caption transition-colors duration-120 hover:border-brand-tint30 hover:bg-hover"
              >
                <span className="w-14 shrink-0 font-mono text-ink-tertiary">
                  {formatTime(event.createdAt)}
                </span>
                <span
                  className="w-14 shrink-0 font-medium"
                  style={{ color: agentColor(event.agentKey) }}
                >
                  {agentName(event.agentKey)}
                </span>
                <span className="min-w-0 truncate text-ink-secondary">
                  {eventDescription(event)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {planTasks.length > 0 ? (
        <div className="surface-card rounded-l border-[.5px] border-brand-tint12 p-3 shadow-card transition-shadow duration-200 ease-out-quint hover:shadow-pop">
          <div className="flex items-baseline justify-between gap-3">
            <p className="text-body-strong text-ink-primary">
              {String(planEvent?.payload.title ?? `我把目标拆成 ${planTasks.length} 项`)}
            </p>
            <span className="shrink-0 text-caption tabular-nums text-ink-tertiary">
              {doneCount}/{planTasks.length}
            </span>
          </div>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-brand-tint8" aria-hidden>
            <div
              className="h-full rounded-full bg-gradient-to-r from-[#5b7bff] to-brand transition-[width] duration-500 ease-out-quint"
              style={{ width: `${progress * 100}%` }}
            />
          </div>
          {planSource === "fallback" ? (
            <p className="mt-2 rounded-m bg-surface-secondary px-2.5 py-1.5 text-caption text-ink-secondary">
              Macro 动态规划未完成，已降级为离线规则
              {fallbackReason ? `：${fallbackReason}` : ""}
            </p>
          ) : null}
          <ul className="stagger mt-2 space-y-0.5">
            {planTasks.map((task, index) => {
              const state = taskStatus.get(task.id) ?? "todo";
              const waitingDependency =
                state === "todo" &&
                (task.dependsOn ?? []).some(
                  (dependency) => taskStatus.get(dependency) !== "done",
                );
              const attemptNo = taskAttemptNo.get(task.id) ?? 0;
              const hasDetails = Boolean(
                task.goal ||
                  task.rationale ||
                  task.instructions ||
                  task.acceptanceCriteria?.length ||
                  task.dependsOn?.length,
              );
              return (
                <li key={task.id} className="-mx-1 rounded-m px-1 text-small transition-colors duration-120 hover:bg-hover">
                  <div className="flex h-8 items-center gap-2">
                    <span className="w-5 shrink-0 font-mono text-caption text-ink-tertiary">
                      {index + 1}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate transition-colors duration-200 ${
                        state === "done" ? "text-ink-secondary line-through" : "text-ink-primary"
                      }`}
                    >
                      {AGENTS[task.assigneeKey].name} · {task.title}
                    </span>
                    <span className="flex shrink-0 items-center gap-1 text-caption">
                      <span
                        className={`h-1.5 w-1.5 rounded-full transition-colors duration-200 ${
                          state === "done"
                            ? "bg-success"
                            : state === "running"
                              ? "bg-brand live-ring"
                              : state === "failed"
                                ? "bg-danger"
                                : state === "skipped"
                                  ? "bg-ink-tertiary"
                                  : "bg-line-strong"
                        }`}
                      />
                      <span className="text-ink-secondary">
                        {state === "done"
                          ? "完成"
                          : state === "running"
                            ? "进行中"
                            : state === "failed"
                              ? "失败"
                              : state === "skipped"
                                ? "已跳过"
                                : waitingDependency
                                  ? "等待依赖"
                                  : "待开始"}
                        {attemptNo > 1 ? ` · 第 ${attemptNo} 次` : ""}
                      </span>
                    </span>
                  </div>
                  {hasDetails ? (
                    <details className="mb-1 ml-7 rounded-r-s bg-surface-secondary px-2.5 py-1.5 text-caption text-ink-secondary">
                      <summary className="cursor-pointer select-none">分工说明</summary>
                      <div className="mt-1 space-y-1">
                        {task.goal ? <p>目标：{task.goal}</p> : null}
                        {task.rationale ? <p>分工理由：{task.rationale}</p> : null}
                        {task.instructions ? <p>执行说明：{task.instructions}</p> : null}
                        {task.acceptanceCriteria?.length ? (
                          <div>
                            <p>验收标准：</p>
                            <ul className="list-disc pl-4">
                              {task.acceptanceCriteria.map((item) => (
                                <li key={item}>{item}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {task.dependsOn?.length ? (
                          <p>
                            依赖：
                            {task.dependsOn
                              .map((id) => planTaskTitles.get(id) ?? id)
                              .join("、")}
                          </p>
                        ) : null}
                      </div>
                    </details>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {pendingApproval ? (
        <div className="surface-card rounded-l border-[.5px] border-brand-tint12 bg-surface-elevated p-3 shadow-card">
          <p className="text-body-strong text-ink-primary">需要人工审批</p>
          <p className="mt-1 text-small text-ink-secondary">
            {String(pendingApproval.payload.question ?? "该任务需要审批后才能继续")}
          </p>
          {pendingApproval.payload.risk ? (
            <p className="mt-1 text-caption text-ink-tertiary">
              风险说明：{String(pendingApproval.payload.risk)}
            </p>
          ) : null}
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void decide("approved")}
              disabled={deciding !== null}
              className="press h-8 rounded-m bg-brand px-3 text-body-strong text-white shadow-brand hover:bg-brand-hover disabled:opacity-60"
            >
              {deciding === "approved" ? "处理中…" : "批准并继续"}
            </button>
            <button
              type="button"
              onClick={() => void decide("rejected")}
              disabled={deciding !== null}
              className="press h-8 rounded-m px-3 text-small text-ink-secondary shadow-rim hover:bg-hover hover:text-ink-primary disabled:opacity-60"
            >
              {deciding === "rejected" ? "处理中…" : "拒绝"}
            </button>
          </div>
        </div>
      ) : null}

      {outputs.map((output, index) => (
        <div key={`${output.taskId ?? output.agentKey}-${index}`} className="flex gap-2.5 animate-message">
          <span
            aria-hidden
            className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white shadow-card ring-2 ring-surface-base"
            style={{
              background: `linear-gradient(145deg, ${agentColor(output.agentKey)}, ${agentColor(output.agentKey)}cc)`,
            }}
          >
            {agentName(output.agentKey).slice(0, 1)}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-small font-semibold text-ink-primary">
              {agentName(output.agentKey)}
              <span className="ml-2 font-normal text-caption text-ink-secondary">
                {output.live ? "正在输出" : "已完成"}
              </span>
            </p>
            <div className="surface-card mt-1 rounded-l border-[.5px] border-line-subtle px-3 py-3 shadow-card transition-shadow duration-200 ease-out-quint hover:shadow-pop md:px-3.5">
              {output.thinking ? (
                <details
                  open={output.live || undefined}
                  className="mb-2 rounded-r-s bg-surface-secondary px-2.5 py-1.5"
                >
                  <summary className="cursor-pointer select-none text-caption text-ink-secondary">
                    思考过程
                  </summary>
                  <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-5 text-ink-secondary">
                    {output.thinking}
                  </div>
                </details>
              ) : output.live ? (
                <p className="mb-1 text-caption text-ink-tertiary">正在思考…</p>
              ) : null}
              <Markdown text={output.text} />
              {output.live ? (
                <span className="ml-0.5 inline-block h-4 w-1 animate-caret rounded-full bg-brand align-text-bottom" />
              ) : null}
            </div>
          </div>
        </div>
      ))}

      {summary ? (
        <div className="flex gap-2.5 animate-message">
          <span
            aria-hidden
            className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white shadow-card ring-2 ring-surface-base"
            style={{
              background: `linear-gradient(145deg, ${AGENTS.macro.color}, ${AGENTS.macro.color}cc)`,
            }}
          >
            M
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-small font-semibold text-ink-primary">
              Macro
              <span className="ml-2 font-normal text-caption text-ink-secondary">
                {status === "failed" ? "失败汇总" : status === "cancelled" ? "停止汇总" : "执行汇总"}
              </span>
            </p>
            <div className="surface-card mt-1 rounded-l border-[.5px] border-line-subtle px-3 py-3 shadow-card md:px-3.5">
              {summaryThinking ? (
                <details className="mb-2 rounded-r-s bg-surface-secondary px-2.5 py-1.5">
                  <summary className="cursor-pointer select-none text-caption text-ink-secondary">
                    思考过程
                  </summary>
                  <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-5 text-ink-secondary">
                    {summaryThinking}
                  </div>
                </details>
              ) : null}
              <Markdown text={summary} />
            </div>
          </div>
        </div>
      ) : null}

      {running ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void stop()}
              disabled={stopping}
              className="press h-8 rounded-m px-3 text-small text-ink-secondary shadow-rim hover:bg-hover hover:text-ink-primary disabled:opacity-60"
            >
              {stopping ? "正在停止…" : "停止执行"}
            </button>
            <span className="text-caption text-ink-tertiary">
              {connection === "reconnecting" ? "连接中断，正在补发事件…" : "停止后保留已完成任务"}
            </span>
          </div>
          {stopError ? (
            <p role="alert" className="text-caption text-red-600">
              {stopError}
            </p>
          ) : null}
        </div>
      ) : status === "failed" ? (
        <button
          type="button"
          onClick={() => void retry()}
          disabled={retrying}
          className="press h-8 rounded-m bg-brand px-3 text-body-strong text-white shadow-brand hover:bg-brand-hover disabled:opacity-60"
        >
          {retrying ? "重试中…" : "重试"}
        </button>
      ) : null}
    </div>
  );
}
