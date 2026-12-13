"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { AGENTS, type AgentKey } from "@/lib/agents";
import { Markdown } from "@/components/markdown";
import { ArrowDownIcon, ArrowUpIcon } from "@/components/icons";
import type { MessageSummary } from "@/lib/conversations";
import { ArtifactStatusLine, type ArtifactSummary } from "@/components/artifact-status-line";
import { showToast } from "@/components/toast";
import { copyText } from "@/lib/clipboard";
import { quoteExcerpt } from "@/lib/quote";
import type { ReplyTargetSummary } from "@/lib/conversations";

export interface MessagePage {
  items: MessageSummary[];
  hasMore: boolean;
  totalBefore: number;
}

function roleOf(message: MessageSummary) {
  const key = (message.senderKey ?? "macro") as AgentKey;
  return AGENTS[key] ?? AGENTS.macro;
}

function replySenderName(replyTo: ReplyTargetSummary): string {
  if (replyTo.senderType === "user") return "你";
  const key = (replyTo.senderKey ?? "macro") as AgentKey;
  return AGENTS[key]?.name ?? "Macro";
}

function QuoteBlock({ replyTo }: { replyTo: ReplyTargetSummary }) {
  return (
    <div
      className="mb-2 rounded-r-s border-l-2 border-brand-tint30 bg-surface-secondary px-2 py-1 text-caption text-ink-secondary"
      title={replyTo.contentMd}
    >
      <span className="font-medium text-ink-primary">
        引用 {replySenderName(replyTo)}
      </span>
      <span className="ml-1">{quoteExcerpt(replyTo.contentMd)}</span>
    </div>
  );
}

function MessageActions({ message }: { message: MessageSummary }) {
  async function copy() {
    const ok = await copyText(message.contentMd);
    showToast(ok ? "已复制消息" : "复制失败，请手动选择文本");
  }

  function quote() {
    window.dispatchEvent(
      new CustomEvent("atoms:quote-message", {
        detail: {
          id: message.id,
          conversationId: message.conversationId,
          senderType: message.senderType,
          senderKey: message.senderKey,
          contentMd: message.contentMd,
          createdAt: message.createdAt,
        },
      }),
    );
  }

  function addToContext() {
    window.dispatchEvent(
      new CustomEvent("atoms:context-message", {
        detail: {
          id: message.id,
          conversationId: message.conversationId,
          senderType: message.senderType,
          senderKey: message.senderKey,
          contentMd: message.contentMd,
          createdAt: message.createdAt,
        },
      }),
    );
  }

  return (
    <div className="mt-1 flex items-center gap-1 opacity-100 transition-opacity duration-120 md:opacity-0 md:group-hover/message:opacity-100 md:group-focus-within/message:opacity-100">
      <button
        type="button"
        aria-label="引用回复"
        onClick={quote}
        className="press h-6 rounded-m px-1.5 text-caption text-ink-tertiary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
      >
        引用
      </button>
      <button
        type="button"
        aria-label="加入上下文"
        onClick={addToContext}
        className="press h-6 rounded-m px-1.5 text-caption text-ink-tertiary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
      >
        上下文
      </button>
      <button
        type="button"
        aria-label="复制消息"
        onClick={() => void copy()}
        className="press h-6 rounded-m px-1.5 text-caption text-ink-tertiary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
      >
        复制
      </button>
    </div>
  );
}

