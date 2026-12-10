// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "@/components/composer";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));

function response(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

const QUOTE = {
  id: "msg_1",
  conversationId: "conv_q",
  senderType: "agent" as const,
  senderKey: "mark",
  contentMd: "原始需求正文",
  createdAt: "2026-12-09T10:00:00.000Z",
};

function textarea() {
  return screen.getByRole("textbox", { name: "描述目标" });
}

beforeEach(() => {
  nav.push.mockReset();
  nav.refresh.mockReset();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("composer quote reply", () => {
  it("shows a quote chip, sends the reference and clears it", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(response({ data: { warnings: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer conversationId="conv_q" />);

    act(() => {
      window.dispatchEvent(new CustomEvent("atoms:quote-message", { detail: QUOTE }));
    });
    expect(screen.getByText(/引用 Mark/)).toBeInTheDocument();
    expect(screen.getByText(/原始需求正文/)).toBeInTheDocument();

    await user.type(textarea(), "回复内容");
    await user.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([url]) =>
      String(url).includes("/messages"),
    );
    expect(call).toBeTruthy();
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      content: "回复内容",
      reply_to_message_id: "msg_1",
    });
    await waitFor(() =>
      expect(screen.queryByText(/引用 Mark/)).not.toBeInTheDocument(),
    );
  });

  it("removes the quote target when cancelled", async () => {
    const user = userEvent.setup();
    render(<Composer conversationId="conv_q" />);
    act(() => {
      window.dispatchEvent(new CustomEvent("atoms:quote-message", { detail: QUOTE }));
    });
    expect(screen.getByText(/引用 Mark/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "取消引用" }));
    expect(screen.queryByText(/引用 Mark/)).not.toBeInTheDocument();
  });

  it("ignores quotes from other conversations", () => {
    render(<Composer conversationId="conv_q" />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent("atoms:quote-message", {
          detail: { ...QUOTE, conversationId: "conv_other" },
        }),
      );
    });
    expect(screen.queryByText(/引用 Mark/)).not.toBeInTheDocument();
  });
});

describe("composer context preview and priority", () => {
  function previewView(priority: string[]) {
    const labels: Record<string, string> = {
      quote: "引用回复",
      history: "会话历史",
    };
    return {
      version: 1,
      source: "preview",
      sourceMessageId: null,
      budgetChars: 12_000,
      usedChars: 142,
      truncated: false,
      sections: priority.map((kind) => ({
        kind,
        label: labels[kind] ?? kind,
        originalChars: 80,
        usedChars: 71,
        truncated: false,
        sourceIds: [],
        preview: `${labels[kind] ?? kind}预览`,
      })),
      warnings: [],
      text: "FULL_CONTEXT_TEXT",
      createdAt: "2026-12-10T08:00:00.000Z",
    };
  }

  it("shows the full preview, reorders priority and sends it with the message", async () => {
    const user = userEvent.setup();
    const previewBodies: { context_priority?: string[] }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/context/preview") {
        const body = JSON.parse(String(init?.body)) as { context_priority?: string[] };
        previewBodies.push(body);
        return response({
          data: previewView(body.context_priority ?? ["quote", "history"]),
        });
      }
      return response({ data: { warnings: [] } });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer conversationId="conv_q" />);

    act(() => {
      window.dispatchEvent(new CustomEvent("atoms:quote-message", { detail: QUOTE }));
    });
    await user.click(screen.getByRole("button", { name: "上下文预览" }));
    expect(await screen.findByText("完整上下文")).toBeInTheDocument();
    expect(screen.getByText("FULL_CONTEXT_TEXT")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "下移引用回复" }));
    await waitFor(() =>
      expect(previewBodies.at(-1)?.context_priority).toEqual(["history", "quote"]),
    );
    await user.click(screen.getByRole("button", { name: "使用此顺序" }));

    await user.type(textarea(), "带优先级发送");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const sendCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes("/messages"),
    );
    expect(JSON.parse(String(sendCall?.[1]?.body))).toMatchObject({
      content: "带优先级发送",
      context_priority: ["history", "quote"],
      reply_to_message_id: "msg_1",
    });
  });
});

describe("composer message context refs", () => {
  it("shows a message chip and sends context_ref_message_ids", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(response({ data: { warnings: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer conversationId="conv_q" />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("atoms:context-message", {
          detail: {
            id: "msg_ctx",
            conversationId: "conv_other",
            senderType: "agent",
            senderKey: "mark",
            contentMd: "被加入上下文的消息正文",
            createdAt: "2026-12-10T08:00:00.000Z",
          },
        }),
      );
    });
    expect(screen.getByText(/被加入上下文的消息正文/)).toBeInTheDocument();

    await user.type(textarea(), "带消息上下文发送");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/messages"));
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      content: "带消息上下文发送",
      context_ref_message_ids: ["msg_ctx"],
    });
    await waitFor(() =>
      expect(screen.queryByText(/被加入上下文的消息正文/)).not.toBeInTheDocument(),
    );
  });
});
