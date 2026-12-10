"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpIcon,
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  PlusIcon,
} from "@/components/icons";
import { ContextPicker } from "@/components/context-picker";
import { Modal, ModalButton } from "@/components/modal";
import { FloatingLayer } from "@/components/floating-layer";
import { showToast } from "@/components/toast";
import { AGENTS, WORKER_ORDER } from "@/lib/agents";
import type { ContextSectionKind, RunContextView } from "@/lib/context";
import { quoteExcerpt } from "@/lib/quote";
import {
  browserDraftStorage,
  clearDraftKey,
  draftStorageKey,
  readDraftKey,
  writeDraftKey,
  type DraftStorage,
} from "@/lib/drafts";

interface ComposerProject {
  id: string;
  name: string;
  folderStatus?: string;
}

interface ComposerProps {
  projectId?: string | null;
  projects?: ComposerProject[];
  conversationId?: string | null;
  autoFocus?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  value?: string;
  onValueChange?: (value: string) => void;
  placeholder?: string;
  /** Phrases typed one after another in the empty input, used for per-agent hints. */
  placeholderPhrases?: string[];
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

interface QuoteTarget {
  id: string;
  conversationId: string;
  senderType: "user" | "agent" | "system";
  senderKey: string | null;
  contentMd: string;
  createdAt: string;
}

interface MessageContextRef {
  id: string;
  excerpt: string;
}

export function Composer({
  projectId = null,
  projects = [],
  conversationId = null,
  autoFocus = false,
  disabled = false,
  disabledHint,
  value,
  onValueChange,
  placeholder = "输入任务，@某个 Agent 执行，输入 # 关联项目上下文或新增附件",
  placeholderPhrases,
}: ComposerProps) {
  const router = useRouter();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [internalValue, setInternalValue] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<AttachmentChip[]>([]);
  const [contextRefs, setContextRefs] = useState<ContextChip[]>([]);
  const [uploading, setUploading] = useState(0);
  const [contextOpen, setContextOpen] = useState(false);
  const [linkedProjectId, setLinkedProjectId] = useState<string | null>(null);
  const [quoteTarget, setQuoteTarget] = useState<QuoteTarget | null>(null);
  const [messageContextRefs, setMessageContextRefs] = useState<MessageContextRef[]>([]);
  const [contextPriority, setContextPriority] = useState<ContextSectionKind[] | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [preview, setPreview] = useState<RunContextView | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [triggerMenu, setTriggerMenu] = useState<
    | null
    | { kind: "mention" | "hash"; start: number; end: number; query: string }
  >(null);
  const [triggerIndex, setTriggerIndex] = useState(0);
  const [typedPlaceholder, setTypedPlaceholder] = useState(
    placeholderPhrases?.[0] ?? placeholder,
  );

  const text = value ?? internalValue;
  const setText = (next: string) => {
    if (onValueChange) onValueChange(next);
    else setInternalValue(next);
  };
  const effectiveProjectId = projectId ?? linkedProjectId;
  const draftKey = draftStorageKey({ conversationId, projectId: effectiveProjectId });
  const linkedProject =
    projects.find((project) => project.id === linkedProjectId) ?? null;
  const mentionOptions = WORKER_ORDER.filter((key) =>
    AGENTS[key].name.toLowerCase().startsWith(triggerMenu?.query ?? ""),
  );
  const hashActions = [
    { key: "context" as const, label: "关联项目上下文", hint: "引用其他任务的消息" },
    { key: "attachment" as const, label: "新增附件", hint: "文本 / 图片" },
  ];

  // 会话草稿：按会话（未创建会话时按项目/全局）隔离，刷新与切换会话后恢复。
  const draftTextRef = useRef(text);
  draftTextRef.current = text;
  const setTextRef = useRef(setText);
  setTextRef.current = setText;
  const draftKeyRef = useRef<string | null>(null);
  const draftStorageRef = useRef<DraftStorage | null>(null);

  useEffect(() => {
    const storage = browserDraftStorage();
    draftStorageRef.current = storage;
    if (draftKeyRef.current === draftKey) {
      writeDraftKey(draftKey, text, storage);
      return;
    }
    // 切换草稿作用域前先把当前文本写回旧作用域。
    if (draftKeyRef.current) {
      writeDraftKey(draftKeyRef.current, text, storage);
    }
    draftKeyRef.current = draftKey;
    const stored = readDraftKey(draftKey, storage);
    if (stored !== text) setTextRef.current(stored);
  }, [draftKey, text]);

  useEffect(
    () => () => {
      if (draftKeyRef.current) {
        writeDraftKey(
          draftKeyRef.current,
          draftTextRef.current,
          draftStorageRef.current ?? browserDraftStorage(),
        );
      }
    },
    [],
  );

  useEffect(() => {
    function onFocusComposer() {
      textareaRef.current?.focus();
    }
    window.addEventListener("atoms:focus-composer", onFocusComposer);
    return () => window.removeEventListener("atoms:focus-composer", onFocusComposer);
  }, []);

  useEffect(() => {
    if (disabled) {
      setTypedPlaceholder(disabledHint ?? "当前不可发送");
      return;
    }
    if (text.length > 0) return;
    const phrases =
      placeholderPhrases && placeholderPhrases.length > 0 ? placeholderPhrases : [placeholder];
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      setTypedPlaceholder(phrases[0]);
      return;
    }
    let phraseIndex = 0;
    let charIndex = 0;
    let deleting = false;
    let timer = 0;
    setTypedPlaceholder("");
    const tick = () => {
      const phrase = phrases[phraseIndex];
      if (deleting) {
        charIndex = Math.max(0, charIndex - 1);
        setTypedPlaceholder(phrase.slice(0, charIndex));
        if (charIndex === 0) {
          deleting = false;
          phraseIndex = (phraseIndex + 1) % phrases.length;
          timer = window.setTimeout(tick, 260);
        } else {
          timer = window.setTimeout(tick, 28);
        }
        return;
      }
      charIndex += 1;
      setTypedPlaceholder(phrase.slice(0, charIndex));
      if (charIndex >= phrase.length) {
        deleting = true;
        timer = window.setTimeout(tick, 1600);
      } else {
        timer = window.setTimeout(tick, 62);
      }
    };
    timer = window.setTimeout(tick, 350);
    return () => window.clearTimeout(timer);
  }, [text, disabled, disabledHint, placeholder, placeholderPhrases]);

