// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MessageList } from "@/components/message-list";
import type { MessageSummary } from "@/lib/conversations";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/" }));

function message(id: string, content: string, senderType: "user" | "agent" = "user"): MessageSummary {
  return {
    id,
    conversationId: "conv_1",
    senderType,
    senderKey: senderType === "agent" ? "mark" : null,
    contentMd: content,
    thinkingMd: null,
    runId: null,
    createdAt: new Date(2026, 11, 9, 10, Number(id.replace(/\D/g, "")) || 0).toISOString(),
  };
}

const INITIAL = {
  items: Array.from({ length: 10 }, (_, index) => message(`msg_${index + 6}`, `第 ${index + 6} 条`)),
  hasMore: true,
  totalBefore: 5,
};

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("message list", () => {
  it("loads an earlier page and keeps the current messages", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          items: Array.from({ length: 5 }, (_, index) => message(`msg_${index + 1}`, `第 ${index + 1} 条`)),
          has_more: false,
          total_before: 0,
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<MessageList conversationId="conv_1" initial={INITIAL} />);

    expect(screen.getByText("第 6 条")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "查看更早的 5 条" }));

    await waitFor(() => expect(screen.getByText("第 1 条")).toBeInTheDocument());
    expect(screen.getByText("第 10 条")).toBeInTheDocument();
    expect(screen.getByText("没有更早的消息了")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv_1/messages?limit=10&before=msg_6",
    );
  });

  it("shows the artifact status line for an agent message", () => {
    render(
      <MessageList
        conversationId="conv_1"
        artifacts={[
          {
            id: "art_1",
            runId: "run_1",
            taskId: "task_1",
            agentKey: "mark",
            seq: 1,
            fileName: "01-mark-需求说明.md",
            relativePath: "runs/x/01-mark-需求说明.md",
            status: "written",
            errorMessage: null,
          },
        ]}
        initial={{
          items: [
            {
              ...message("msg_2", "## 需求说明\n\n正文", "agent"),
              runId: "run_1",
            },
          ],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    expect(screen.getByText("runs/x/01-mark-需求说明.md")).toBeInTheDocument();
    expect(screen.getByText("✓ 已保存")).toBeInTheDocument();
  });

  it("shows every generated file on the agent message", () => {
    render(
      <MessageList
        conversationId="conv_1"
        artifacts={[
          {
            id: "art_1",
            runId: "run_1",
            taskId: "task_1",
            agentKey: "mark",
            seq: 1,
            fileName: "01-mark-需求说明.md",
            relativePath: "runs/x/01-mark-需求说明.md",
            status: "written",
            errorMessage: null,
            files: [
              { path: "src/crawl.py", size: 120, status: "delivered" },
              { path: "config/defaults.json", size: 40, status: "delivered" },
            ],
          },
        ]}
        initial={{
          items: [
            {
              ...message("msg_2", "## 需求说明\n\n正文", "agent"),
              runId: "run_1",
            },
          ],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    expect(screen.getByRole("button", { name: "查看 src/crawl.py" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看 config/defaults.json" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下载 src/crawl.py" })).toBeInTheDocument();
  });

  it("opens a generated file from the conversation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          path: "src/crawl.py",
          content: "print('hello')",
          size: 14,
          storage: "cloud",
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MessageList
        conversationId="conv_1"
        artifacts={[
          {
            id: "art_1",
            runId: "run_1",
            taskId: "task_1",
            agentKey: "mark",
            seq: 1,
            fileName: "01-mark-需求说明.md",
            relativePath: "runs/x/01-mark-需求说明.md",
            status: "written",
            errorMessage: null,
            storage: "cloud",
            files: [{ path: "src/crawl.py", size: 14, status: "delivered" }],
          },
        ]}
        initial={{
          items: [
            {
              ...message("msg_2", "## 需求说明\n\n正文", "agent"),
              runId: "run_1",
            },
          ],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "查看 src/crawl.py" }));
    await waitFor(() => expect(screen.getByText("print('hello')")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/artifacts/art_1/files?path=src%2Fcrawl.py",
    );
  });

  it("shows server-managed output and files for an ordinary conversation", () => {
    render(
      <MessageList
        conversationId="conv_1"
        artifacts={[
          {
            id: "art_cloud",
            runId: "run_1",
            taskId: "task_1",
            agentKey: "mark",
            seq: 1,
            fileName: "01-mark-需求说明.md",
            relativePath: "runs/x/01-mark-需求说明.md",
            status: "written",
            errorMessage: null,
            storage: "cloud",
            files: [{ path: "cloud-only/crawl.py", size: 120, status: "delivered" }],
          },
        ]}
        initial={{
          items: [
            {
              ...message("msg_2", "## 需求说明\n\n正文", "agent"),
              runId: "run_1",
            },
          ],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    expect(screen.getByText("✓ 已保存到云端")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查看 cloud-only/crawl.py" })).toBeInTheDocument();
    // 云端产出不暴露服务端相对路径。
    expect(screen.queryByText("runs/x/01-mark-需求说明.md")).not.toBeInTheDocument();
  });

  it("renders user and agent messages differently", () => {
    render(
      <MessageList
        conversationId="conv_1"
        initial={{
          items: [message("msg_1", "用户目标"), message("msg_2", "## 需求说明\n\n正文", "agent")],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    expect(screen.getByText("用户目标")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "需求说明" })).toBeInTheDocument();
    expect(screen.getByText("Mark")).toBeInTheDocument();
  });

  it("formats agent output code blocks in the conversation", () => {
    render(
      <MessageList
        conversationId="conv_1"
        initial={{
          items: [
            message(
              "msg_2",
              "## 实现说明\n\n```shell\nnpm test\nnpm run build\n```\n\n已完成。",
              "agent",
            ),
          ],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    expect(screen.getByRole("heading", { name: "实现说明" })).toBeInTheDocument();
    expect(screen.getByText("Shell")).toBeInTheDocument();
    expect(screen.getByText(/npm run build/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制代码" })).toBeInTheDocument();
    expect(screen.queryByText(/```/)).not.toBeInTheDocument();
  });

  it("keeps an agent's thinking process expandable after refresh", () => {
    render(
      <MessageList
        conversationId="conv_1"
        initial={{
          items: [
            {
              ...message("msg_2", "## 需求说明\n\n正文", "agent"),
              thinkingMd: "先确认目标与验收标准，再收敛范围。",
            },
          ],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    expect(screen.getByText("思考过程")).toBeInTheDocument();
    expect(screen.getByText("先确认目标与验收标准，再收敛范围。")).toBeInTheDocument();
  });
});

describe("message quote and copy actions", () => {
  it("renders the quoted message for a reply", () => {
    render(
      <MessageList
        conversationId="conv_1"
        initial={{
          items: [
            {
              ...message("msg_2", "回复内容", "user"),
              replyToMessageId: "msg_1",
              replyTo: {
                id: "msg_1",
                senderType: "agent",
                senderKey: "mark",
                contentMd: "原始需求正文",
                createdAt: "2026-12-09T10:00:00.000Z",
              },
            },
          ],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    expect(screen.getByText("引用 Mark")).toBeInTheDocument();
    expect(screen.getByText(/原始需求正文/)).toBeInTheDocument();
  });

  it("copies the complete message body", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = navigator.clipboard;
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
      render(
        <MessageList
          conversationId="conv_1"
          initial={{
            items: [message("msg_1", "## 需求说明\n\n完整正文", "agent")],
            hasMore: false,
            totalBefore: 0,
          }}
        />,
      );

      await userEvent.click(screen.getByRole("button", { name: "复制消息" }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("## 需求说明\n\n完整正文"),
      );
      expect(toasts).toContain("已复制消息");
    } finally {
      window.removeEventListener("atoms:toast", onToast);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: original,
      });
    }
  });

  it("dispatches a quote event with traceable message fields", async () => {
    const received: unknown[] = [];
    function onQuote(event: Event) {
      received.push((event as CustomEvent).detail);
    }
    window.addEventListener("atoms:quote-message", onQuote);
    try {
      render(
        <MessageList
          conversationId="conv_1"
          initial={{
            items: [message("msg_1", "## 需求说明\n\n完整正文", "agent")],
            hasMore: false,
            totalBefore: 0,
          }}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "引用回复" }));
      expect(received[0]).toMatchObject({
        id: "msg_1",
        conversationId: "conv_1",
        senderType: "agent",
        senderKey: "mark",
        contentMd: "## 需求说明\n\n完整正文",
      });
    } finally {
      window.removeEventListener("atoms:quote-message", onQuote);
    }
  });
});

describe("message context action", () => {
  it("dispatches a message-level context event with the full body", async () => {
    const received: unknown[] = [];
    function onContext(event: Event) {
      received.push((event as CustomEvent).detail);
    }
    window.addEventListener("atoms:context-message", onContext);
    try {
      render(
        <MessageList
          conversationId="conv_1"
          initial={{
            items: [message("msg_ctx", "被加入上下文的消息", "agent")],
            hasMore: false,
            totalBefore: 0,
          }}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "加入上下文" }));
      expect(received[0]).toMatchObject({
        id: "msg_ctx",
        conversationId: "conv_1",
        senderKey: "mark",
        contentMd: "被加入上下文的消息",
      });
    } finally {
      window.removeEventListener("atoms:context-message", onContext);
    }
  });
});

describe("message list scroll controls", () => {
  function stampScrollBox(element: HTMLElement, box: { scrollHeight: number; clientHeight: number }) {
    Object.defineProperty(element, "scrollHeight", {
      configurable: true,
      get: () => box.scrollHeight,
    });
    Object.defineProperty(element, "clientHeight", {
      configurable: true,
      get: () => box.clientHeight,
    });
  }

  it("shows a single circular arrow button that jumps to the opposite edge", async () => {
    render(<MessageList conversationId="conv_1" initial={INITIAL} />);
    const scroll = screen.getByTestId("message-scroll");
    stampScrollBox(scroll, { scrollHeight: 1000, clientHeight: 400 });

    scroll.scrollTop = 600;
    fireEvent.scroll(scroll);
    expect(screen.queryByRole("button", { name: "回到底部" })).not.toBeInTheDocument();
    const toTop = screen.getByRole("button", { name: "回到顶部" });
    expect(screen.getAllByRole("button", { name: /回到(顶部|底部)/ })).toHaveLength(1);

    await userEvent.click(toTop);
    expect(scroll.scrollTop).toBe(0);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "回到底部" })).toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: "回到顶部" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "回到底部" }));
    expect(scroll.scrollTop).toBe(1000);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "回到顶部" })).toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: "回到底部" })).not.toBeInTheDocument();
  });

  it("scrolls to the opposite edge with smooth animation", async () => {
    render(<MessageList conversationId="conv_1" initial={INITIAL} />);
    const scroll = screen.getByTestId("message-scroll");
    stampScrollBox(scroll, { scrollHeight: 1000, clientHeight: 400 });
    const scrollTo = vi.fn();
    Object.defineProperty(scroll, "scrollTo", { configurable: true, value: scrollTo });

    scroll.scrollTop = 600;
    fireEvent.scroll(scroll);
    await userEvent.click(screen.getByRole("button", { name: "回到顶部" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });

    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "回到底部" })).toBeInTheDocument(),
    );
    await userEvent.click(screen.getByRole("button", { name: "回到底部" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: "smooth" });
  });

  it("keeps following the latest content while the footer grows at the bottom", () => {
    const callbacks: ResizeObserverCallback[] = [];
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    render(
      <MessageList
        conversationId="conv_1"
        initial={INITIAL}
        footer={<div>运行中…</div>}
      />,
    );
    const scroll = screen.getByTestId("message-scroll");
    const box = { scrollHeight: 1000, clientHeight: 400 };
    stampScrollBox(scroll, box);

    scroll.scrollTop = 600;
    fireEvent.scroll(scroll);
    box.scrollHeight = 1400;
    act(() => callbacks.forEach((callback) => callback([], {} as ResizeObserver)));
    expect(scroll.scrollTop).toBe(1400);

    // 用户主动上翻后不再抢走阅读位置。
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    box.scrollHeight = 1800;
    act(() => callbacks.forEach((callback) => callback([], {} as ResizeObserver)));
    expect(scroll.scrollTop).toBe(100);
  });
});

describe("message deletion", () => {
  it("deletes an ordinary message after confirmation", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { deleted_artifacts: 1 } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <MessageList
        conversationId="conv_1"
        deletable
        initial={{
          items: [message("msg_del", "用户目标")],
          hasMore: false,
          totalBefore: 0,
        }}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "删除消息" }));
    expect(screen.getByText(/关联的产出文件将一并删除/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/messages/msg_del", { method: "DELETE" }),
    );
    await waitFor(() => expect(screen.queryByText("用户目标")).not.toBeInTheDocument());
    expect(nav.refresh).toHaveBeenCalled();
  });

  it("does not offer deletion in project conversations", () => {
    render(
      <MessageList
        conversationId="conv_1"
        initial={{ items: [message("msg_proj", "项目消息")], hasMore: false, totalBefore: 0 }}
      />,
    );
    expect(screen.queryByRole("button", { name: "删除消息" })).not.toBeInTheDocument();
  });
});
