// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar, type SidebarProject } from "@/components/sidebar";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), pathname: "/" }));

vi.mock("next/navigation", () => ({
  useRouter: () => nav,
  usePathname: () => nav.pathname,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

const BASE_PROJECT: SidebarProject = {
  id: "prj_1",
  name: "官网改版",
  description: null,
  folderPath: "/Users/demo/官网改版",
  folderName: "官网改版",
  folderStatus: "ok",
  boundAt: "2026-12-09T10:00:00Z",
  lastVerifiedAt: "2026-12-09T10:00:00Z",
  createdAt: "2026-12-09T10:00:00Z",
  updatedAt: "2026-12-09T10:00:00Z",
  taskCount: 1,
  lastActivityAt: "2026-12-09T11:00:00Z",
  tasks: [
    {
      id: "conv_1",
      title: "登录页改版方案",
      updatedAt: "2026-12-09T11:00:00Z",
      messageCount: 3,
    },
  ],
};

beforeEach(() => {
  nav.push.mockReset();
  nav.refresh.mockReset();
  nav.pathname = "/";
  vi.unstubAllGlobals();
});

describe("sidebar", () => {
  it("renders the final navigation shape without a demo reset entry", () => {
    render(<Sidebar projects={[BASE_PROJECT]} />);

    expect(screen.getByRole("link", { name: "首页" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "定时任务" })).toBeInTheDocument();
    expect(screen.getByText("项目")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /官网改版/ })).toBeInTheDocument();
    expect(screen.queryByText(/清空演示数据/)).not.toBeInTheDocument();
  });

  it("distinguishes the two sidebar plus affordances with their own tooltips", () => {
    render(<Sidebar projects={[BASE_PROJECT]} />);

    expect(screen.getByRole("button", { name: "新建项目" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "在「官网改版」中新建任务" })).toBeInTheDocument();
  });

  it("opens the new project dialog from the section plus", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[]} />);

    await user.click(screen.getByRole("button", { name: "新建项目" }));

    expect(screen.getByRole("dialog", { name: "新建项目" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建项目" })).toBeDisabled();
  });

  it("creates a task under the project and navigates to it", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ data: { id: "conv_new" } }) });
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "在「官网改版」中新建任务" }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/tasks/conv_new"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("reuses an existing empty task instead of creating another", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <Sidebar
        projects={[
          {
            ...BASE_PROJECT,
            tasks: [{ id: "conv_empty", title: "新任务", updatedAt: "2026-12-09T11:00:00Z", messageCount: 0 }],
          },
        ]}
      />,
    );

    await user.click(screen.getByRole("button", { name: "在「官网改版」中新建任务" }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/tasks/conv_empty"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("disables creating tasks when the folder is unavailable", () => {
    render(
      <Sidebar projects={[{ ...BASE_PROJECT, folderStatus: "missing" }]} />,
    );

    expect(screen.getByRole("button", { name: "请先恢复项目文件夹" })).toBeDisabled();
  });

  it("expands a project to show its recent tasks", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "展开「官网改版」任务" }));

    expect(screen.getByRole("link", { name: "登录页改版方案" })).toBeInTheDocument();
  });
});
