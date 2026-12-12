// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactDrawer } from "@/components/artifact-drawer";

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/" }));

const PROJECT = { id: "prj_1", name: "官网改版", folderPath: "/Users/demo/官网改版" };

function artifact(overrides: Record<string, unknown>) {
  return {
    id: "art_1",
    runId: "run_1",
    taskId: null,
    agentKey: "mark",
    seq: 1,
    fileName: "01-mark-需求说明.md",
    relativePath: "runs/2026-12-09_1140_abc/01-mark-需求说明.md",
    status: "written",
    errorMessage: null,
    size: 2048,
    writtenAt: "2026-12-09T11:40:00Z",
    files: [],
    ...overrides,
  };
}

beforeEach(() => {
  nav.refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("artifact drawer", () => {
  it("groups artifacts by run and shows status", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          artifact({}),
          artifact({
            id: "art_2",
            seq: 2,
            agentKey: "michael",
            fileName: "02-michael-技术方案.md",
            status: "failed",
            errorMessage: "没有写入权限",
          }),
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ArtifactDrawer project={PROJECT} open onClose={() => {}} />);

    expect(await screen.findByText("01-mark-需求说明.md")).toBeInTheDocument();
    expect(screen.getByText("02-michael-技术方案.md")).toBeInTheDocument();
    expect(screen.getByText("1 项失败")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /补写全部失败项/ })).toBeInTheDocument();
  });

  it("retries one failed artifact", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [artifact({ status: "failed", errorMessage: "写入失败" })] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: artifact({ status: "written" }) }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [artifact({ status: "written" })] }),
      });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<ArtifactDrawer project={PROJECT} open onClose={() => {}} />);

    await user.click(await screen.findByRole("button", { name: "重试" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/artifacts/art_1/retry", { method: "POST" }),
    );
    await waitFor(() => expect(nav.refresh).toHaveBeenCalled());
  });

  it("lists every generated file declared by an artifact", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          artifact({
            files: [
              { path: "src/crawl.py", size: 1200, status: "delivered" },
              { path: "docs/使用说明.md", size: 800, status: "failed" },
            ],
          }),
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ArtifactDrawer project={PROJECT} open onClose={() => {}} />);

    expect(await screen.findByText("src/crawl.py")).toBeInTheDocument();
    expect(screen.getByText("docs/使用说明.md")).toBeInTheDocument();
    expect(screen.getByText("已交付")).toBeInTheDocument();
    expect(screen.getByText("未交付")).toBeInTheDocument();
    // 分组计数同时包含产物 Markdown 与它声明的生成文件。
    expect(screen.getByText(/3 个文件/)).toBeInTheDocument();
  });

  it("shows the empty state", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) }));
    render(<ArtifactDrawer project={PROJECT} open onClose={() => {}} />);

    expect(await screen.findByText("这个项目还没有产出")).toBeInTheDocument();
  });
});
