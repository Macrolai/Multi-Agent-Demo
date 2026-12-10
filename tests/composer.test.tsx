// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "@/components/composer";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

function response(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

describe("composer", () => {
  it("opens the attachment/context menu from its own plus", async () => {
    const user = userEvent.setup();
    render(<Composer />);

    await user.click(screen.getByRole("button", { name: "添加附件或上下文" }));

    expect(screen.getByRole("menu", { name: "添加附件或上下文" })).toBeInTheDocument();
    expect(screen.getByText("上传附件")).toBeInTheDocument();
    expect(screen.getByText("关联上下文")).toBeInTheDocument();
    expect(screen.getByText("创建定时任务")).toBeInTheDocument();
  });

  it("keeps send disabled until there is text", async () => {
    const user = userEvent.setup();
    render(<Composer />);

    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeDisabled();

    await user.type(screen.getByRole("textbox", { name: "描述目标" }), "做一份方案");
    expect(send).toBeEnabled();
  });

  it("animates the empty-state placeholder character by character", () => {
    vi.useFakeTimers();
    try {
      render(<Composer placeholder="描述你想完成的目标…" />);
      const ghost = screen.getByTestId("animated-placeholder");
      expect(ghost.textContent?.length ?? 0).toBeLessThan("描述你想完成的目标…".length);
      act(() => {
        vi.advanceTimersByTime(900);
      });
      expect((ghost.textContent ?? "").length).toBeGreaterThan(0);
      expect(ghost.textContent).not.toBe("描述你想完成的目标…");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rotates several placeholder phrases in the empty input", () => {
    vi.useFakeTimers();
    try {
      render(<Composer placeholderPhrases={["第一条 Agent 提示", "第二条 Agent 提示"]} />);

      const ghost = screen.getByTestId("animated-placeholder");
      const seen = new Set<string>();
      for (let step = 0; step < 160; step += 1) {
        act(() => {
          vi.advanceTimersByTime(100);
        });
        const text = ghost.textContent ?? "";
        for (const phrase of ["第一条 Agent 提示", "第二条 Agent 提示"]) {
          if (text.includes(phrase)) seen.add(phrase);
        }
      }

      expect(seen.size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("links a project from the composer before sending", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ data: { id: "conv_new" } }))
      .mockResolvedValueOnce(response({ data: { message: { id: "msg_1" } } }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <Composer
        projects={[{ id: "prj_1", name: "官网改版", folderStatus: "ok" }]}
      />,
    );

    const picker = screen.getByRole("button", { name: "关联项目" });
    expect(picker).toHaveTextContent("未关联");
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "官网改版" }));
    expect(picker).toHaveTextContent("官网改版");

    await user.type(screen.getByRole("textbox", { name: "描述目标" }), "整理需求");
    await user.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toEqual({ project_id: "prj_1" });
  });

  it("shows usage guidance in the animated placeholder", () => {
    vi.useFakeTimers();
    try {
      render(<Composer />);
      const ghost = screen.getByTestId("animated-placeholder");
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(ghost).toHaveTextContent("@某个 Agent 执行");
      expect(ghost).toHaveTextContent("# 关联项目上下文");
      expect(ghost.textContent).not.toContain("例如");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the agent menu from an @ typed inside the input", async () => {
    const user = userEvent.setup();
    render(<Composer />);
    const textbox = screen.getByRole("textbox", { name: "描述目标" });

    await user.type(textbox, "整理需求 @");
    expect(screen.getByRole("listbox", { name: "选择 Agent" })).toBeInTheDocument();

    await user.click(screen.getByRole("option", { name: /Martin/ }));

    expect(textbox).toHaveValue("整理需求 @Martin ");
    expect(screen.queryByRole("listbox", { name: "选择 Agent" })).not.toBeInTheDocument();
  });

  it("inserts an @agent mention with the keyboard", async () => {
    const user = userEvent.setup();
    render(<Composer />);
    const textbox = screen.getByRole("textbox", { name: "描述目标" });

    await user.type(textbox, "@mark");
    expect(screen.getByRole("listbox", { name: "选择 Agent" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Michael/ })).not.toBeInTheDocument();

    await user.keyboard("{Enter}");
    expect(textbox).toHaveValue("@Mark ");
  });

  it("opens context and attachment actions from a # typed inside the input", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(response({ data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer projectId="prj_1" />);
    const textbox = screen.getByRole("textbox", { name: "描述目标" });

    await user.type(textbox, "整理 #");
    expect(screen.getByRole("listbox", { name: "插入上下文或附件" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /新增附件/ })).toBeInTheDocument();
    expect(textbox).toHaveValue("整理 #");

    await user.click(screen.getByRole("option", { name: /关联项目上下文/ }));

    expect(textbox).toHaveValue("整理 ");
    expect(await screen.findByRole("dialog", { name: "关联上下文" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("project_id=prj_1"),
    );
  });
});

describe("composer attachments and context", () => {
  it("uploads a file and shows a chip", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { id: "att_1", name: "需求.md", size: 1200, kind: "text" },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<Composer conversationId="conv_1" projectId="prj_1" />);

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await user.upload(input, new File(["# 需求"], "需求.md", { type: "text/markdown" }));

    expect(await screen.findByText("需求.md")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/attachments",
      expect.objectContaining({ method: "POST" }),
    );
    expect(screen.getByRole("button", { name: "移除附件 需求.md" })).toBeInTheDocument();
  });

  it("links a historical conversation as context", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: "conv_2",
            title: "历史方案",
            projectId: null,
            projectName: null,
            createdAt: "2026-12-09T10:00:00Z",
            updatedAt: "2026-12-09T11:00:00Z",
            messageCount: 4,
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer conversationId="conv_1" />);

    await user.click(screen.getByRole("button", { name: "添加附件或上下文" }));
    await user.click(screen.getByRole("menuitem", { name: /关联上下文/ }));
    expect(await screen.findByRole("dialog", { name: "关联上下文" })).toBeInTheDocument();

    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "关联所选任务" }));

    expect(await screen.findByText("历史方案")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "移除上下文 历史方案" })).toBeInTheDocument();
  });
});
