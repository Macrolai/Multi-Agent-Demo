// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HomeStart } from "@/components/home-start";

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

  it("fills the composer from an example without sending it", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<HomeStart />);

    await user.click(screen.getByRole("button", { name: "帮我做一份登录页改版方案" }));

    expect(screen.getByRole("textbox", { name: "描述目标" })).toHaveValue(
      "帮我做一份登录页改版方案",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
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
