// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown";

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("markdown output formatting", () => {
  it("renders a fenced Shell code block with its language label", () => {
    render(<Markdown text={"```shell\nnpm test\nnpm run build\n```"} />);

    expect(screen.getByText("Shell")).toBeInTheDocument();
    expect(screen.getByText(/npm test/)).toBeInTheDocument();
    expect(screen.queryByText(/```/)).not.toBeInTheDocument();
  });

  it("keeps Markdown inside a code fence literal", () => {
    render(<Markdown text={"```markdown\n**不要加粗**\n- 不是列表\n```"} />);

    expect(screen.getByText("Markdown")).toBeInTheDocument();
    expect(screen.getByText(/\*\*不要加粗\*\*/)).toBeInTheDocument();
    expect(screen.queryByText("不要加粗")).not.toBeInTheDocument();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("treats an unclosed fence as a code block while streaming", () => {
    render(<Markdown text={"```bash\necho hello"} />);

    expect(screen.getByText("Shell")).toBeInTheDocument();
    expect(screen.getByText(/echo hello/)).toBeInTheDocument();
  });

  it("renders inline emphasis, code and safe links", () => {
    render(
      <Markdown
        text={"**加粗**、*斜体*、~~删除~~、`code` 与 [Atoms](https://atoms.dev)"}
      />,
    );

    expect(screen.getByText("加粗").tagName).toBe("STRONG");
    expect(screen.getByText("斜体").tagName).toBe("EM");
    expect(screen.getByText("删除").tagName).toBe("DEL");
    expect(screen.getByText("code").tagName).toBe("CODE");
    const link = screen.getByRole("link", { name: "Atoms" });
    expect(link).toHaveAttribute("href", "https://atoms.dev");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("renders an unsafe link as plain text", () => {
    render(<Markdown text={"[危险](ftp://example.com/file)"} />);

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText("[危险](ftp://example.com/file)")).toBeInTheDocument();
  });

  it("renders a Markdown table", () => {
    render(
      <Markdown
        text={"| 工具 | 用途 |\n| --- | --- |\n| Shell | 执行命令 |\n| Markdown | 排版文档 |"}
      />,
    );

    expect(screen.getByRole("columnheader", { name: "工具" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "用途" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Shell" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "排版文档" })).toBeInTheDocument();
  });

  it("copies the code body without the fence or language label", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const toasts: string[] = [];
    function onToast(event: Event) {
      toasts.push((event as CustomEvent<{ message: string }>).detail.message);
    }
    window.addEventListener("atoms:toast", onToast);

    try {
      render(<Markdown text={"```shell\nnpm test\nnpm run build\n```"} />);
      await user.click(screen.getByRole("button", { name: "复制代码" }));

      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("npm test\nnpm run build"),
      );
      expect(toasts).toContain("已复制代码");
    } finally {
      window.removeEventListener("atoms:toast", onToast);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
    }
  });
});
