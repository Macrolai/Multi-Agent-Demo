"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ArrowUpIcon, PlusIcon } from "@/components/icons";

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

const MENU_ITEMS = [
  { label: "上传附件", hint: "文本与图片" },
  { label: "关联上下文", hint: "引用最近任务" },
  { label: "创建定时任务", hint: "按周期执行" },
];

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
  const [internalValue, setInternalValue] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  const canSend = text.trim().length > 0 && !disabled && !sending;

  async function send() {
    const content = text.trim();
    if (!content || disabled || sending) return;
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
        body: JSON.stringify({ content }),
      });
      const payload = await posted.json();
      if (!posted.ok) {
        setError(payload?.error?.message ?? "发送失败");
        return;
      }

      setText("");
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
            {menuOpen ? (
              <div
                role="menu"
                aria-label="添加附件或上下文"
                className="absolute bottom-10 left-0 z-50 w-64 rounded-l bg-surface-elevated p-1 shadow-pop"
              >
                {MENU_ITEMS.map((item) => (
                  <div
                    key={item.label}
                    role="menuitem"
                    aria-disabled="true"
                    className="flex cursor-not-allowed items-center justify-between rounded-m px-2.5 py-2 text-body text-ink-tertiary"
                  >
                    <span>{item.label}</span>
                    <span className="text-caption">D5 接入</span>
                  </div>
                ))}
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
        ) : disabled && disabledHint ? (
          <p className="text-caption text-ink-tertiary">{disabledHint}</p>
        ) : (
          <span />
        )}
        <p className="text-caption text-ink-tertiary">Enter 发送 · Shift + Enter 换行</p>
      </div>
    </div>
  );
}
