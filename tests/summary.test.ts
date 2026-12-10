import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmStreamer } from "@/lib/llm";
import { addUserMessage, createConversation } from "@/lib/conversations";
import {
  buildContextBundleForMessage,
  type ContextSection,
} from "@/lib/context";
import { createDatabase } from "@/lib/db";
import {
  generateConversationSummary,
  queueConversationSummary,
  readConversationSummary,
} from "@/lib/history-summary";
import { executeRun, startRunForConversation } from "@/lib/runs";

afterEach(() => vi.unstubAllEnvs());

function setup(count = 25) {
  const db = createDatabase(":memory:");
  const conversation = createConversation(db, {});
  if (!conversation.ok) throw new Error("conversation failed");
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const message = addUserMessage(db, conversation.conversation.id, `历史 ${index} ${"H".repeat(50)}`);
    if (!message.ok) throw new Error("message failed");
    ids.push(message.message.id);
  }
  const current = addUserMessage(db, conversation.conversation.id, "当前目标");
  if (!current.ok) throw new Error("current failed");
  return {
    db,
    conversation: conversation.conversation,
    ids,
    currentId: current.message.id,
  };
}

function streamer(text: string): LlmStreamer {
  return {
    async stream() {
      return { text, thinking: "", cancelled: false };
    },
  };
}

function sectionText(sections: ContextSection[], kind: ContextSection["kind"]) {
  return sections.find((section) => section.kind === kind)?.text ?? "";
}

describe("conversation summary generation", () => {
  it("summarizes only history older than the recent window and keeps originals", async () => {
    vi.stubEnv("ATOMS_CONTEXT_SUMMARY", "1");
    const { db, conversation } = setup(25);

    const result = await generateConversationSummary(db, conversation.id, {
      streamer: streamer("SUMMARY_COMPACT_MARKER 历史摘要"),
      env: { ATOMS_CONTEXT_SUMMARY: "1" },
    });
    expect(result.status).toBe("created");
    const summary = readConversationSummary(db, conversation.id)!;
    expect(summary.summaryMd).toContain("SUMMARY_COMPACT_MARKER");
    expect(summary.sourceCount).toBe(6);
    expect(summary.throughRowid).toBeGreaterThan(0);

    const count = db
      .prepare("SELECT COUNT(*) AS count FROM message WHERE conversation_id = ?")
      .get(conversation.id) as { count: number };
    expect(count.count).toBe(26);
  });

  it("keeps the previous summary on failure and reports the failure", async () => {
    vi.stubEnv("ATOMS_CONTEXT_SUMMARY", "1");
    const { db, conversation } = setup(25);
    const failed = await generateConversationSummary(db, conversation.id, {
      streamer: {
        async stream() {
          throw new Error("gateway down");
        },
      },
      env: { ATOMS_CONTEXT_SUMMARY: "1" },
    });
    expect(failed.status).toBe("failed");
    expect(readConversationSummary(db, conversation.id)).toBeNull();
  });

  it("skips generation while the feature switch is off", async () => {
    const { db, conversation } = setup(25);
    const result = await generateConversationSummary(db, conversation.id, {
      streamer: streamer("should not run"),
      env: {},
    });
    expect(result.status).toBe("skipped");
    expect(readConversationSummary(db, conversation.id)).toBeNull();
  });

  it("queues one generation per conversation", async () => {
    vi.stubEnv("ATOMS_CONTEXT_SUMMARY", "1");
    const { db, conversation } = setup(25);
    let resolve!: () => void;
    const gate = new Promise<void>((done) => (resolve = done));
    const slow: LlmStreamer = {
      async stream() {
        await gate;
        return { text: "QUEUED_SUMMARY", thinking: "", cancelled: false };
      },
    };
    const first = queueConversationSummary(db, conversation.id, { streamer: slow });
    const second = queueConversationSummary(db, conversation.id, { streamer: slow });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    resolve();
    await first;
    expect(readConversationSummary(db, conversation.id)?.summaryMd).toBe("QUEUED_SUMMARY");
  });
});

