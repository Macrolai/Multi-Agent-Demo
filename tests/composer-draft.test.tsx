// @vitest-environment jsdom
import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "@/components/composer";
import { draftStorageKey } from "@/lib/drafts";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));

function response(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

function textarea() {
  return screen.getByRole("textbox", { name: "描述目标" });
}

beforeEach(() => {
  nav.push.mockReset();
  nav.refresh.mockReset();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function ControlledComposer({ conversationId }: { conversationId: string }) {
  const [draft, setDraft] = useState("");
  return (
    <Composer
      conversationId={conversationId}
      value={draft}
      onValueChange={setDraft}
    />
  );
}

describe("composer drafts", () => {
  it("restores a conversation draft after remount (refresh)", async () => {
    const user = userEvent.setup();
    const first = render(<Composer conversationId="conv_a" />);
    await user.type(textarea(), "刷新后还在");
    await waitFor(() =>
      expect(
        window.localStorage.getItem(draftStorageKey({ conversationId: "conv_a" })),
      ).toBe("刷新后还在"),
    );
    first.unmount();

    render(<Composer conversationId="conv_a" />);
    await waitFor(() => expect(textarea()).toHaveValue("刷新后还在"));
  });

  it("keeps drafts of different conversations isolated", async () => {
    const user = userEvent.setup();
    const a = render(<Composer conversationId="conv_a" />);
    await user.type(textarea(), "会话 A 草稿");
    a.unmount();

    const b = render(<Composer conversationId="conv_b" projectId={null} />);
    await waitFor(() => expect(textarea()).toHaveValue(""));
    await user.type(textarea(), "会话 B 草稿");
    b.unmount();

    const a2 = render(<Composer conversationId="conv_a" />);
    await waitFor(() => expect(textarea()).toHaveValue("会话 A 草稿"));
    a2.unmount();

    render(<Composer conversationId="conv_b" />);
    expect(await screen.findByDisplayValue("会话 B 草稿")).toBeInTheDocument();
  });

  it("isolates new-chat drafts between global and each project", async () => {
    const user = userEvent.setup();
    const global = render(<Composer />);
    await user.type(textarea(), "全局新聊天草稿");
    global.unmount();

    const project = render(<Composer projectId="prj_1" />);
    await waitFor(() => expect(textarea()).toHaveValue(""));
    await user.type(textarea(), "项目新聊天草稿");
    project.unmount();

    const project2 = render(<Composer projectId="prj_1" />);
    await waitFor(() => expect(textarea()).toHaveValue("项目新聊天草稿"));
    project2.unmount();

    render(<Composer />);
    expect(await screen.findByDisplayValue("全局新聊天草稿")).toBeInTheDocument();
  });

  it("restores drafts for project-less chats too", async () => {
    const user = userEvent.setup();
    const first = render(<Composer conversationId="conv_chat" />);
    await user.type(textarea(), "无项目聊天草稿");
    first.unmount();

    render(<Composer conversationId="conv_chat" />);
    await waitFor(() => expect(textarea()).toHaveValue("无项目聊天草稿"));
  });

  it("clears the draft after a successful send", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: { warnings: [] } })));
    render(<Composer conversationId="conv_send" />);
    await user.type(textarea(), "发送后清空");
    await waitFor(() =>
      expect(
        window.localStorage.getItem(draftStorageKey({ conversationId: "conv_send" })),
      ).toBe("发送后清空"),
    );

    await user.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(textarea()).toHaveValue(""));
    expect(
      window.localStorage.getItem(draftStorageKey({ conversationId: "conv_send" })),
    ).toBeNull();
    expect(nav.refresh).toHaveBeenCalled();
  });

  it("clears a new-chat draft after the first message creates the conversation", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/conversations") {
        return response({ data: { id: "conv_created" } });
      }
      return response({ data: { warnings: [] } });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<Composer />);
    await user.type(textarea(), "新聊天发送内容");
    await user.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/tasks/conv_created"));
    expect(window.localStorage.getItem(draftStorageKey({ conversationId: null }))).toBeNull();
    expect(
      window.localStorage.getItem(draftStorageKey({ conversationId: null, projectId: null })),
    ).toBeNull();
    expect(textarea()).toHaveValue("");
  });

  it("restores controlled drafts (home-start composer)", async () => {
    const user = userEvent.setup();
    const first = render(<ControlledComposer conversationId="conv_controlled" />);
    await user.type(textarea(), "受控草稿");
    first.unmount();

    render(<ControlledComposer conversationId="conv_controlled" />);
    await waitFor(() => expect(textarea()).toHaveValue("受控草稿"));
  });
});
