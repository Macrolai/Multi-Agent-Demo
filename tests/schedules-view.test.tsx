// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SchedulesView } from "@/components/schedules-view";
import type { ScheduleView } from "@/lib/schedules";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/schedules" }));

const SCHEDULE: ScheduleView = {
  id: "sch_1",
  name: "每日需求梳理",
  mode: "direct",
  targetAgentKey: "martin",
  inputText: "梳理今天的待办需求",
  projectId: null,
  projectName: null,
  frequency: "daily",
  atTime: "09:00",
  cronExpr: null,
  enabled: true,
  nextRunAt: "2026-12-10T01:00:00Z",
  createdAt: "2026-12-09T10:00:00Z",
  updatedAt: "2026-12-09T10:00:00Z",
};

function response(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

beforeEach(() => {
  nav.refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("schedules view", () => {
  it("lists schedules with mode and frequency", () => {
    render(<SchedulesView initial={[SCHEDULE]} projects={[]} />);

    expect(screen.getByText("每日需求梳理")).toBeInTheDocument();
    expect(screen.getByText("直接执行")).toBeInTheDocument();
    expect(screen.getByText("每天 09:00")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "关闭「每日需求梳理」" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("toggles and runs a schedule", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(
      response({ data: { status: "succeeded", runId: "run_1" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<SchedulesView initial={[SCHEDULE]} projects={[]} />);

    await user.click(screen.getByRole("switch", { name: "关闭「每日需求梳理」" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/schedules/sch_1",
        expect.objectContaining({ method: "PATCH" }),
      ),
    );

    await user.click(screen.getByRole("button", { name: "立即执行" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/schedules/sch_1/run", { method: "POST" }),
    );
  });

  it("renders cards on small viewports", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: true,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    render(<SchedulesView initial={[SCHEDULE]} projects={[]} />);

    const cards = screen.getByTestId("schedule-cards");
    expect(cards).toHaveTextContent("每日需求梳理");
    expect(cards).toHaveTextContent("立即执行");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("creates a schedule from the dialog", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(response({ data: { ...SCHEDULE, id: "sch_new" } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<SchedulesView initial={[]} projects={[]} />);

    await user.click(screen.getByRole("button", { name: "+ 新建任务" }));
    expect(screen.getByRole("dialog", { name: "新建定时任务" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("名称"), "新任务");
    await user.type(screen.getByLabelText("输入上下文"), "整理需求");
    await user.click(screen.getByRole("button", { name: "保存并启用" }));

    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toMatchObject({
      name: "新任务",
      input_text: "整理需求",
      mode: "direct",
      target_agent_key: "martin",
      frequency: "daily",
    });
  });
});
