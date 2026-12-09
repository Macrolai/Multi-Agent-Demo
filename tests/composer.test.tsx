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
