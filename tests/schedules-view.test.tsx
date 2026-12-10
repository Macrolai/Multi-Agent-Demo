// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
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

  it("drives the custom dropdowns and time picker when creating a schedule", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(response({ data: { ...SCHEDULE, id: "sch_new" } }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <SchedulesView
        initial={[]}
        projects={[{ id: "prj_1", name: "官网改版", folderStatus: "ok" }]}
      />,
    );

    await user.click(screen.getByRole("button", { name: "+ 新建任务" }));
    await user.type(screen.getByLabelText("名称"), "周报");
    await user.type(screen.getByLabelText("输入上下文"), "汇总本周进展");

    await user.click(screen.getByRole("combobox", { name: "项目" }));
    await user.click(screen.getByRole("option", { name: "官网改版" }));

    await user.click(screen.getByRole("combobox", { name: "触发频率" }));
    const frequencyList = screen.getByRole("listbox", { name: "触发频率" });
    expect(frequencyList.closest("[data-modal-panel]")).toBeNull();
    expect(frequencyList).toHaveAttribute("data-floating-root");
    await user.click(within(frequencyList).getByRole("option", { name: "每周" }));

    await user.click(screen.getByRole("combobox", { name: "星期" }));
    await user.click(screen.getByRole("option", { name: "周三" }));

    await user.click(screen.getByRole("combobox", { name: "时间" }));
    await user.click(
      within(screen.getByRole("listbox", { name: "小时" })).getByRole("option", { name: "10" }),
    );
    await user.click(
      within(screen.getByRole("listbox", { name: "分钟" })).getByRole("option", { name: "30" }),
    );
    expect(screen.getByRole("combobox", { name: "时间" })).toHaveTextContent("10:30");

    await user.click(screen.getByRole("button", { name: "保存并启用" }));

    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toMatchObject({
      project_id: "prj_1",
      frequency: "weekly",
      at: "3,10:30",
    });
  });

  it("supports keyboard selection in the custom dropdowns and time picker", async () => {
    const user = userEvent.setup();
    render(<SchedulesView initial={[]} projects={[]} />);
    await user.click(screen.getByRole("button", { name: "+ 新建任务" }));

    const frequency = screen.getByRole("combobox", { name: "触发频率" });
    await user.click(frequency);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(frequency).toHaveTextContent("每周");

    const weekday = screen.getByRole("combobox", { name: "星期" });
    await user.click(weekday);
    await user.keyboard("{End}{Enter}");
    expect(weekday).toHaveTextContent("周六");

    const time = screen.getByRole("combobox", { name: "时间" });
    await user.click(time);
    await user.keyboard("{ArrowUp}{Enter}");
    await user.keyboard("{ArrowUp}{Enter}");
    expect(time).toHaveTextContent("10:01");
  });
});
