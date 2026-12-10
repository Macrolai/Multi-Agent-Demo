import { afterEach, describe, expect, it, vi } from "vitest";
import { addUserMessage, createConversation } from "@/lib/conversations";
import {
  buildContextBundle,
  buildContextBundleForMessage,
  buildDraftContext,
  contextBundleToView,
  getMessageContextView,
  getRunContextView,
  loadMessageContextBundle,
  loadRunContextBundle,
  parseContextPriority,
  saveMessageContextSnapshot,
  resolveContextPolicy,
  saveRunContext,
  allocateSectionBudget,
} from "@/lib/context";
import { createDatabase } from "@/lib/db";
import { createRun } from "@/lib/runs";
import { linkMessageInputs, saveAttachment } from "@/lib/attachments";

afterEach(() => vi.unstubAllEnvs());

const PRIORITY = [
  "quote",
  "explicit_refs",
  "message_refs",
  "attachments",
  "history",
  "history_summary",
] as const;
const MINIMUMS = {
  quote: 1_000,
  explicit_refs: 3_000,
  message_refs: 1_000,
  attachments: 3_000,
  history: 4_000,
  history_summary: 0,
};

function setup() {
  const db = createDatabase(":memory:");
  const conversation = createConversation(db, {});
  const other = createConversation(db, {});
  if (!conversation.ok || !other.ok) throw new Error("conversation failed");
  return { db, conversation: conversation.conversation, other: other.conversation };
}

function attach(
  db: ReturnType<typeof createDatabase>,
  conversationId: string,
  name: string,
  text: string,
) {
  const saved = saveAttachment(db, {
    name,
    mime: "text/plain",
    buffer: Buffer.from(text),
    conversationId,
  });
  if (!saved.ok) throw new Error("attachment failed");
  return saved.attachment;
}

describe("context budget policy", () => {
  it("defaults to 12,000 chars and reads the environment override", () => {
    expect(resolveContextPolicy({}, {}).budgetChars).toBe(12_000);
    expect(
      resolveContextPolicy({}, { ATOMS_CONTEXT_BUDGET_CHARS: "15000" }).budgetChars,
    ).toBe(15_000);
    expect(
      resolveContextPolicy({}, { ATOMS_CONTEXT_BUDGET_CHARS: "bad" }).budgetChars,
    ).toBe(12_000);
    expect(resolveContextPolicy({ budgetChars: 100 }, {}).budgetChars).toBe(2_000);
  });

  it("reserves explicit refs before attachments and carries unused minimums", () => {
    const raw = [
      { kind: "explicit_refs" as const, text: "r".repeat(6_000) },
      { kind: "attachments" as const, text: "a".repeat(20_000) },
    ];
    const full = allocateSectionBudget(raw, 12_000, [...PRIORITY], MINIMUMS);
    expect(full.allocations.get("explicit_refs")).toBe(6_000);
    expect(full.allocations.get("attachments")).toBe(6_000);

    const tight = allocateSectionBudget(raw, 4_000, [...PRIORITY], MINIMUMS);
    expect(tight.allocations.get("explicit_refs")).toBe(3_000);
    expect(tight.allocations.get("attachments")).toBe(1_000);
  });
});

