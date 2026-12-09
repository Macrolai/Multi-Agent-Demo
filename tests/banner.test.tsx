// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FolderBanner } from "@/components/folder-banner";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => nav,
  usePathname: () => "/projects/prj_1",
}));

const PROJECT = {
  id: "prj_1",
  name: "官网改版",
  folderPath: "/Users/demo/官网改版",
  folderStatus: "missing" as const,
  taskCount: 2,
};

beforeEach(() => {
  nav.push.mockReset();
  nav.refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("folder banner", () => {
  it("explains the block and offers a working rebind dialog", async () => {
    const user = userEvent.setup();
    render(<FolderBanner project={PROJECT} />);

    expect(screen.getByRole("status")).toHaveTextContent("项目文件夹不可用：文件夹不可用");
    expect(screen.getByRole("status")).toHaveTextContent("历史仍可查看");

    await user.click(screen.getByRole("button", { name: "重新绑定" }));
    expect(screen.getByRole("dialog", { name: "重新绑定文件夹" })).toBeInTheDocument();
    expect(screen.getByText("/Users/demo/官网改版")).toBeInTheDocument();
  });

  it("can be dismissed for the current view", async () => {
    const user = userEvent.setup();
    render(<FolderBanner project={PROJECT} />);

    await user.click(screen.getByRole("button", { name: "关闭横幅" }));

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("re-verifies when the page becomes visible again", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { folder_status: "missing" } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    render(<FolderBanner project={PROJECT} />);

    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/projects/prj_1/folder/verify", {
        method: "POST",
      }),
    );
  });
});
