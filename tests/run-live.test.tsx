// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunLive } from "@/components/run-live";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/" }));

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  emit(event: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

function event(seq: number, type: string, extra: Record<string, unknown> = {}) {
  return {
    seq,
    runId: "run_1",
    type,
    agentKey: null,
    taskId: null,
    payload: {},
    createdAt: new Date(2026, 11, 9, 9, 41, seq).toISOString(),
    ...extra,
  };
}

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
  nav.refresh.mockReset();
  vi.unstubAllGlobals();
  vi.stubGlobal("EventSource", MockEventSource);
});

describe("run live panel", () => {
  it("renders the plan, streaming output and terminal summary", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
    vi.stubGlobal("fetch", fetchMock);
    render(<RunLive runId="run_1" initialStatus="running" conversationId="conv_1" />);

    const source = MockEventSource.instances[0];
    expect(source.url).toBe("/api/runs/run_1/events?after_seq=0");

    source.emit(event(1, "run.started", { agentKey: "macro" }));
    source.emit(
      event(2, "plan.created", {
        agentKey: "macro",
        payload: {
          title: "我把目标拆成 2 项",
          tasks: [
            { id: "task_1", title: "梳理需求", assigneeKey: "mark", status: "todo" },
            { id: "task_2", title: "给出方案", assigneeKey: "michael", status: "todo" },
          ],
        },
      }),
    );
    source.emit(event(3, "agent.started", { agentKey: "mark", taskId: "task_1", payload: { title: "梳理需求" } }));
    source.emit(event(4, "agent.delta", { agentKey: "mark", taskId: "task_1", payload: { text: "需求正文" } }));
    source.emit(
      event(5, "agent.message", {
        agentKey: "mark",
        taskId: "task_1",
        payload: { text: "## 需求说明\n\n需求正文" },
      }),
    );
    source.emit(event(6, "task.completed", { agentKey: "mark", taskId: "task_1", payload: { title: "梳理需求" } }));
    source.emit(event(7, "agent.started", { agentKey: "michael", taskId: "task_2", payload: { title: "给出方案" } }));
    source.emit(event(8, "agent.delta", { agentKey: "michael", taskId: "task_2", payload: { text: "方案正文" } }));

    expect(await screen.findByText("我把目标拆成 2 项")).toBeInTheDocument();
    expect(screen.getByText("需求说明")).toBeInTheDocument();
    expect(screen.getAllByText(/方案正文/).length).toBeGreaterThan(0);
    expect(screen.getByText(/正在输出/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /执行中/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "停止执行" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/runs/run_1/stop", { method: "POST" });

    source.emit(
      event(9, "run.completed", {
        agentKey: "macro",
        payload: { summary: "## 执行汇总\n\n全部完成" },
      }),
    );

    await waitFor(() => expect(screen.getAllByText("执行汇总").length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: "停止执行" })).not.toBeInTheDocument();
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
  });

  it("shows failure summary and a retry action", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
    vi.stubGlobal("fetch", fetchMock);
    render(<RunLive runId="run_1" initialStatus="running" conversationId="conv_1" />);

    const source = MockEventSource.instances[0];
    source.emit(event(1, "run.started", { agentKey: "macro" }));
    source.emit(
      event(2, "plan.created", {
        agentKey: "macro",
        payload: {
          title: "我把目标拆成 2 项",
          tasks: [
            { id: "task_1", title: "梳理需求", assigneeKey: "mark", status: "todo" },
            { id: "task_2", title: "给出方案", assigneeKey: "michael", status: "todo" },
          ],
        },
      }),
    );
    source.emit(event(3, "task.failed", { agentKey: "michael", taskId: "task_2", payload: { message: "演示注入的失败" } }));
    source.emit(
      event(4, "run.failed", {
        agentKey: "macro",
        payload: { summary: "## 执行汇总（未完成）\n\n卡在 Michael" },
      }),
    );

    expect(await screen.findByText("执行汇总（未完成）")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/runs/run_1/retry", { method: "POST" });
  });
});
