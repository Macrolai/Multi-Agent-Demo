// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "@/components/composer";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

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
