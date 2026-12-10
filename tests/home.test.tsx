// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HomeStart } from "@/components/home-start";
import { AGENTS, AGENT_HINT_ORDER, agentHintText } from "@/lib/agents";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => nav,
  usePathname: () => "/",
}));

function response(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

beforeEach(() => {
  nav.push.mockReset();
  nav.refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("home start state", () => {
  it("shows the no-project greeting and disables sending while empty", () => {
    render(<HomeStart />);

    expect(screen.getByTestId("greeting")).toHaveTextContent("今天想做点什么");
    expect(screen.getByText("描述目标，团队会分工完成")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("embeds the project name in the greeting", () => {
    render(<HomeStart project={{ id: "prj_1", name: "官网改版" }} />);

    expect(screen.getByTestId("greeting")).toHaveTextContent(
      "今天想在 官网改版 项目做点什么",
    );
  });

  it("does not repeat 项目 when the project name already ends with it", () => {
    render(<HomeStart project={{ id: "prj_2", name: "品牌项目" }} />);

    const greeting = screen.getByTestId("greeting");
    expect(greeting).toHaveTextContent("今天想在 品牌项目 做点什么");
    expect(greeting.textContent).not.toContain("项目项目");
  });

  it("rotates every agent hint inside the composer input and never shows 试试", () => {
    vi.useFakeTimers();
    try {
      render(<HomeStart />);

      expect(screen.queryByText(/试试/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /填入提示语/ })).not.toBeInTheDocument();

      const hint = screen.getByTestId("animated-placeholder");
      const phrases = AGENT_HINT_ORDER.map((key) => agentHintText(key));
      const seen = new Set<string>();
      for (let step = 0; step < 400; step += 1) {
        act(() => {
          vi.advanceTimersByTime(100);
        });
        const text = hint.textContent ?? "";
        for (const phrase of phrases) {
          if (text.includes(phrase)) seen.add(phrase);
        }
      }

      for (const phrase of phrases) {
        expect(seen.has(phrase)).toBe(true);
      }
      expect(phrases).toEqual(
        expect.arrayContaining([`@Mark ${AGENTS.mark.hint}`, `@Max ${AGENTS.max.hint}`]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("describes every agent's role for assistive technology", () => {
    render(<HomeStart />);

    for (const key of AGENT_HINT_ORDER) {
      expect(
        screen.getByText(new RegExp(`${AGENTS[key].name} 负责${AGENTS[key].role}`)),
      ).toBeInTheDocument();
    }
  });

  it("creates a normal task and posts the first message on send", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ data: { id: "conv_new" } }))
      .mockResolvedValueOnce(
        response({ data: { message: { id: "msg_1" }, conversation: { id: "conv_new" } } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    render(<HomeStart />);

    await user.type(screen.getByRole("textbox", { name: "描述目标" }), "帮我做一份登录页改版方案");
    await user.click(screen.getByRole("button", { name: "发送" }));

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/conversations",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/conversations/conv_new/messages",
      expect.objectContaining({ method: "POST" }),
    );
    expect(nav.push).toHaveBeenCalledWith("/tasks/conv_new");
  });

  it("keeps the draft when the task scope cannot send", () => {
    render(<HomeStart project={{ id: "prj_3", name: "失效项目" }} disabled disabledHint="文件夹不可用" />);

    expect(screen.getByRole("textbox", { name: "描述目标" })).toBeDisabled();
    expect(screen.getByText("文件夹不可用")).toBeInTheDocument();
  });
});
