// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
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
});