describe("context bundle", () => {
  it("keeps explicit references when attachments are large and records warnings", () => {
    const { db, conversation, other } = setup();
    for (let index = 0; index < 10; index += 1) {
      addUserMessage(db, other.id, `引用消息 ${index} ${"R".repeat(500)}`);
    }
    const message = addUserMessage(db, conversation.id, "当前目标");
    if (!message.ok) throw new Error("message failed");
    const attachmentsInput = Array.from({ length: 5 }, (_, index) =>
      attach(db, conversation.id, `long-${index}.txt`, "A".repeat(20_000)),
    );
    linkMessageInputs(db, message.message.id, conversation.id, {
      attachmentIds: attachmentsInput.map((item) => item.id),
      contextRefIds: [other.id],
    });
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_ctx", message.message.id);

    const bundle = buildContextBundle(db, "run_ctx", { budgetChars: 12_000 });
    const refs = bundle.sections.find((section) => section.kind === "explicit_refs")!;
    const attachments = bundle.sections.find((section) => section.kind === "attachments")!;

    expect(bundle.budgetChars).toBe(12_000);
    expect(bundle.usedChars).toBeLessThanOrEqual(12_000);
    expect(bundle.version).toBe(1);
    expect(refs.truncated).toBe(false);
    expect(refs.usedChars).toBe(refs.originalChars);
    expect(attachments.truncated).toBe(true);
    expect(bundle.renderedText).toContain("引用消息 9");
    expect(bundle.renderedText).toContain("关联任务");
    expect(bundle.warnings.map((warning) => warning.code)).toContain(
      "context_budget_exceeded",
    );
    expect(bundle.warnings.map((warning) => warning.code)).toContain("section_truncated");
  });

  it("uses a small budget without letting attachments starve refs", () => {
    const { db, conversation, other } = setup();
    for (let index = 0; index < 10; index += 1) {
      addUserMessage(db, other.id, `历史 ${index} ${"R".repeat(500)}`);
    }
    const message = addUserMessage(db, conversation.id, "目标");
    if (!message.ok) throw new Error("message failed");
    const attachment = attach(db, conversation.id, "big.txt", "B".repeat(10_000));
    linkMessageInputs(db, message.message.id, conversation.id, {
      attachmentIds: [attachment.id],
      contextRefIds: [other.id],
    });
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_small", message.message.id);

    const bundle = buildContextBundle(db, "run_small", { budgetChars: 4_000 });
    const refs = bundle.sections.find((section) => section.kind === "explicit_refs")!;
    const attachments = bundle.sections.find((section) => section.kind === "attachments")!;
    expect(refs.usedChars).toBeGreaterThan(attachments.usedChars);
    expect(refs.usedChars).toBeGreaterThanOrEqual(3_000);
    expect(bundle.usedChars).toBeLessThanOrEqual(4_000);
  });

  it("warns about empty referenced conversations and handles missing trigger messages", () => {
    const { db, conversation, other } = setup();
    const message = addUserMessage(db, conversation.id, "目标");
    if (!message.ok) throw new Error("message failed");
    linkMessageInputs(db, message.message.id, conversation.id, {
      contextRefIds: [other.id],
    });
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_empty", message.message.id);

    const empty = buildContextBundle(db, "run_empty");
    expect(empty.warnings.some((warning) => warning.code === "ref_empty")).toBe(true);

    const noMessage = buildContextBundle(db, "run_missing");
    expect(noMessage.sourceMessageId).toBeNull();
    expect(noMessage.warnings[0].code).toBe("trigger_message_missing");
    expect(noMessage.renderedText).toBe("");
  });

  it("describes image attachments without injecting pixels", () => {
    const { db, conversation } = setup();
    const image = saveAttachment(db, {
      name: "screen.png",
      mime: "image/png",
      buffer: Buffer.from([1, 2, 3]),
      conversationId: conversation.id,
    });
    if (!image.ok) throw new Error("image failed");
    const message = addUserMessage(db, conversation.id, "看图");
    if (!message.ok) throw new Error("message failed");
    linkMessageInputs(db, message.message.id, conversation.id, {
      attachmentIds: [image.attachment.id],
    });
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_img", message.message.id);

    const bundle = buildContextBundle(db, "run_img");
    expect(bundle.renderedText).toContain("图片附件：screen.png");
    expect(bundle.renderedText).toContain("image/png");
  });
});

describe("run context snapshot", () => {
  it("persists and reads the versioned audit view", () => {
    const { db, conversation, other } = setup();
    addUserMessage(db, other.id, "可追溯引用");
    const message = addUserMessage(db, conversation.id, "目标");
    if (!message.ok) throw new Error("message failed");
    linkMessageInputs(db, message.message.id, conversation.id, { contextRefIds: [other.id] });
    const run = createRun(db, conversation.id, "目标");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(run.id, message.message.id);

    const bundle = buildContextBundle(db, run.id);
    const saved = saveRunContext(db, run.id, bundle);
    const read = getRunContextView(db, run.id)!;

    expect(saved.version).toBe(1);
    expect(read).toEqual(saved);
    expect(read.sections[0].preview.length).toBeLessThanOrEqual(160);
    expect(read.budgetChars).toBe(12_000);
    expect(getRunContextView(db, "run_absent")).toBeNull();
  });
});

function addAgentMessage(
  db: ReturnType<typeof createDatabase>,
  conversationId: string,
  key: string,
  content: string,
  thinking: string | null = null,
) {
  const id = `msg_agent_${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO message
      (id, conversation_id, sender_type, sender_key, content_md, thinking_md, run_id, created_at)
     VALUES (?, ?, 'agent', ?, ?, ?, NULL, ?)`,
  ).run(id, conversationId, key, content, thinking, "2026-12-10T08:00:00.000Z");
  return id;
}

