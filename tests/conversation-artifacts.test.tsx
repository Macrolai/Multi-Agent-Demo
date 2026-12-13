// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationArtifactsButton } from "@/components/conversation-artifacts";

const ARTIFACTS = [
  {
    id: "art_1",
    runId: "run_1",
    taskId: "task_1",
    agentKey: "martin",
    seq: 1,
    fileName: "01-martin-实现.md",
    relativePath: "runs/x/01-martin-实现.md",
    status: "written" as const,
    errorMessage: null,
    storage: "cloud" as const,
    files: [
      { path: "scripts/crawl.py", size: 120, status: "delivered" as const },
      { path: "README.md", size: 40, status: "delivered" as const },
    ],
  },
];

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("conversation artifacts entry", () => {
  it("opens a clear file list from the header entry and previews a file", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { path: "scripts/crawl.py", content: "print('hi')", size: 11, storage: "cloud" },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ConversationArtifactsButton title="普通任务" artifacts={ARTIFACTS} />);
    await userEvent.click(screen.getByRole("button", { name: /产出文件/ }));

    expect(screen.getByRole("dialog", { name: "产出文件" })).toBeInTheDocument();
    expect(screen.getByText("scripts/crawl.py")).toBeInTheDocument();
    expect(screen.getByText("README.md")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "查看 scripts/crawl.py" }));
    await waitFor(() => expect(screen.getByText("print('hi')")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/artifacts/art_1/files?path=scripts%2Fcrawl.py",
    );
  });

  it("stays hidden when the conversation has no generated files", () => {
    const { container } = render(
      <ConversationArtifactsButton title="空任务" artifacts={[{ ...ARTIFACTS[0], files: [] }]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
