"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "@/components/icons";
import { ConversationActions } from "@/components/conversation-actions";
import { RunActivityIndicator } from "@/components/run-activity";
import { relativeTime } from "@/lib/format";
import type { ConversationSummary } from "@/lib/conversations";

interface TaskDrawerProps {
  project: { id: string; name: string; taskCount: number } | null;
  open: boolean;
  onClose: () => void;
}

export function TaskDrawer({ project, open, onClose }: TaskDrawerProps) {
  const [tasks, setTasks] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const projectId = project?.id ?? null;

  useEffect(() => {
    if (!open || !projectId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/projects/${projectId}/conversations`)
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload?.error?.message ?? "加载失败");
        if (!cancelled) setTasks(payload.data as ConversationSummary[]);
      })
      .catch(() => {
        if (!cancelled) setError("加载任务失败，请重试");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, reloadToken]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !project || typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-[60] flex animate-fade justify-end bg-[rgba(12,12,12,.24)] backdrop-blur-[1px]">
      <button
        type="button"
        aria-label="关闭任务抽屉"
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="全部任务"
        className="relative flex h-dvh w-[480px] max-w-full animate-slide-right flex-col bg-surface-elevated shadow-float"
      >
        <header className="flex h-14 shrink-0 items-center justify-between border-b-[.5px] border-line-subtle px-6">
          <div className="min-w-0">
            <h2 className="text-h3 text-ink-primary">全部任务</h2>
            <p className="truncate text-caption text-ink-tertiary">{project.name}</p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="inline-flex h-8 w-8 items-center justify-center rounded-m text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
          >
            <CloseIcon size={16} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loading ? (
            <p className="px-4 py-6 text-small text-ink-secondary">正在加载…</p>
          ) : error ? (
            <p role="alert" className="px-4 py-6 text-small text-danger">
              {error}
            </p>
          ) : tasks.length === 0 ? (
            <p className="px-4 py-6 text-small text-ink-secondary">这个项目还没有任务</p>
          ) : (
            <ul>
              {tasks.map((task) => (
                <li
                  key={task.id}
                  className="group/row relative flex items-center rounded-m transition-colors duration-120 hover:bg-hover"
                >
                  <Link
                    href={`/tasks/${task.id}`}
                    onClick={onClose}
                    className="flex h-14 min-w-0 flex-1 flex-col justify-center px-4"
                  >
                    <span className="truncate text-body-strong text-ink-primary">{task.title}</span>
                    <span className="text-caption text-ink-tertiary">
                      {task.messageCount} 条消息 · {relativeTime(task.updatedAt)}
                    </span>
                  </Link>
                  <span className="mr-2 flex shrink-0 items-center gap-1">
                    <RunActivityIndicator status={task.latestRunStatus} />
                    <span className="opacity-100 transition-opacity duration-140 md:opacity-0 md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100">
                      <ConversationActions
                        conversation={task}
                        onChanged={() => setReloadToken((value) => value + 1)}
                      />
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
