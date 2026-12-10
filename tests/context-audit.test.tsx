// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ContextAudit } from "@/components/context-audit";
import type { RunContextView } from "@/lib/context";

const CONTEXT: RunContextView = {
  version: 1,
  source: "send_snapshot",
  sourceMessageId: "msg_1",
  budgetChars: 12_000,
  usedChars: 4_200,
  truncated: true,
  sections: [
    {
      kind: "attachments",
      label: "附件",
      originalChars: 5_000,
      usedChars: 3_200,
      truncated: true,
      sourceIds: ["att_1"],
      preview: "附件预览内容",
    },
    {
      kind: "explicit_refs",
      label: "显式引用",
      originalChars: 1_000,
      usedChars: 1_000,
      truncated: false,
      sourceIds: ["conv_1"],
      preview: "引用预览内容",
    },
    {
      kind: "history_summary",
      label: "历史摘要",
      originalChars: 200,
      usedChars: 180,
      truncated: false,
      sourceIds: ["msg_9"],
      preview: "历史摘要预览",
      meta: { compressedCount: 12, model: "deepseek-v4.1-flash" },
    },
  ],
  warnings: [
    {
      code: "section_truncated",
      section: "attachments",
      message: "附件超出上下文预算",
      severity: "warning",
    },
  ],
  text: "### 附件：long.txt\n附件预览内容",
  createdAt: "2026-12-10T08:00:00.000Z",
};

describe("context audit", () => {
  it("shows budget, sections, truncation and warnings", () => {
    render(<ContextAudit context={CONTEXT} runStatus="done" />);

    expect(screen.getByText("上下文")).toBeInTheDocument();
    expect(screen.getByText(/4,200 \/ 12,000 字符/)).toBeInTheDocument();
    expect(screen.getByText(/1 条警告/)).toBeInTheDocument();
    expect(screen.getByText(/发送时快照/)).toBeInTheDocument();
    expect(screen.getByText("完整上下文")).toBeInTheDocument();
    expect(screen.getByText("已压缩 12 条")).toBeInTheDocument();
    expect(screen.getByText("摘要元数据")).toBeInTheDocument();
    expect(screen.getByText("deepseek-v4.1-flash")).toBeInTheDocument();
    expect(screen.getAllByText(/已截断/).length).toBeGreaterThan(0);
    expect(screen.getAllByText("附件").length).toBeGreaterThan(0);
    expect(screen.getAllByText("显式引用").length).toBeGreaterThan(0);
    expect(screen.getByText("附件预览内容")).toBeInTheDocument();
    expect(screen.getByText("附件超出上下文预算")).toBeInTheDocument();
    expect(screen.getByText("section_truncated")).toBeInTheDocument();
  });

  it("explains missing snapshots for active and legacy runs", () => {
    const active = render(<ContextAudit context={null} runStatus="running" />);
    expect(screen.getByText(/执行时生成/)).toBeInTheDocument();
    active.unmount();

    render(<ContextAudit context={null} runStatus="done" />);
    expect(screen.getByText(/没有上下文快照/)).toBeInTheDocument();
  });
});
