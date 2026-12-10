"use client";

import { useEffect, useState } from "react";
import { Modal, ModalButton } from "@/components/modal";
import { relativeTime } from "@/lib/format";
import type { ConversationSummary } from "@/lib/conversations";

interface ContextPickerProps {
  open: boolean;
  currentConversationId?: string | null;
  projectId?: string | null;
  selected: { id: string; title: string }[];
  onClose: () => void;
  onConfirm: (selected: { id: string; title: string }[]) => void;
}

export function ContextPicker({
  open,
  currentConversationId,
  projectId = null,
  selected,
  onClose,
  onConfirm,
}: ContextPickerProps) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setChecked(new Set(selected.map((item) => item.id)));
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ limit: "20" });
    if (currentConversationId) params.set("exclude_id", currentConversationId);
    if (projectId) params.set("project_id", projectId);
    fetch(`/api/conversations?${params.toString()}`)
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.error?.message ?? "加载失败");
        setConversations(payload.data as ConversationSummary[]);
      })
      .catch(() => setError("加载任务失败，请重试"))
      .finally(() => setLoading(false));
  }, [open, currentConversationId, projectId, selected]);

  function toggle(conversation: ConversationSummary) {
    setChecked((previous) => {
      const next = new Set(previous);
      if (next.has(conversation.id)) next.delete(conversation.id);
      else if (next.size < 3) next.add(conversation.id);
      return next;
    });
  }

  function confirm() {
    onConfirm(
      conversations
        .filter((conversation) => checked.has(conversation.id))
        .map((conversation) => ({ id: conversation.id, title: conversation.title })),
    );
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="关联上下文"
      description="引用其他任务最近 10 条消息（每条最多 500 字，合计 6000 字），最多选择 3 个。"
      widthClassName="max-w-[480px]"
      footer={
        <>
          <ModalButton onClick={onClose}>取消</ModalButton>
          <ModalButton variant="primary" onClick={confirm} disabled={loading}>
            关联所选任务
          </ModalButton>
        </>
      }
    >
      {loading ? (
        <p className="py-4 text-small text-ink-secondary">正在加载…</p>
      ) : error ? (
        <p role="alert" className="py-4 text-small text-danger">{error}</p>
      ) : conversations.length === 0 ? (
        <p className="py-4 text-small text-ink-secondary">还没有可关联的历史任务。</p>
      ) : (
        <ul className="max-h-[320px] space-y-1 overflow-y-auto">
          {conversations.map((conversation) => {
            const isChecked = checked.has(conversation.id);
            const disabled = !isChecked && checked.size >= 3;
            return (
              <li key={conversation.id}>
                <label
                  className={`flex cursor-pointer items-start gap-2 rounded-m px-2 py-2 transition-colors duration-140 hover:bg-hover ${
                    isChecked ? "bg-brand-tint8 ring-1 ring-inset ring-brand-tint12" : ""
                  } ${disabled ? "cursor-not-allowed opacity-50" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={isChecked}
                    disabled={disabled}
                    onChange={() => toggle(conversation)}
                    className="mt-1 h-4 w-4 accent-[color:var(--brand)]"
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-small font-medium text-ink-primary">
                      {conversation.title}
                    </span>
                    <span className="block truncate text-caption text-ink-tertiary">
                      {conversation.projectName ?? "普通任务"} · {conversation.messageCount} 条消息 ·{" "}
                      {relativeTime(conversation.updatedAt)}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}