function MessageRow({
  message,
  artifact,
}: {
  message: MessageSummary;
  artifact?: ArtifactSummary;
}) {
  if (message.senderType === "user") {
    return (
      <div className="group/message flex flex-col items-end animate-message">
        <div
          className="max-w-[88%] whitespace-pre-wrap rounded-[16px_16px_4px_16px] bg-gradient-to-br from-[#f6f6f3] to-[#eeeee9] px-3.5 py-2.5 text-body text-ink-primary shadow-card ring-1 ring-line-subtle md:max-w-[72%]"
          title={new Date(message.createdAt).toLocaleString("zh-CN")}
        >
          {message.replyTo ? <QuoteBlock replyTo={message.replyTo} /> : null}
          {message.contentMd}
          {message.attachments?.length || message.contextRefs?.length ? (
            <span className="mt-2 flex flex-wrap gap-1.5">
              {message.attachments?.map((attachment) => (
                <span
                  key={attachment.id}
                  className="inline-flex h-[26px] max-w-[220px] items-center gap-1 rounded-m bg-surface-base px-2 text-caption text-ink-secondary"
                >
                  <span aria-hidden>{attachment.kind === "image" ? "🖼" : "📄"}</span>
                  <span className="truncate">{attachment.name}</span>
                </span>
              ))}
              {message.contextRefs?.map((ref) => (
                <span
                  key={ref.id}
                  className="inline-flex h-[26px] max-w-[220px] items-center gap-1 rounded-m bg-brand-tint8 px-2 text-caption text-brand-text"
                >
                  <span aria-hidden>↗</span>
                  <span className="truncate">{ref.title}</span>
                </span>
              ))}
            </span>
          ) : null}
        </div>
        <MessageActions message={message} />
      </div>
    );
  }

  if (message.senderType === "system") {
    return (
      <p className="text-center text-caption text-ink-tertiary">{message.contentMd}</p>
    );
  }

  const role = roleOf(message);
  return (
    <div className="group/message flex gap-2.5 animate-message">
      <span
        aria-hidden
        className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white shadow-card ring-2 ring-surface-base"
        style={{ background: `linear-gradient(145deg, ${role.color}, ${role.color}cc)` }}
      >
        {role.name.slice(0, 1)}
      </span>
      <div className="min-w-0 flex-1">
        <p
          className="text-small font-semibold text-ink-primary"
          title={new Date(message.createdAt).toLocaleString("zh-CN")}
        >
          {role.name}
          <span className="ml-2 font-normal text-caption text-ink-secondary">{role.purpose}</span>
        </p>
        <div className="surface-card mt-1 rounded-l border-[.5px] border-line-subtle px-3 py-3 shadow-card transition-shadow duration-200 ease-out-quint hover:shadow-pop md:px-3.5">
          {message.thinkingMd ? (
            <details className="mb-2 rounded-r-s bg-surface-secondary px-2.5 py-1.5">
              <summary className="cursor-pointer select-none text-caption text-ink-secondary">
                思考过程
              </summary>
              <div className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-5 text-ink-secondary">
                {message.thinkingMd}
              </div>
            </details>
          ) : null}
          {message.replyTo ? <QuoteBlock replyTo={message.replyTo} /> : null}
          <Markdown text={message.contentMd} />
          {artifact ? <ArtifactStatusLine artifact={artifact} /> : null}
        </div>
        <MessageActions message={message} />
      </div>
    </div>
  );
}

interface MessageListProps {
  conversationId: string;
  initial: MessagePage;
  footer?: ReactNode;
  artifacts?: ArtifactSummary[];
}

function artifactForMessage(
  artifacts: ArtifactSummary[],
  message: MessageSummary,
): ArtifactSummary | undefined {
  if (!message.runId || !message.senderKey) return undefined;
  const candidates = artifacts
    .filter((artifact) => artifact.runId === message.runId && artifact.agentKey === message.senderKey)
    .sort((a, b) => a.seq - b.seq);
  return candidates.at(-1);
}

const NEAR_BOTTOM_PX = 80;
const AT_TOP_PX = 8;