describe("summary-aware context", () => {
  it("replaces older history with a valid summary and exposes metadata", async () => {
    vi.stubEnv("ATOMS_CONTEXT_SUMMARY", "1");
    const { db, conversation, currentId } = setup(25);
    await generateConversationSummary(db, conversation.id, {
      streamer: streamer("SUMMARY_CONTEXT_MARKER"),
      env: { ATOMS_CONTEXT_SUMMARY: "1" },
    });

    const bundle = buildContextBundleForMessage(db, currentId);
    const summary = bundle.sections.find((section) => section.kind === "history_summary")!;
    const history = sectionText(bundle.sections, "history");
    expect(summary).toBeTruthy();
    expect(summary.meta?.compressedCount).toBe(6);
    expect(summary.text).toContain("SUMMARY_CONTEXT_MARKER");
    expect(history).toContain("历史 24");
    expect(history).not.toContain("历史 0 H");
    expect(bundle.warnings.some((warning) => warning.code === "history_summarized")).toBe(true);
    expect(bundle.warnings.some((warning) => warning.code === "summary_failed")).toBe(false);
  });

  it("invalidates stale summaries after new messages and falls back to truncation", async () => {
    vi.stubEnv("ATOMS_CONTEXT_SUMMARY", "1");
    const { db, conversation, currentId } = setup(25);
    await generateConversationSummary(db, conversation.id, {
      streamer: streamer("OLD_SUMMARY"),
      env: { ATOMS_CONTEXT_SUMMARY: "1" },
    });
    for (let index = 0; index < 3; index += 1) {
      addUserMessage(db, conversation.id, `新消息 ${index}`);
    }
    const newerCurrent = addUserMessage(db, conversation.id, "更新目标");
    if (!newerCurrent.ok) throw new Error("current failed");

    const staleBundle = buildContextBundleForMessage(db, newerCurrent.message.id);
    expect(staleBundle.sections.some((section) => section.kind === "history_summary")).toBe(false);
    expect(staleBundle.warnings.map((warning) => warning.code)).toContain("summary_stale");
    expect(staleBundle.warnings.map((warning) => warning.code)).toContain("summary_failed");
    expect(staleBundle.warnings.map((warning) => warning.code)).toContain(
      "history_limit_exceeded",
    );

    await generateConversationSummary(db, conversation.id, {
      streamer: streamer("REFRESHED_SUMMARY"),
      env: { ATOMS_CONTEXT_SUMMARY: "1" },
    });
    const refreshed = buildContextBundleForMessage(db, newerCurrent.message.id);
    expect(refreshed.sections.some((section) => section.kind === "history_summary")).toBe(true);
    expect(readConversationSummary(db, conversation.id)?.summaryMd).toContain(
      "REFRESHED_SUMMARY",
    );
  });

  it("warns summary_failed and truncates when no summary is available", () => {
    vi.stubEnv("ATOMS_CONTEXT_SUMMARY", "1");
    const { db, currentId } = setup(25);
    const bundle = buildContextBundleForMessage(db, currentId);
    expect(bundle.sections.some((section) => section.kind === "history_summary")).toBe(false);
    expect(bundle.warnings.map((warning) => warning.code)).toContain("summary_failed");
    expect(sectionText(bundle.sections, "history")).toContain("历史 24");
  });

  it("keeps the old truncation behavior when the switch is off", () => {
    const { db, currentId } = setup(25);
    const bundle = buildContextBundleForMessage(db, currentId);
    expect(bundle.sections.some((section) => section.kind === "history_summary")).toBe(false);
    expect(bundle.warnings.map((warning) => warning.code)).toContain(
      "history_limit_exceeded",
    );
    expect(bundle.warnings.some((warning) => warning.code === "summary_failed")).toBe(false);
  });
});

describe("summary scheduling", () => {
  it("queues the summary after a run without blocking the run result", async () => {
    vi.stubEnv("ATOMS_CONTEXT_SUMMARY", "1");
    const { db, conversation } = setup(25);
    const started = startRunForConversation(db, conversation.id, "@Mark 继续基于历史处理");
    if (!started.ok) throw new Error("start failed");

    const finished = await executeRun(db, started.value.run.id, {
      chunkDelayMs: 0,
      summaryStreamer: streamer("ASYNC_RUN_SUMMARY"),
    });
    expect(finished.status).toBe("done");

    for (let attempt = 0; attempt < 40; attempt += 1) {
      const summary = readConversationSummary(db, conversation.id);
      if (summary?.summaryMd === "ASYNC_RUN_SUMMARY") {
        expect(summary.sourceCount).toBeGreaterThan(0);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("async summary was not generated");
  });
});