describe("history and quote context", () => {
  it("injects recent conversation history without agent thinking or the current message", () => {
    const { db, conversation } = setup();
    addUserMessage(db, conversation.id, "历史用户消息");
    addAgentMessage(db, conversation.id, "mark", "历史 Agent 回复", "内部思考不应注入");
    const current = addUserMessage(db, conversation.id, "当前目标");
    if (!current.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_history", current.message.id);

    const bundle = buildContextBundle(db, "run_history");
    const history = bundle.sections.find((section) => section.kind === "history")!;
    expect(history.text).toContain("历史用户消息");
    expect(history.text).toContain("Mark：历史 Agent 回复");
    expect(history.text).not.toContain("内部思考不应注入");
    expect(history.text).not.toContain("当前目标");
    expect(bundle.sections.map((section) => section.kind)).toEqual(["history"]);
  });

  it("injects the quote target once and dedupes it from history", () => {
    const { db, conversation } = setup();
    addUserMessage(db, conversation.id, "更早的历史");
    const quotedId = addAgentMessage(db, conversation.id, "mark", "QUOTE_MARKER 原始回答");
    const current = addUserMessage(db, conversation.id, "基于引用继续", {
      replyToMessageId: quotedId,
    });
    if (!current.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_quote", current.message.id);

    const bundle = buildContextBundle(db, "run_quote");
    const kinds = bundle.sections.map((section) => section.kind);
    expect(kinds[0]).toBe("quote");
    expect(kinds).toContain("history");
    expect(bundle.renderedText.match(/QUOTE_MARKER/g)).toHaveLength(1);
    expect(bundle.warnings.map((warning) => warning.code)).toContain("history_deduped");
  });

  it("warns about missing quotes and history limits", () => {
    const { db, conversation } = setup();
    for (let index = 0; index < 22; index += 1) {
      addUserMessage(db, conversation.id, `历史 ${index} ${"H".repeat(100)}`);
    }
    const current = addUserMessage(db, conversation.id, "当前目标");
    if (!current.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET run_id = ?, reply_to_message_id = 'msg_missing' WHERE id = ?").run(
      "run_history_limit",
      current.message.id,
    );

    const bundle = buildContextBundle(db, "run_history_limit");
    expect(bundle.warnings.map((warning) => warning.code)).toContain("quote_missing");
    expect(bundle.warnings.map((warning) => warning.code)).toContain(
      "history_limit_exceeded",
    );
    const history = bundle.sections.find((section) => section.kind === "history")!;
    expect(history.sourceIds).toHaveLength(20);
    expect(history.text).toContain("历史 21");
    expect(history.text).not.toContain("历史 0 ");
  });

  it("warns when a history message is truncated", () => {
    const { db, conversation } = setup();
    addUserMessage(db, conversation.id, `${"长".repeat(900)}TAIL`);
    const current = addUserMessage(db, conversation.id, "当前目标");
    if (!current.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run("run_history_long", current.message.id);

    const bundle = buildContextBundle(db, "run_history_long");
    expect(bundle.warnings.map((warning) => warning.code)).toContain("history_truncated");
    expect(bundle.sections[0].text).not.toContain("TAIL");
  });
});

describe("trigger message resolution", () => {
  it("uses trigger_message_id before the run_id fallback", () => {
    const { db, conversation } = setup();
    const trigger = addUserMessage(db, conversation.id, "TRIGGER_MESSAGE_MARKER");
    if (!trigger.ok) throw new Error("trigger failed");
    const run = createRun(db, conversation.id, "目标", {
      triggerMessageId: trigger.message.id,
    });
    const unrelated = addUserMessage(db, conversation.id, "RUN_ID_MESSAGE_MARKER");
    if (!unrelated.ok) throw new Error("unrelated failed");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(run.id, unrelated.message.id);

    const bundle = buildContextBundle(db, run.id);
    expect(bundle.sourceMessageId).toBe(trigger.message.id);
    expect(bundle.warnings.map((warning) => warning.code)).not.toContain(
      "trigger_message_missing",
    );
  });

  it("falls back to run_id for old runs and warns once", () => {
    const { db, conversation } = setup();
    const run = createRun(db, conversation.id, "旧 Run 目标");
    const message = addUserMessage(db, conversation.id, "旧消息");
    if (!message.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(run.id, message.message.id);

    const bundle = buildContextBundle(db, run.id);
    expect(bundle.sourceMessageId).toBe(message.message.id);
    expect(bundle.warnings.map((warning) => warning.code)).toContain(
      "legacy_trigger_fallback",
    );
  });

  it("falls back when trigger_message_id points to a missing message", () => {
    const { db, conversation } = setup();
    const run = createRun(db, conversation.id, "目标", { triggerMessageId: "msg_missing" });
    const message = addUserMessage(db, conversation.id, "回退消息");
    if (!message.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(run.id, message.message.id);

    const bundle = buildContextBundle(db, run.id);
    expect(bundle.sourceMessageId).toBe(message.message.id);
    expect(bundle.warnings.map((warning) => warning.code)).toContain(
      "trigger_message_missing",
    );
  });

  it("returns an explicitly labeled empty context for scheduled runs", () => {
    const { db, conversation } = setup();
    const run = createRun(db, conversation.id, "定时任务输入", { triggerType: "schedule" });
    const bundle = buildContextBundle(db, run.id);

    expect(bundle.renderedText).toBe("");
    expect(bundle.sections).toEqual([]);
    expect(bundle.warnings).toHaveLength(1);
    expect(bundle.warnings[0]).toMatchObject({
      code: "scheduled_run_no_context",
      severity: "warning",
    });
  });
});

describe("stored context bundle", () => {
  it("loads a persisted snapshot and returns null for missing/corrupt rows", () => {
    const { db, conversation } = setup();
    const run = createRun(db, conversation.id, "目标");
    const message = addUserMessage(db, conversation.id, "快照消息");
    if (!message.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET run_id = ? WHERE id = ?").run(run.id, message.message.id);

    const bundle = buildContextBundle(db, run.id);
    bundle.renderedText = "SNAPSHOT_TEXT";
    saveRunContext(db, run.id, bundle);
    const loaded = loadRunContextBundle(db, run.id)!;
    expect(loaded.renderedText).toBe("SNAPSHOT_TEXT");
    expect(loaded.sections).toEqual(bundle.sections);
    expect(loaded.warnings).toEqual(bundle.warnings);
    expect(loadRunContextBundle(db, "run_absent")).toBeNull();
  });
});

describe("send-time message snapshot and manual priority", () => {
  it("persists and reloads a send-time snapshot with full text", () => {
    const { db, conversation } = setup();
    const message = addUserMessage(db, conversation.id, "发送时快照");
    if (!message.ok) throw new Error("message failed");

    const bundle = buildContextBundleForMessage(db, message.message.id);
    saveMessageContextSnapshot(db, message.message.id, bundle, "send_snapshot");
    const loaded = loadMessageContextBundle(db, message.message.id)!;
    const view = getMessageContextView(db, message.message.id)!;

    expect(view.source).toBe("send_snapshot");
    expect(view.text).toBe(bundle.renderedText);
    expect(loaded.renderedText).toBe(bundle.renderedText);
  });

  it("builds a draft preview with a manual priority order", () => {
    const { db, conversation, other } = setup();
    addUserMessage(db, other.id, "引用内容");
    const attachment = attach(db, conversation.id, "preview.txt", "附件内容");

    const defaultBundle = buildDraftContext(db, {
      conversationId: conversation.id,
      attachmentIds: [attachment.id],
      refConversationIds: [other.id],
    });
    expect(defaultBundle.sections.map((section) => section.kind)).toEqual([
      "explicit_refs",
      "attachments",
    ]);

    const priority = parseContextPriority(["attachments", "explicit_refs"]);
    const custom = buildDraftContext(
      db,
      {
        conversationId: conversation.id,
        attachmentIds: [attachment.id],
        refConversationIds: [other.id],
      },
      { priority },
    );
    expect(custom.sections.map((section) => section.kind)).toEqual([
      "attachments",
      "explicit_refs",
    ]);
    expect(custom.policy.priority[0]).toBe("attachments");
    expect(contextBundleToView(custom, "preview").source).toBe("preview");
  });

  it("rejects invalid priority values but keeps the remaining order", () => {
    expect(parseContextPriority(["quote", "nope", "quote"])).toEqual(["quote"]);
    expect(parseContextPriority("quote")).toBeUndefined();
  });
});

describe("message-level and transitive refs", () => {
  function createMessageRefs(count = 2) {
    const { db, conversation, other } = setup();
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const ref = addUserMessage(db, other.id, `REF_MSG_${index}_MARKER`);
      if (!ref.ok) throw new Error("ref failed");
      ids.push(ref.message.id);
    }
    const current = addUserMessage(db, conversation.id, "当前目标");
    if (!current.ok) throw new Error("message failed");
    return { db, conversation, other, ids, currentId: current.message.id };
  }

  it("builds message-level refs, dedupes history and keeps session refs compatible", () => {
    const { db, conversation, other, ids, currentId } = createMessageRefs(2);
    addUserMessage(db, conversation.id, "HISTORY_DUP_MARKER");
    linkMessageInputs(db, currentId, conversation.id, {
      contextRefMessageIds: ids,
      contextRefIds: [other.id],
    });
    const bundle = buildContextBundleForMessage(db, currentId);
    const messageRefs = bundle.sections.find((section) => section.kind === "message_refs")!;
    expect(messageRefs.sourceIds).toEqual(ids);
    expect(messageRefs.meta).toMatchObject({ selectedCount: 2, expandedCount: 0, transitive: false });
    expect(bundle.renderedText).toContain("REF_MSG_0_MARKER");
    expect(bundle.warnings.some((warning) => warning.code === "ref_deduped")).toBe(true);
    // 会话级引用仍保留，但已由消息级引用覆盖的同一消息不重复。
    expect(bundle.sections.some((section) => section.kind === "explicit_refs")).toBe(true);
  });

  it("expands at most one transitive level when explicitly enabled", () => {
    vi.stubEnv("ATOMS_CONTEXT_TRANSITIVE_REFS", "1");
    const { db, conversation, other, ids, currentId } = createMessageRefs(1);
    const root = ids[0];
    const parent = addUserMessage(db, other.id, "TRANSITIVE_PARENT_MARKER");
    const grand = addUserMessage(db, other.id, "TRANSITIVE_GRAND_MARKER");
    if (!parent.ok || !grand.ok) throw new Error("messages failed");
    db.prepare("UPDATE message SET reply_to_message_id = ? WHERE id = ?").run(
      parent.message.id,
      root,
    );
    // 被展开的父消息再引用祖父消息，但只能展开一层。
    db.prepare(
      "INSERT INTO message_context_ref_message (message_id, ref_message_id) VALUES (?, ?)",
    ).run(parent.message.id, grand.message.id);
    linkMessageInputs(db, currentId, conversation.id, { contextRefMessageIds: [root] });

    const bundle = buildContextBundleForMessage(db, currentId);
    const messageRefs = bundle.sections.find((section) => section.kind === "message_refs")!;
    expect(messageRefs.meta).toMatchObject({ selectedCount: 1, expandedCount: 1, transitive: true });
    expect(messageRefs.sourceIds).toContain(parent.message.id);
    expect(messageRefs.sourceIds).not.toContain(grand.message.id);
    expect(bundle.renderedText).toContain("TRANSITIVE_PARENT_MARKER");
    expect(bundle.renderedText).not.toContain("TRANSITIVE_GRAND_MARKER");
    expect(bundle.warnings.some((warning) => warning.code === "ref_transitive_expanded")).toBe(true);
  });

  it("does not expand transitive refs by default", () => {
    const { db, conversation, other, ids, currentId } = createMessageRefs(1);
    const parent = addUserMessage(db, other.id, "PARENT_DEFAULT_OFF");
    if (!parent.ok) throw new Error("message failed");
    db.prepare("UPDATE message SET reply_to_message_id = ? WHERE id = ?").run(
      parent.message.id,
      ids[0],
    );
    linkMessageInputs(db, currentId, conversation.id, { contextRefMessageIds: [ids[0]] });

    const bundle = buildContextBundleForMessage(db, currentId);
    const messageRefs = bundle.sections.find((section) => section.kind === "message_refs")!;
    expect(messageRefs.meta).toMatchObject({ expandedCount: 0, transitive: false });
    expect(bundle.renderedText).not.toContain("PARENT_DEFAULT_OFF");
  });

  it("drops duplicates/cycles during transitive expansion", () => {
    vi.stubEnv("ATOMS_CONTEXT_TRANSITIVE_REFS", "1");
    const { db, conversation, other, ids, currentId } = createMessageRefs(2);
    // A 引用 B（B 本身已被选中），形成重复/环。
    db.prepare(
      "INSERT INTO message_context_ref_message (message_id, ref_message_id) VALUES (?, ?)",
    ).run(ids[0], ids[1]);
    linkMessageInputs(db, currentId, conversation.id, {
      contextRefMessageIds: ids,
    });

    const bundle = buildContextBundleForMessage(db, currentId);
    expect(bundle.warnings.some((warning) => warning.code === "ref_cycle_dropped")).toBe(
      true,
    );
    const messageRefs = bundle.sections.find((section) => section.kind === "message_refs")!;
    expect(messageRefs.sourceIds).toHaveLength(2);
  });
});