export function MessageList({
  conversationId,
  initial,
  footer,
  artifacts = [],
}: MessageListProps) {
  const [items, setItems] = useState<MessageSummary[]>(initial.items);
  const [hasMore, setHasMore] = useState(initial.hasMore);
  const [totalBefore, setTotalBefore] = useState(initial.totalBefore);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [newBelow, setNewBelow] = useState(false);
  const [atTop, setAtTop] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const firstRenderRef = useRef(true);
  const prependingRef = useRef(false);
  const initialIdsRef = useRef(initial.items.map((message) => message.id).join(","));

  function syncScrollState() {
    const element = scrollRef.current;
    if (!element) return;
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_BOTTOM_PX;
    atBottomRef.current = bottom;
    setAtBottom(bottom);
    setAtTop(element.scrollTop <= AT_TOP_PX);
    if (bottom) setNewBelow(false);
  }

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    function onScroll() {
      syncScrollState();
    }
    syncScrollState();
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, []);

  // 内容（尤其是运行中的 RunLive footer）高度变化时，只要用户仍在底部就继续跟随最新一条。
  useEffect(() => {
    const content = contentRef.current;
    const element = scrollRef.current;
    if (!content || !element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!atBottomRef.current || prependingRef.current) return;
      element.scrollTop = element.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const signature = initial.items.map((message) => message.id).join(",");
    if (signature === initialIdsRef.current) return;
    initialIdsRef.current = signature;
    setItems((previous) => {
      const existing = new Set(previous.map((message) => message.id));
      const additions = initial.items.filter((message) => !existing.has(message.id));
      return additions.length > 0 ? [...previous, ...additions] : previous;
    });
    setHasMore(initial.hasMore);
    setTotalBefore(initial.totalBefore);
  }, [initial]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (prependingRef.current) return;
    if (firstRenderRef.current || atBottomRef.current) {
      element.scrollTop = element.scrollHeight;
      firstRenderRef.current = false;
    } else {
      setNewBelow(true);
    }
    syncScrollState();
  }, [items.length]);

  async function loadOlder() {
    if (loadingOlder || items.length === 0) return;
    setLoadingOlder(true);
    prependingRef.current = true;
    const element = scrollRef.current;
    const beforeHeight = element?.scrollHeight ?? 0;
    const beforeTop = element?.scrollTop ?? 0;
    try {
      const response = await fetch(
        `/api/conversations/${conversationId}/messages?limit=10&before=${encodeURIComponent(items[0].id)}`,
      );
      const payload = await response.json();
      if (!response.ok) return;
      const page = payload.data as {
        items: MessageSummary[];
        has_more: boolean;
        total_before: number;
      };
      setItems((previous) => [...page.items, ...previous]);
      setHasMore(page.has_more);
      setTotalBefore(page.total_before);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (scrollRef.current) {
            scrollRef.current.scrollTop =
              scrollRef.current.scrollHeight - beforeHeight + beforeTop;
          }
          prependingRef.current = false;
          syncScrollState();
        });
      });
    } finally {
      setLoadingOlder(false);
    }
  }

  function scrollToTop() {
    const element = scrollRef.current;
    if (element) element.scrollTop = 0;
    syncScrollState();
  }

  function scrollToBottom() {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
    setNewBelow(false);
    syncScrollState();
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        data-testid="message-scroll"
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div
          ref={contentRef}
          className="mx-auto flex w-full max-w-[740px] flex-col gap-6 px-4 py-6 md:px-6"
        >
          {items.length === 0 ? (
            <p className="py-8 text-center text-small text-ink-secondary">
              还没有消息，描述一个目标开始吧。
            </p>
          ) : (
            <div className="flex justify-center">
              {hasMore ? (
                <button
                  type="button"
                  onClick={() => void loadOlder()}
                  disabled={loadingOlder}
                  className="press rounded-full bg-surface-secondary px-3 py-1 text-caption text-ink-secondary shadow-card ring-1 ring-line-subtle hover:bg-hover hover:text-ink-primary disabled:opacity-60"
                >
                  {loadingOlder ? "加载中…" : `查看更早的 ${totalBefore} 条`}
                </button>
              ) : (
                <span className="text-caption text-ink-tertiary">没有更早的消息了</span>
              )}
            </div>
          )}

          {items.map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              artifact={artifactForMessage(artifacts, message)}
            />
          ))}

          {footer}
        </div>
      </div>

      {!atTop || !atBottom ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex flex-col items-end gap-2 px-4 md:px-6">
          {!atTop ? (
            <button
              type="button"
              aria-label="回到顶部"
              onClick={scrollToTop}
              className="press pointer-events-auto inline-flex h-7 animate-pop items-center gap-1 rounded-full bg-surface-base px-2.5 text-caption text-ink-secondary shadow-card ring-1 ring-line-subtle transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
            >
              <ArrowUpIcon size={12} />
              回到顶部
            </button>
          ) : null}
          {!atBottom ? (
            <button
              type="button"
              aria-label="回到底部"
              onClick={scrollToBottom}
              className={`press pointer-events-auto inline-flex h-7 animate-pop items-center gap-1 rounded-full px-2.5 text-caption transition-colors duration-120 ${
                newBelow
                  ? "bg-brand font-medium text-white shadow-brand hover:bg-brand-hover"
                  : "bg-surface-base text-ink-secondary shadow-card ring-1 ring-line-subtle hover:bg-hover hover:text-ink-primary"
              }`}
            >
              <ArrowDownIcon size={12} />
              {newBelow ? "有新消息 ↓" : "回到底部"}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
