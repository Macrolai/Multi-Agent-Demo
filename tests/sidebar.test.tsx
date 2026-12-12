// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar, type SidebarChat, type SidebarProject } from "@/components/sidebar";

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
  archivedAt: null,
  tasks: [
    {
      id: "conv_1",
      title: "登录页改版方案",
      updatedAt: "2026-12-09T11:00:00Z",
      messageCount: 3,
    },
  ],
};

const CHAT: SidebarChat = {
  id: "conv_chat",
  title: "没有项目归属的聊天",
  updatedAt: "2026-12-09T12:00:00Z",
  messageCount: 2,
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
    expect(screen.getByRole("link", { name: "设置" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "项目" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /官网改版/ })).toBeInTheDocument();
    expect(screen.queryByText(/清空演示数据/)).not.toBeInTheDocument();
    expect(screen.queryByText("本地工作区")).not.toBeInTheDocument();
  });

  it("collapses and expands the project section", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    const toggle = screen.getByRole("button", { name: "收起项目" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("list", { name: "项目列表" })).toBeInTheDocument();

    await user.click(toggle);

    expect(screen.getByRole("button", { name: "展开项目" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("list", { name: "项目列表" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "展开项目" }));

    expect(screen.getByRole("list", { name: "项目列表" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /官网改版/ })).toBeInTheDocument();
  });

  it("styles the project section like the other navigation entries", () => {
    render(<Sidebar projects={[BASE_PROJECT]} />);

    const toggle = screen.getByRole("button", { name: "收起项目" });
    expect(toggle).toHaveTextContent("项目");
    expect(toggle).toHaveClass("text-small", "font-medium", "text-ink-secondary");
    expect(toggle.querySelector("svg")).not.toBeNull();
  });

  it("keeps the vertical gap between navigation groups equal", () => {
    render(<Sidebar projects={[BASE_PROJECT]} chats={[CHAT]} />);

    const groups = [
      screen.getByRole("heading", { name: "项目" }).parentElement,
      screen.getByRole("heading", { name: "聊天" }).parentElement,
      screen.getByRole("link", { name: "定时任务" }).parentElement,
      screen.getByRole("link", { name: "设置" }).parentElement,
    ];

    for (const group of groups) {
      expect(group).toHaveClass("mt-4");
    }
  });

  it("puts project-less chats under a collapsible chat menu", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} chats={[CHAT]} />);

    expect(screen.getByRole("heading", { name: "聊天" })).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: "收起聊天" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("聊天");

    const list = screen.getByRole("list", { name: "聊天列表" });
    expect(list).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "没有项目归属的聊天" })).toHaveAttribute(
      "href",
      "/tasks/conv_chat",
    );

    await user.click(toggle);

    expect(screen.getByRole("button", { name: "展开聊天" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("list", { name: "聊天列表" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "展开聊天" }));
    expect(screen.getByRole("list", { name: "聊天列表" })).toBeInTheDocument();
  });

  it("keeps project tasks out of the chat menu", () => {
    render(<Sidebar projects={[BASE_PROJECT]} chats={[CHAT]} />);

    const chatList = screen.getByRole("list", { name: "聊天列表" });
    expect(chatList).toHaveTextContent("没有项目归属的聊天");
    expect(chatList).not.toHaveTextContent("登录页改版方案");
  });

  it("renders sidebar action tooltips in a body-level top layer so they cannot be clipped", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    for (const name of [
      "收起侧栏",
      "新建项目",
      "在「官网改版」中新建任务",
      "项目操作「官网改版」",
    ]) {
      const button = screen.getByRole("button", { name });
      await user.hover(button);
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip.parentElement).toBe(document.body);
      expect(tooltip.closest("aside")).toBeNull();
      expect(tooltip).toHaveClass("fixed", "z-[120]");
      expect(button).toHaveAttribute("aria-describedby", tooltip.id);

      await user.unhover(button);
      await waitFor(() =>
        expect(screen.queryByRole("tooltip")).not.toBeInTheDocument(),
      );
    }
  });

  it("renders conversation and chat tooltips in the same top layer", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} chats={[CHAT]} />);

    const chatButton = screen.getByRole("button", {
      name: "任务操作「没有项目归属的聊天」",
    });
    await user.hover(chatButton);
    let tooltip = await screen.findByRole("tooltip");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip).toHaveClass("fixed", "z-[120]");
    await user.unhover(chatButton);
    await waitFor(() =>
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: "展开「官网改版」任务" }));
    const taskButton = screen.getByRole("button", {
      name: "任务操作「登录页改版方案」",
    });
    await user.hover(taskButton);
    tooltip = await screen.findByRole("tooltip");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip.closest("aside")).toBeNull();
    expect(tooltip).toHaveClass("fixed", "z-[120]");
  });

  it("shows the tooltip for a disabled add-task action", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[{ ...BASE_PROJECT, folderStatus: "missing" }]} />);

    const button = screen.getByRole("button", { name: "请先恢复项目文件夹" });
    expect(button).toBeDisabled();

    await user.hover(button);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip).toHaveTextContent("请先恢复项目文件夹");
  });

  it("keeps long tooltips inside the viewport near the right and bottom edges", async () => {
    const user = userEvent.setup();
    const longName = "这是一个非常非常长的项目名称用于验证提示语在浏览器视口边缘不会被截断";
    const label = `项目操作「${longName}」`;
    const original = HTMLElement.prototype.getBoundingClientRect;
    const rect = (partial: Partial<DOMRect>): DOMRect =>
      ({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        toJSON: () => ({}),
        ...partial,
      }) as DOMRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "tooltip") {
          return rect({ width: 300, height: 120, left: 0, top: 0, right: 300, bottom: 120 });
        }
        if (this.getAttribute("aria-label") === label) {
          return rect({
            left: window.innerWidth - 40,
            top: window.innerHeight - 44,
            width: 20,
            height: 20,
            right: window.innerWidth - 20,
            bottom: window.innerHeight - 24,
          });
        }
        return original.call(this);
      });

    try {
      render(<Sidebar projects={[{ ...BASE_PROJECT, name: longName }]} />);
      await user.hover(screen.getByRole("button", { name: label }));
      const tooltip = await screen.findByRole("tooltip");
      await waitFor(() => expect(tooltip.style.visibility).toBe("visible"));

      const left = Number.parseFloat(tooltip.style.left);
      const top = Number.parseFloat(tooltip.style.top);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + 300).toBeLessThanOrEqual(window.innerWidth - 8);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top + 120).toBeLessThanOrEqual(window.innerHeight - 8);
      expect(top).toBeLessThan(window.innerHeight - 44);
      expect(tooltip.style.maxWidth).toBe("min(18rem, calc(100vw - 16px))");
      expect(tooltip).toHaveClass("whitespace-normal", "break-words");
      expect(tooltip).not.toHaveClass("whitespace-nowrap");
      expect(tooltip).toHaveTextContent(label);
    } finally {
      spy.mockRestore();
    }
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

  it("opens a draft in the project composer instead of creating an empty conversation", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "在「官网改版」中新建任务" }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/projects/prj_1"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("focuses the existing composer when a task is started from the project page", async () => {
    const user = userEvent.setup();
    nav.pathname = "/projects/prj_1";
    const listener = vi.fn();
    window.addEventListener("atoms:focus-composer", listener);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "在「官网改版」中新建任务" }));

    expect(listener).toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
    window.removeEventListener("atoms:focus-composer", listener);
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

  it("switches the collapsed rail logo into the expand button", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "收起侧栏" }));

    expect(screen.getByRole("link", { name: "首页" })).toHaveClass("justify-center");
    expect(screen.queryByRole("link", { name: "官网改版" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Atoms" })).not.toBeInTheDocument();

    const expand = screen.getByRole("button", { name: "展开侧栏" });
    const logo = expand.querySelector(".logo-expand-logo");
    expect(logo).not.toBeNull();
    expect(logo).toHaveClass("group-hover/icon:opacity-0");
    const panel = expand.querySelector(".logo-expand-icon");
    expect(panel).toHaveClass("opacity-0", "group-hover/icon:opacity-100");
    expect(panel).toHaveClass("group-focus-visible/icon:opacity-100");

    await user.hover(expand);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveAttribute("data-placement", "right");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip).toHaveClass("fixed", "z-[120]");
  });

  it("shows a single project entry in the collapsed rail and restores the list on click", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "展开「官网改版」任务" }));
    expect(screen.getByRole("link", { name: "登录页改版方案" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "收起侧栏" }));

    const entries = screen.getAllByRole("button", { name: "项目" });
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry).toHaveAttribute("aria-label", "项目");
    expect(entry).toHaveAttribute("title", "项目");
    expect(entry).toHaveClass("justify-center");
    expect(screen.queryByRole("link", { name: "官网改版" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "收起项目" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "登录页改版方案" })).not.toBeInTheDocument();

    await user.click(entry);

    expect(screen.getByRole("link", { name: "官网改版" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "登录页改版方案" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开「官网改版」任务" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("shows a single chat entry in the collapsed rail and restores the list on click", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} chats={[CHAT]} />);

    await user.click(screen.getByRole("button", { name: "收起侧栏" }));

    expect(screen.queryByRole("list", { name: "聊天列表" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "没有项目归属的聊天" }),
    ).not.toBeInTheDocument();
    const entries = screen.getAllByRole("button", { name: "聊天" });
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry).toHaveAttribute("aria-label", "聊天");
    expect(entry).toHaveAttribute("title", "聊天");
    expect(entry).toHaveClass("justify-center");

    await user.click(entry);

    expect(screen.getByRole("list", { name: "聊天列表" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "没有项目归属的聊天" })).toBeInTheDocument();
  });

  it("keeps one uniform icon-row rhythm in the collapsed rail", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} chats={[CHAT]} />);

    await user.click(screen.getByRole("button", { name: "收起侧栏" }));

    const expand = screen.getByRole("button", { name: "展开侧栏" });
    expect(expand.parentElement?.parentElement).toHaveClass("h-9");
    expect(screen.getByRole("link", { name: "首页" })).toHaveClass("h-9");
    const projectEntry = screen.getByRole("button", { name: "项目" });
    expect(projectEntry).toHaveClass("h-9");
    const chatEntry = screen.getByRole("button", { name: "聊天" });
    expect(chatEntry).toHaveClass("h-9");
    expect(screen.getByRole("link", { name: "定时任务" })).toHaveClass("h-9");

    expect(screen.getByRole("complementary")).toHaveClass("md:gap-y-2");
    expect(screen.getByRole("navigation", { name: "主导航" })).toHaveClass(
      "flex-col",
      "gap-2",
    );
    expect(projectEntry.parentElement).not.toHaveClass("mt-4");
    expect(chatEntry.parentElement).not.toHaveClass("mt-4");
    expect(screen.getByRole("link", { name: "定时任务" }).parentElement).not.toHaveClass(
      "mt-4",
    );
  });

  it("shows a loading indicator on tasks and chats whose run is still active", async () => {
    const user = userEvent.setup();
    render(
      <Sidebar
        projects={[
          {
            ...BASE_PROJECT,
            tasks: [{ ...BASE_PROJECT.tasks[0], runStatus: "running" }],
          },
        ]}
        chats={[{ ...CHAT, runStatus: "queued" }]}
      />,
    );

    const chatIndicator = screen.getByRole("status", { name: "排队中" });
    expect(chatIndicator).toHaveAttribute("title", "排队中");
    expect(chatIndicator.querySelector(".animate-spin")).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "展开「官网改版」任务" }));

    const taskIndicator = screen.getByRole("status", { name: "运行中" });
    expect(taskIndicator).toHaveAttribute("title", "运行中");
    expect(taskIndicator.querySelector(".animate-spin")).not.toBeNull();
  });

  it("hides the loading indicator once the run is no longer active", () => {
    render(
      <Sidebar
        projects={[
          {
            ...BASE_PROJECT,
            tasks: [{ ...BASE_PROJECT.tasks[0], runStatus: "done" }],
          },
        ]}
        chats={[{ ...CHAT, runStatus: null }]}
      />,
    );

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("does not highlight the project row when viewing one of its tasks", async () => {
    nav.pathname = "/tasks/conv_1";
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { projectId: "prj_1" } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await waitFor(() =>
      expect(screen.getByRole("link", { name: "登录页改版方案" })).toBeInTheDocument(),
    );
    const projectLink = screen.getByRole("link", { name: /官网改版/ });
    expect(projectLink.parentElement).not.toHaveClass("bg-brand-tint8");
  });
});

