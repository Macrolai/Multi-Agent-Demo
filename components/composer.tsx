"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpIcon, CloseIcon, PlusIcon } from "@/components/icons";
import { ContextPicker } from "@/components/context-picker";
import { showToast } from "@/components/toast";

interface ComposerProps {
  projectId?: string | null;
  conversationId?: string | null;
  autoFocus?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  value?: string;
  onValueChange?: (value: string) => void;
  placeholder?: string;
}

interface AttachmentChip {
  id: string;
  name: string;
  size: number;
  kind: "text" | "image";
}

interface ContextChip {
  id: string;
  title: string;
}

export function Composer({
  projectId = null,
  conversationId = null,
  autoFocus = false,
  disabled = false,
  disabledHint,
  value,
  onValueChange,
  placeholder = "描述你想完成的目标…",
}: ComposerProps) {
  const router = useRouter();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [internalValue, setInternalValue] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<AttachmentChip[]>([]);
  const [contextRefs, setContextRefs] = useState<ContextChip[]>([]);
  const [uploading, setUploading] = useState(0);
  const [contextOpen, setContextOpen] = useState(false);

  const text = value ?? internalValue;
  const setText = (next: string) => {
    if (onValueChange) onValueChange(next);
    else setInternalValue(next);
  };

  useEffect(() => {
    if (autoFocus && !disabled) textareaRef.current?.focus();
  }, [autoFocus, disabled]);

  useEffect(() => {
    if (!menuOpen) return;
    const timer = window.setTimeout(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    setAttachments([]);
    setContextRefs([]);
    setUploading(0);
  }, [conversationId]);

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1) % items.length].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1].focus();
    } else if (event.key === "Escape") {
      setMenuOpen(false);
    }
  }

  const canSend = text.trim().length > 0 && !disabled && !sending && uploading === 0;

  async function uploadFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    const incoming = [...files];
    const totalExisting = attachments.reduce((sum, item) => sum + item.size, 0);
    const totalIncoming = incoming.reduce((sum, file) => sum + file.size, 0);
    if (attachments.length + incoming.length > 5) {
      showToast("单条消息最多上传 5 个附件");
      return;
    }
    if (totalExisting + totalIncoming > 10 * 1024 * 1024) {
      showToast("附件总大小不能超过 10MB");
      return;
    }

    for (const file of incoming) {
      if (file.size > 5 * 1024 * 1024) {
        showToast(`${file.name} 超过 5MB，已跳过`);
        continue;
      }
      setUploading((count) => count + 1);
      try {
        const form = new FormData();
        form.set("file", file);
        if (projectId) form.set("project_id", projectId);
        if (conversationId) form.set("conversation_id", conversationId);
        const response = await fetch("/api/attachments", { method: "POST", body: form });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          showToast(payload?.error?.message ?? `上传 ${file.name} 失败`);
          continue;
        }
        setAttachments((current) => [
          ...current,
          {
            id: payload.data.id,
            name: payload.data.name,
            size: payload.data.size,
            kind: payload.data.kind,
          },
        ]);
      } catch {
        showToast(`上传 ${file.name} 失败`);
      } finally {
        setUploading((count) => Math.max(0, count - 1));
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function removeAttachment(id: string) {
    setAttachments((current) => current.filter((item) => item.id !== id));
    try {
      await fetch(`/api/attachments/${id}`, { method: "DELETE" });
    } catch {
      // best effort; the chip is already gone
    }
  }

  async function send() {
    const content = text.trim();
    if (!content || disabled || sending || uploading > 0) return;
    setSending(true);
    setError(null);

    try {
      let targetId = conversationId;
      if (!targetId) {
        const created = await fetch("/api/conversations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project_id: projectId }),
        });
        const createdPayload = await created.json();
        if (!created.ok) {
          setError(createdPayload?.error?.message ?? "创建任务失败");
          return;
        }
        targetId = createdPayload.data.id as string;
      }

      const posted = await fetch(`/api/conversations/${targetId}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content,
          attachment_ids: attachments.map((item) => item.id),
          context_ref_ids: contextRefs.map((item) => item.id),
        }),
      });
      const payload = await posted.json();
      if (!posted.ok) {
        setError(payload?.error?.message ?? "发送失败");
        return;
      }
      for (const warning of payload?.data?.warnings ?? []) showToast(String(warning));

      setText("");
      setAttachments([]);
      setContextRefs([]);
      if (conversationId) {
        router.refresh();
      } else {
        router.push(`/tasks/${targetId}`);
      }
    } catch {
      setError("发送失败，请重试");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="w-full">
      <div
        className={`rounded-xl bg-surface-tertiary p-3 shadow-composer transition-shadow duration-120 focus-within:shadow-focus ${
          disabled ? "opacity-60" : ""
        }`}
      >
        <textarea
          ref={textareaRef}
          value={text}
          disabled={disabled}
          rows={3}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
          placeholder={disabled ? (disabledHint ?? "当前不可发送") : placeholder}
          aria-label="描述目标"
          className="block min-h-[66px] w-full resize-none bg-transparent text-body text-ink-primary outline-none placeholder:text-ink-tertiary disabled:cursor-not-allowed"
        />

        {attachments.length > 0 || contextRefs.length > 0 ? (
          <div className="mt-1 flex flex-nowrap gap-1.5 overflow-x-auto md:flex-wrap">
            {attachments.map((attachment) => (
              <span
                key={attachment.id}
                className="inline-flex h-[26px] max-w-[240px] items-center gap-1 rounded-m bg-surface-base px-2 text-caption text-ink-secondary"
              >
                <span aria-hidden>{attachment.kind === "image" ? "🖼" : "📄"}</span>
                <span className="truncate">{attachment.name}</span>
                <span className="shrink-0 text-[11px] text-ink-tertiary">
                  {(attachment.size / 1024).toFixed(0)}KB
                </span>
                <button
                  type="button"
                  aria-label={`移除附件 ${attachment.name}`}
                  onClick={() => void removeAttachment(attachment.id)}
                  className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded-xs hover:bg-hover hover:text-ink-primary"
                >
                  <CloseIcon size={11} />
                </button>
              </span>
            ))}
            {contextRefs.map((ref) => (
              <span
                key={ref.id}
                className="inline-flex h-[26px] max-w-[240px] items-center gap-1 rounded-m bg-brand-tint8 px-2 text-caption text-brand-text"
              >
                <span aria-hidden>↗</span>
                <span className="truncate">{ref.title}</span>
                <button
                  type="button"
                  aria-label={`移除上下文 ${ref.title}`}
                  onClick={() =>
                    setContextRefs((current) => current.filter((item) => item.id !== ref.id))
                  }
                  className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded-xs hover:bg-hover"
                >
                  <CloseIcon size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <div className="mt-1 flex items-end justify-between">
          <div ref={menuRef} className="relative">
            <button
              type="button"
              aria-label="添加附件或上下文"
              title="添加附件或上下文"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={disabled}
              onClick={() => setMenuOpen((open) => !open)}
              className="inline-flex h-8 w-8 items-center justify-center rounded-m text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-40"
            >
              <PlusIcon />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".md,.txt,.csv,.json,.log,.yaml,.yml,text/*,image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              onChange={(event) => void uploadFiles(event.target.files)}
            />
            {menuOpen ? (
              <div
                role="menu"
                aria-label="添加附件或上下文"
                onKeyDown={handleMenuKeyDown}
                className="absolute bottom-10 left-0 z-50 w-60 rounded-l bg-surface-elevated p-1 shadow-pop max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-[60] max-md:w-full max-md:rounded-b-none max-md:rounded-t-xl max-md:p-2 max-md:animate-enter"
              >
                <MenuButton
                  onClick={() => {
                    setMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                >
                  上传附件
                  <span className="ml-auto text-caption text-ink-tertiary">文本 / 图片</span>
                </MenuButton>
                <MenuButton
                  onClick={() => {
                    setMenuOpen(false);
                    setContextOpen(true);
                  }}
                >
                  关联上下文
                  <span className="ml-auto text-caption text-ink-tertiary">引用历史任务</span>
                </MenuButton>
                <MenuButton
                  onClick={() => {
                    setMenuOpen(false);
                    router.push("/schedules");
                  }}
                >
                  创建定时任务
                  <span className="ml-auto text-caption text-ink-tertiary">按周期执行</span>
                </MenuButton>
              </div>
            ) : null}
          </div>

          <button
            type="button"
            aria-label="发送"
            title="发送"
            onClick={() => void send()}
            disabled={!canSend}
            className="inline-flex h-8 w-8 items-center justify-center rounded-[10px] bg-brand text-white transition-colors duration-120 hover:bg-brand-hover disabled:cursor-not-allowed disabled:bg-ink-tertiary"
          >
            <ArrowUpIcon size={16} />
          </button>
        </div>
      </div>

      <div className="mt-1.5 flex min-h-[18px] items-center justify-between gap-3">
        {error ? (
          <p role="alert" className="text-caption text-danger">
            {error}
          </p>
        ) : uploading > 0 ? (
          <p className="text-caption text-ink-secondary">附件上传中，完成后可发送…</p>
        ) : disabled && disabledHint ? (
          <p className="text-caption text-ink-tertiary">{disabledHint}</p>
        ) : (
          <span />
        )}
        <p className="text-caption text-ink-tertiary">Enter 发送 · Shift + Enter 换行</p>
      </div>

      <ContextPicker
        open={contextOpen}
        currentConversationId={conversationId}
        selected={contextRefs}
        onClose={() => setContextOpen(false)}
        onConfirm={(selected) => {
          setContextRefs(selected);
          setContextOpen(false);
        }}
      />
    </div>
  );
}

function MenuButton({
  children,
  onClick,
}: {
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex h-9 w-full items-center gap-2 rounded-m px-2.5 text-left text-small text-ink-primary transition-colors duration-120 hover:bg-hover"
    >
      {children}
    </button>
  );
}