  useEffect(() => {
    if (autoFocus && !disabled) textareaRef.current?.focus();
  }, [autoFocus, disabled]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
  }, [text]);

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
    setQuoteTarget(null);
    setMessageContextRefs([]);
    setContextPriority(null);
    setPreview(null);
    setPreviewOpen(false);
  }, [conversationId]);

  useEffect(() => {
    function onAddMessageContext(event: Event) {
      const detail = (event as CustomEvent<QuoteTarget>).detail;
      if (!detail?.id) return;
      setMessageContextRefs((current) => {
        if (current.some((item) => item.id === detail.id)) return current;
        if (current.length >= 10) {
          showToast("最多关联 10 条消息");
          return current;
        }
        return [
          ...current,
          {
            id: detail.id,
            excerpt: quoteExcerpt(detail.contentMd, 60),
          },
        ];
      });
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    }
    window.addEventListener("atoms:context-message", onAddMessageContext);
    return () => window.removeEventListener("atoms:context-message", onAddMessageContext);
  }, []);

  useEffect(() => {
    function onQuoteMessage(event: Event) {
      const detail = (event as CustomEvent<QuoteTarget>).detail;
      if (!detail || !conversationId || detail.conversationId !== conversationId) return;
      setQuoteTarget(detail);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    }
    window.addEventListener("atoms:quote-message", onQuoteMessage);
    return () => window.removeEventListener("atoms:quote-message", onQuoteMessage);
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

  function chooseProject(id: string | null) {
    const project = projects.find((item) => item.id === id);
    if (project?.folderStatus && project.folderStatus !== "ok") return;
    setLinkedProjectId(id);
    setProjectMenuOpen(false);
    textareaRef.current?.focus();
  }

  function syncTrigger(override?: string) {
    const element = textareaRef.current;
    if (!element || disabled) {
      setTriggerMenu(null);
      return;
    }
    const currentValue = override ?? element.value;
    const caret = element.selectionStart ?? currentValue.length;
    const before = currentValue.slice(0, caret);
    const mention = /(?:^|[\s，,。.；;：:])@([A-Za-z]*)$/.exec(before);
    if (mention) {
      setTriggerMenu({
        kind: "mention",
        start: caret - mention[1].length - 1,
        end: caret,
        query: mention[1].toLowerCase(),
      });
      setTriggerIndex(0);
      return;
    }
    const hash = /(?:^|[\s，,。.；;：:])#([^\s#]*)$/.exec(before);
    if (hash) {
      setTriggerMenu({
        kind: "hash",
        start: caret - hash[1].length - 1,
        end: caret,
        query: hash[1],
      });
      setTriggerIndex(0);
      return;
    }
    setTriggerMenu(null);
  }

  function chooseMention(index: number) {
    const key = mentionOptions[index];
    if (!key || !triggerMenu) return;
    const before = text.slice(0, triggerMenu.start);
    const after = text.slice(triggerMenu.end);
    const inserted = `@${AGENTS[key].name} `;
    setText(before + inserted + after);
    setTriggerMenu(null);
    window.setTimeout(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      const position = before.length + inserted.length;
      element.setSelectionRange(position, position);
    }, 0);
  }

  function chooseHash(index: number) {
    const action = hashActions[index];
    if (!action || !triggerMenu) return;
    const before = text.slice(0, triggerMenu.start);
    const after = text.slice(triggerMenu.end);
    setText(before + after);
    setTriggerMenu(null);
    if (action.key === "context") {
      setContextOpen(true);
    } else {
      fileInputRef.current?.click();
    }
    window.setTimeout(() => {
      const element = textareaRef.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(before.length, before.length);
    }, 0);
  }

  function selectTriggerOption() {
    if (!triggerMenu) return;
    if (triggerMenu.kind === "mention") chooseMention(triggerIndex);
    else chooseHash(triggerIndex);
  }

  function moveTrigger(delta: number) {
    const count = triggerMenu?.kind === "mention" ? mentionOptions.length : hashActions.length;
    if (count === 0) return;
    setTriggerIndex((current) => (current + delta + count) % count);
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
        if (effectiveProjectId) form.set("project_id", effectiveProjectId);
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

  const SECTION_LABEL: Record<ContextSectionKind, string> = {
    quote: "引用回复",
    explicit_refs: "显式引用",
    message_refs: "消息引用",
    attachments: "附件",
    history: "会话历史",
    history_summary: "历史摘要",
  };

  async function loadPreview(priorityOverride?: ContextSectionKind[] | null) {
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const response = await fetch("/api/context/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversation_id: conversationId ?? undefined,
          attachment_ids: attachments.map((item) => item.id),
          context_ref_ids: contextRefs.map((item) => item.id),
          context_ref_message_ids: messageContextRefs.map((item) => item.id),
          reply_to_message_id: quoteTarget?.id,
          context_priority: priorityOverride ?? contextPriority ?? undefined,
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setPreviewError(payload?.error?.message ?? "预览失败");
        return;
      }
      const view = payload.data as RunContextView;
      setPreview(view);
      if (!priorityOverride) {
        setContextPriority(view.sections.map((section) => section.kind));
      }
    } catch {
      setPreviewError("预览失败，请重试");
    } finally {
      setPreviewLoading(false);
    }
  }

  function openPreview() {
    setPreviewOpen(true);
    setPreview(null);
    void loadPreview(contextPriority);
  }

  function moveSection(kind: ContextSectionKind, delta: number) {
    const order = preview?.sections.map((section) => section.kind) ?? contextPriority ?? [];
    const index = order.indexOf(kind);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= order.length) return;
    const next = [...order];
    [next[index], next[target]] = [next[target], next[index]];
    setContextPriority(next);
    void loadPreview(next);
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
          body: JSON.stringify({ project_id: effectiveProjectId }),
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
          context_ref_message_ids: messageContextRefs.map((item) => item.id),
          context_priority: contextPriority ?? undefined,
          ...(quoteTarget ? { reply_to_message_id: quoteTarget.id } : {}),
        }),
      });
      const payload = await posted.json();
      if (!posted.ok) {
        setError(payload?.error?.message ?? "发送失败");
        return;
      }
      for (const warning of payload?.data?.warnings ?? []) showToast(String(warning));

      clearDraftKey(draftKey, draftStorageRef.current ?? browserDraftStorage());
      setText("");
      setAttachments([]);
      setContextRefs([]);
      setMessageContextRefs([]);
      setQuoteTarget(null);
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
        className={`rounded-2xl border-[.5px] border-line bg-surface-elevated p-3 shadow-card transition-[box-shadow,border-color] duration-200 ease-out-quint focus-within:border-brand-tint30 focus-within:shadow-focus ${
          disabled ? "opacity-60" : ""
        }`}
      >
        {quoteTarget ? (
          <div className="mb-2 flex items-start gap-2 rounded-r-s bg-surface-secondary px-2.5 py-1.5 text-caption text-ink-secondary">
            <div className="min-w-0 flex-1">
              <span className="font-medium text-ink-primary">
                引用{" "}
                {quoteTarget.senderType === "user"
                  ? "你"
                  : AGENTS[(quoteTarget.senderKey ?? "macro") as keyof typeof AGENTS]?.name ??
                    "Macro"}
                ：
              </span>
              <span className="line-clamp-2">
                {quoteExcerpt(quoteTarget.contentMd, 120)}
              </span>
            </div>
            <button
              type="button"
              aria-label="取消引用"
              onClick={() => setQuoteTarget(null)}
              className="shrink-0 rounded-xs p-0.5 text-ink-tertiary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
            >
              <CloseIcon size={12} />
            </button>
          </div>
        ) : null}
        <div className="relative">
          <textarea
            ref={textareaRef}
            value={text}
            disabled={disabled}
            rows={3}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
              syncTrigger(event.target.value);
            }}
            onClick={() => syncTrigger()}
            onKeyUp={(event) => {
              if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) syncTrigger();
            }}
            onKeyDown={(event) => {
              if (triggerMenu) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  moveTrigger(event.key === "ArrowDown" ? 1 : -1);
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  const count =
                    triggerMenu.kind === "mention" ? mentionOptions.length : hashActions.length;
                  if (count > 0) {
                    event.preventDefault();
                    selectTriggerOption();
                    return;
                  }
                  setTriggerMenu(null);
                }
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder=""
            aria-label="描述目标"
            className="block max-h-[200px] min-h-[66px] w-full resize-none overflow-y-auto bg-transparent text-body text-ink-primary outline-none placeholder:text-ink-tertiary focus-visible:shadow-none disabled:cursor-not-allowed"
          />
          {text.length === 0 && !disabled ? (
            <div
              aria-hidden
              data-testid="animated-placeholder"
              className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap text-body text-ink-tertiary"
            >
              {typedPlaceholder}
              <span className="ml-px inline-block h-[1.05em] w-px translate-y-[0.18em] animate-caret bg-ink-tertiary align-baseline" />
            </div>
          ) : null}
        </div>

        <FloatingLayer
          open={triggerMenu !== null}
          anchor={textareaRef.current}
          onClose={() => setTriggerMenu(null)}
          align="start"
          role="listbox"
          ariaLabel={triggerMenu?.kind === "mention" ? "选择 Agent" : "插入上下文或附件"}
          panelClassName="animate-pop w-64 rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle"
        >
          {triggerMenu?.kind === "mention" ? (
            mentionOptions.length === 0 ? (
              <p className="px-2.5 py-2 text-small text-ink-tertiary">没有匹配的 Agent</p>
            ) : (
              mentionOptions.map((key, index) => {
                const agent = AGENTS[key];
                const active = index === triggerIndex;
                return (
                  <div
                    key={key}
                    role="option"
                    aria-selected={active}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setTriggerIndex(index)}
                    onClick={() => chooseMention(index)}
                    className={`flex h-11 cursor-pointer items-center justify-between rounded-m px-2.5 text-small transition-colors duration-120 ${
                      active ? "bg-hover text-ink-primary" : "text-ink-primary"
                    }`}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{agent.name}</span>
                      <span className="truncate text-[11px] leading-4 text-ink-tertiary">
                        {agent.role}
                      </span>
                    </span>
                  </div>
                );
              })
            )
          ) : (
            hashActions.map((action, index) => {
              const active = index === triggerIndex;
              return (
                <div
                  key={action.key}
                  role="option"
                  aria-selected={active}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setTriggerIndex(index)}
                  onClick={() => chooseHash(index)}
                  className={`flex h-10 cursor-pointer items-center justify-between rounded-m px-2.5 text-small transition-colors duration-120 ${
                    active ? "bg-hover text-ink-primary" : "text-ink-primary"
                  }`}
                >
                  <span className="truncate">{action.label}</span>
                  <span className="ml-2 shrink-0 text-caption text-ink-tertiary">
                    {action.hint}
                  </span>
                </div>
              );
            })
          )}
        </FloatingLayer>

        {attachments.length > 0 ||
        contextRefs.length > 0 ||
        messageContextRefs.length > 0 ||
        quoteTarget ? (
          <div className="mt-1 flex flex-nowrap items-center gap-1.5 overflow-x-auto md:flex-wrap">
            {attachments.map((attachment) => (
              <span
                key={attachment.id}
                className="inline-flex h-[26px] max-w-[240px] animate-pop items-center gap-1 rounded-m bg-surface-secondary px-2 text-caption text-ink-secondary ring-1 ring-line-subtle"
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
            {messageContextRefs.map((ref) => (
              <span
                key={ref.id}
                className="inline-flex h-[26px] max-w-[240px] animate-pop items-center gap-1 rounded-m bg-surface-base px-2 text-caption text-ink-secondary ring-1 ring-line-subtle"
              >
                <span aria-hidden>✎</span>
                <span className="truncate">{ref.excerpt}</span>
                <button
                  type="button"
                  aria-label={`移除消息引用 ${ref.excerpt}`}
                  onClick={() =>
                    setMessageContextRefs((current) =>
                      current.filter((item) => item.id !== ref.id),
                    )
                  }
                  className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded-xs hover:bg-hover"
                >
                  <CloseIcon size={11} />
                </button>
              </span>
            ))}
            {contextRefs.map((ref) => (
              <span
                key={ref.id}
                className="inline-flex h-[26px] max-w-[240px] animate-pop items-center gap-1 rounded-m bg-brand-tint8 px-2 text-caption text-brand-text ring-1 ring-inset ring-brand-tint12"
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
            <button
              type="button"
              onClick={openPreview}
              className="inline-flex h-[26px] shrink-0 items-center rounded-m bg-surface-base px-2 text-caption text-ink-secondary ring-1 ring-line-subtle transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
            >
              上下文预览
            </button>
          </div>
        ) : null}

        <div className="mt-1 flex items-end justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-0.5">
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
                className="absolute bottom-10 left-0 z-50 w-60 origin-bottom-left animate-pop rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-[60] max-md:w-full max-md:rounded-b-none max-md:rounded-t-xl max-md:p-2"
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

          {!projectId && projects.length > 0 ? (
            <div>
              <button
                ref={projectTriggerRef}
                type="button"
                aria-label="关联项目"
                aria-haspopup="listbox"
                aria-expanded={projectMenuOpen}
                disabled={disabled}
                onClick={() => setProjectMenuOpen((open) => !open)}
                className="inline-flex h-8 max-w-[180px] items-center gap-1 rounded-m px-2 text-caption text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-40"
              >
                <FolderIcon size={13} className="shrink-0" />
                <span className={`truncate ${linkedProject ? "" : "text-ink-tertiary"}`}>
                  {linkedProject?.name ?? "未关联"}
                </span>
                <ChevronDownIcon
                  size={10}
                  className={`shrink-0 text-ink-tertiary transition-transform duration-200 ease-out-quint ${projectMenuOpen ? "rotate-180" : ""}`}
                />
              </button>
              <FloatingLayer
                open={projectMenuOpen}
                anchor={projectTriggerRef.current}
                onClose={() => setProjectMenuOpen(false)}
                align="start"
                role="listbox"
                ariaLabel="关联项目"
                panelClassName="animate-pop w-56 rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle"
              >
                <div
                  role="option"
                  aria-selected={linkedProjectId === null}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => chooseProject(null)}
                  className={`flex h-8 cursor-pointer items-center justify-between rounded-m px-2.5 text-small transition-colors duration-120 ${
                    linkedProjectId === null ? "bg-hover text-ink-primary" : "text-ink-primary"
                  }`}
                >
                  不关联项目
                  {linkedProjectId === null ? (
                    <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-brand" />
                  ) : null}
                </div>
                {projects.map((project) => {
                  const unavailable = project.folderStatus && project.folderStatus !== "ok";
                  const selected = project.id === linkedProjectId;
                  return (
                    <div
                      key={project.id}
                      role="option"
                      aria-selected={selected}
                      aria-disabled={unavailable || undefined}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => chooseProject(project.id)}
                      className={`flex h-8 items-center justify-between rounded-m px-2.5 text-small transition-colors duration-120 ${
                        unavailable
                          ? "cursor-not-allowed text-ink-tertiary opacity-50"
                          : "cursor-pointer text-ink-primary hover:bg-hover"
                      }`}
                    >
                      <span className="truncate">{project.name}</span>
                      {selected ? (
                        <span aria-hidden className="ml-2 h-1.5 w-1.5 shrink-0 rounded-full bg-brand" />
                      ) : null}
                    </div>
                  );
                })}
              </FloatingLayer>
            </div>
          ) : null}

          </div>

          <button
            type="button"
            aria-label="发送"
            title="发送"
            onClick={() => void send()}
            disabled={!canSend}
            className="press inline-flex h-8 w-8 items-center justify-center rounded-[10px] bg-gradient-to-b from-[#5b7bff] to-brand text-white shadow-brand hover:to-brand-hover disabled:cursor-not-allowed disabled:bg-none disabled:bg-ink-tertiary disabled:shadow-none"
          >
            {sending ? (
              <span
                aria-hidden
                className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white"
              />
            ) : (
              <ArrowUpIcon size={16} />
            )}
          </button>
        </div>
      </div>

      <div className="mt-1.5 flex min-h-[18px] items-center justify-between gap-3">
        {error ? (
          <p role="alert" className="text-caption text-danger">
            {error}
          </p>
        ) : uploading > 0 ? (
          <p className="animate-pulse text-caption text-ink-secondary">附件上传中，完成后可发送…</p>
        ) : disabled && disabledHint ? (
          <p className="text-caption text-ink-tertiary">{disabledHint}</p>
        ) : (
          <span />
        )}
        <p className="text-caption text-ink-tertiary">Enter 发送 · Shift + Enter 换行</p>
      </div>

      <Modal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="上下文预览"
        description="按优先级调整各段；发送时会固化为本次消息的上下文快照。"
        widthClassName="max-w-[680px]"
        footer={
          <>
            <ModalButton onClick={() => setPreviewOpen(false)}>关闭</ModalButton>
            <ModalButton variant="primary" onClick={() => setPreviewOpen(false)}>
              使用此顺序
            </ModalButton>
          </>
        }
      >
        {previewLoading ? (
          <p className="py-4 text-small text-ink-secondary">正在计算上下文…</p>
        ) : previewError ? (
          <p role="alert" className="py-4 text-small text-danger">{previewError}</p>
        ) : preview ? (
          <div className="space-y-3 text-caption text-ink-secondary">
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-ink-tertiary">
              <span>
                使用 {preview.usedChars.toLocaleString()} / {preview.budgetChars.toLocaleString()} 字符
              </span>
              <span>版本 v{preview.version}</span>
              <span>来源：发送时预览</span>
            </div>

            {preview.sections.length === 0 ? (
              <p>当前没有附件、引用或引用回复上下文。</p>
            ) : (
              <ol className="space-y-2">
                {preview.sections.map((section, index) => (
                  <li
                    key={section.kind}
                    className="rounded-m border-[.5px] border-line-subtle bg-surface-secondary px-2.5 py-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-ink-primary">
                        {SECTION_LABEL[section.kind] ?? section.label}
                      </span>
                      <span className="tabular-nums">
                        {section.usedChars.toLocaleString()} / {section.originalChars.toLocaleString()} 字符
                      </span>
                      {section.truncated ? <span className="text-warn">已截断</span> : null}
                      <span className="ml-auto flex items-center gap-1">
                        <button
                          type="button"
                          aria-label={`上移${SECTION_LABEL[section.kind] ?? section.label}`}
                          disabled={index === 0}
                          onClick={() => moveSection(section.kind, -1)}
                          className="h-5 w-5 rounded-xs text-ink-tertiary hover:bg-hover hover:text-ink-primary disabled:opacity-30"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          aria-label={`下移${SECTION_LABEL[section.kind] ?? section.label}`}
                          disabled={index === preview.sections.length - 1}
                          onClick={() => moveSection(section.kind, 1)}
                          className="h-5 w-5 rounded-xs text-ink-tertiary hover:bg-hover hover:text-ink-primary disabled:opacity-30"
                        >
                          ↓
                        </button>
                      </span>
                    </div>
                    {section.preview ? (
                      <p className="mt-1 line-clamp-2 break-words text-ink-tertiary">
                        {section.preview}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}

            {preview.warnings.length > 0 ? (
              <ul className="space-y-1 rounded-m bg-surface-secondary px-2.5 py-2">
                {preview.warnings.map((warning, index) => (
                  <li
                    key={`${warning.code}-${index}`}
                    className={warning.severity === "warning" ? "text-danger" : "text-ink-tertiary"}
                  >
                    <span className="font-mono text-[11px]">{warning.code}</span>
                    <span className="ml-1.5">{warning.message}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            <details open>
              <summary className="cursor-pointer select-none font-medium text-ink-primary">
                完整上下文
              </summary>
              <pre className="mt-1 max-h-[220px] overflow-auto whitespace-pre-wrap break-words rounded-m bg-surface-secondary p-2 font-mono text-[11px] leading-5 text-ink-secondary">
                {preview.text || "（空）"}
              </pre>
            </details>
          </div>
        ) : null}
      </Modal>

      <ContextPicker
        open={contextOpen}
        currentConversationId={conversationId}
        projectId={effectiveProjectId}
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