describe("project actions", () => {
  function response(body: unknown, ok = true): Response {
    return { ok, json: async () => body } as Response;
  }

  it("opens the ⋯ menu with edit, rebind, open and delete", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "项目操作「官网改版」" }));

    expect(screen.getByRole("menu", { name: "项目操作「官网改版」" })).toBeInTheDocument();
    for (const label of ["编辑项目", "重新绑定文件夹", "在文件管理器中打开", "归档项目", "删除项目"]) {
      expect(screen.getByRole("menuitem", { name: label })).toBeInTheDocument();
    }
  });

  it("renders the project menu in a body-level floating layer so it is not clipped", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "项目操作「官网改版」" }));

    const menu = await screen.findByRole("menu", { name: "项目操作「官网改版」" });
    expect(menu.closest("aside")).toBeNull();
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveAttribute("data-floating-root");
    expect(menu).toHaveClass("fixed");
  });

  it("archives a project from its action menu", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: {} }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "项目操作「官网改版」" }));
    await user.click(screen.getByRole("menuitem", { name: "归档项目" }));

    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/prj_1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ archived: true }),
      }),
    );
  });

  it("archives and deletes a conversation from its row menu", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: {} }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "展开「官网改版」任务" }));
    await user.click(screen.getByRole("button", { name: "任务操作「登录页改版方案」" }));
    await user.click(screen.getByRole("menuitem", { name: "归档任务" }));

    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv_1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ archived: true }),
      }),
    );

    await user.click(screen.getByRole("button", { name: "任务操作「登录页改版方案」" }));
    await user.click(screen.getByRole("menuitem", { name: "删除任务" }));
    const dialog = screen.getByRole("dialog", { name: "删除任务「登录页改版方案」？" });
    await user.click(within(dialog).getByRole("button", { name: "删除任务" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/conversations/conv_1", {
        method: "DELETE",
      }),
    );
  });

  it("lists archived projects and conversations and restores them", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: {} }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <Sidebar
        projects={[]}
        archivedProjects={[{ ...BASE_PROJECT, archivedAt: "2026-12-10T00:00:00Z" }]}
        archivedChats={[{ ...CHAT, archivedAt: "2026-12-10T00:00:00Z" } as SidebarChat]}
      />,
    );

    expect(screen.getByRole("button", { name: "收起已归档" })).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "已归档列表" });
    expect(within(list).getByRole("link", { name: "官网改版" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "没有项目归属的聊天" })).toBeInTheDocument();

    const projectRow = within(list).getByRole("link", { name: "官网改版" }).parentElement!;
    await user.click(within(projectRow).getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/prj_1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ archived: false }),
      }),
    );

    const chatRow = within(list).getByRole("link", { name: "没有项目归属的聊天" })
      .parentElement!;
    await user.click(within(chatRow).getByRole("button", { name: "恢复" }));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv_chat",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ archived: false }),
      }),
    );
  });

  it("supports arrow-key navigation inside the project menu", async () => {
    const user = userEvent.setup();
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "项目操作「官网改版」" }));
    const edit = screen.getByRole("menuitem", { name: "编辑项目" });
    await waitFor(() => expect(edit).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "重新绑定文件夹" })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(edit).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "项目操作「官网改版」" })).not.toBeInTheDocument(),
    );
  });

  it("edits the project name and refreshes the sidebar", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(
      response({ data: { ...BASE_PROJECT, name: "新官网改版" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "项目操作「官网改版」" }));
    await user.click(screen.getByRole("menuitem", { name: "编辑项目" }));

    expect(screen.getByRole("dialog", { name: "编辑项目" })).toBeInTheDocument();
    const nameInput = screen.getByLabelText("项目名称");
    expect(nameInput).toHaveValue("官网改版");
    await user.clear(nameInput);
    await user.type(nameInput, "新官网改版");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/prj_1",
      expect.objectContaining({ method: "PATCH" }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({ name: "新官网改版", description: "" });
  });

  it("confirms deletion with the task count and file retention notice", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(response({ data: { deleted: true } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[{ ...BASE_PROJECT, taskCount: 3 }]} />);

    await user.click(screen.getByRole("button", { name: "项目操作「官网改版」" }));
    await user.click(screen.getByRole("menuitem", { name: "删除项目" }));

    const dialog = screen.getByRole("dialog", { name: "删除项目「官网改版」？" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent("3 个任务");
    expect(dialog).toHaveTextContent("文件夹内容不会被删除");

    await user.click(screen.getByRole("button", { name: "删除项目" }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/"));
    expect(fetchMock).toHaveBeenCalledWith("/api/projects/prj_1", { method: "DELETE" });
    expect(nav.refresh).toHaveBeenCalled();
  });

  it("rebinds to a validated folder", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ data: { ok: true, path: "/Users/demo/新文件夹" } }))
      .mockResolvedValueOnce(
        response({
          data: {
            project: { ...BASE_PROJECT, folderPath: "/Users/demo/新文件夹" },
            migration: { copied: 0, skipped: 0, conflicts: 0, missing: 0 },
            warning: null,
          },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[BASE_PROJECT]} />);

    await user.click(screen.getByRole("button", { name: "项目操作「官网改版」" }));
    await user.click(screen.getByRole("menuitem", { name: "重新绑定文件夹" }));

    expect(screen.getByRole("dialog", { name: "重新绑定文件夹" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("新文件夹"), "/Users/demo/新文件夹");
    await user.click(screen.getByRole("button", { name: "校验" }));
    await screen.findByText(/目录可写/);
    await user.click(screen.getByRole("button", { name: "确认重新绑定" }));

    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/projects/prj_1/folder/rebind",
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body).toEqual({ folder_path: "/Users/demo/新文件夹", migrate: true });
  });

  it("opens the task drawer for projects with more than five tasks", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(
      response({
        data: [
          {
            id: "conv_1",
            title: "登录页改版方案",
            projectId: "prj_1",
            projectName: "官网改版",
            createdAt: "2026-12-09T10:00:00Z",
            updatedAt: "2026-12-09T11:00:00Z",
            messageCount: 3,
            latestRunStatus: "running",
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[{ ...BASE_PROJECT, taskCount: 7 }]} />);

    await user.click(screen.getByRole("button", { name: "展开「官网改版」任务" }));
    await user.click(screen.getByRole("button", { name: "查看全部" }));

    const drawer = await screen.findByRole("dialog", { name: "全部任务" });
    expect(drawer).toHaveTextContent("登录页改版方案");
    expect(drawer).toHaveTextContent("3 条消息");
    expect(within(drawer).getByRole("status", { name: "运行中" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/projects/prj_1/conversations");
  });
});

describe("new project folder picker", () => {
  it("fills and validates the folder returned by the runtime picker", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { path: "/Users/demo/picked" } }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { ok: true, path: "/Users/demo/picked" } }),
      });
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[]} />);

    await user.click(screen.getByRole("button", { name: "新建项目" }));
    await user.click(screen.getByRole("button", { name: "选择" }));

    await waitFor(() => expect(screen.getByLabelText("本地文件夹 *")).toHaveValue("/Users/demo/picked"));
    expect(await screen.findByText(/目录可写/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/runtime/folder-picker");
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/runtime/folders/validate",
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("new project creation", () => {
  it("creates the project once the folder validates", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { ok: true, path: "/Users/demo/新项目" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { ...BASE_PROJECT, id: "prj_new", name: "新项目" } }),
      });
    vi.stubGlobal("fetch", fetchMock);
    render(<Sidebar projects={[]} />);

    await user.click(screen.getByRole("button", { name: "新建项目" }));
    await user.type(screen.getByLabelText("项目名称"), "新项目");
    await user.type(screen.getByLabelText("本地文件夹 *"), "/Users/demo/新项目");
    await user.click(screen.getByRole("button", { name: "校验" }));
    await screen.findByText(/目录可写/);
    await user.click(screen.getByRole("button", { name: "创建项目" }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/projects/prj_new"));
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body).toEqual({
      name: "新项目",
      description: "",
      folder_path: "/Users/demo/新项目",
    });
  });
});
