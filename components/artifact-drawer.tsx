"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { CloseIcon } from "@/components/icons";
import type { ArtifactFileSummary, ArtifactSummary } from "@/components/artifact-status-line";

interface ArtifactDrawerProps {
  project: { id: string; name: string; folderPath: string } | null;
  open: boolean;
  onClose: () => void;
}

function statusLabel(status: ArtifactSummary["status"]): { text: string; className: string } {
  switch (status) {
    case "written":
      return { text: "已保存", className: "text-success" };
    case "failed":
      return { text: "保存失败", className: "text-danger" };
    case "skipped":
      return { text: "未保存", className: "text-ink-tertiary" };
    default:
      return { text: "正在保存", className: "text-ink-secondary" };
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function fileStatusLabel(status: ArtifactFileSummary["status"]): {
  text: string;
  className: string;
} {
  switch (status) {
    case "delivered":
      return { text: "已交付", className: "text-success" };
    case "failed":
      return { text: "未交付", className: "text-danger" };
    default:
      return { text: "交付中", className: "text-ink-secondary" };
  }
}

export function ArtifactDrawer({ project, open, onClose }: ArtifactDrawerProps) {
  const router = useRouter();
  const [artifacts, setArtifacts] = useState<(ArtifactSummary & { size: number; writtenAt: string | null })[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/projects/${project.id}/artifacts`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error?.message ?? "加载失败");
      setArtifacts(payload.data as (ArtifactSummary & { size: number; writtenAt: string | null })[]);
    } catch {
      setError("加载产出失败，请重试");
    } finally {
      setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !project || typeof document === "undefined") return null;

  const groups = new Map<string, typeof artifacts>();
  for (const artifact of artifacts) {
    const key = artifact.runId ?? "unknown";
    const group = groups.get(key) ?? [];
    group.push(artifact);
    groups.set(key, group);
  }

  const failedCount = artifacts.filter((artifact) => artifact.status === "failed").length;

  async function retryOne(id: string) {
    setBusy(true);
    try {
      await fetch(`/api/artifacts/${id}/retry`, { method: "POST" });
      await load();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function retryAll() {
    setBusy(true);
    try {
      await fetch(`/api/projects/${project!.id}/artifacts/retry-failed`, { method: "POST" });
      await load();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function openFolder() {
    await fetch("/api/runtime/folders/open", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: project!.folderPath }),
    });
  }

  return createPortal(
    <div className="fixed inset-0 z-[60] flex animate-fade justify-end bg-[rgba(12,12,12,.24)] backdrop-blur-[1px]">
      <button
        type="button"
        aria-label="关闭产出抽屉"
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="产出"
        className="relative flex h-dvh w-[480px] max-w-full animate-slide-right flex-col bg-surface-elevated shadow-float"
      >
        <header className="flex h-14 shrink-0 items-center justify-between border-b-[.5px] border-line-subtle px-6">
          <div className="min-w-0">
            <h2 className="text-h3 text-ink-primary">产出</h2>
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

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {loading ? (
            <p className="px-2 py-4 text-small text-ink-secondary">正在加载…</p>
          ) : error ? (
            <p role="alert" className="px-2 py-4 text-small text-danger">
              {error}
            </p>
          ) : artifacts.length === 0 ? (
            <p className="px-2 py-4 text-small text-ink-secondary">这个项目还没有产出</p>
          ) : (
            <div className="space-y-4">
              {[...groups.entries()].map(([runId, group]) => {
                const failed = group.filter((artifact) => artifact.status === "failed").length;
                const totalFiles = group.reduce(
                  (sum, artifact) => sum + 1 + (artifact.files?.length ?? 0),
                  0,
                );
                return (
                  <section key={runId}>
                    <p className="flex items-center justify-between px-2 text-caption text-ink-tertiary">
                      <span>
                        {new Date(group[0].writtenAt ?? new Date().toISOString()).toLocaleString("zh-CN")}
                        {" · "}
                        {totalFiles} 个文件
                      </span>
                      <span className={failed > 0 ? "text-danger" : "text-success"}>
                        {failed > 0 ? `${failed} 项失败` : "全部成功"}
                      </span>
                    </p>
                    <ul className="mt-1">
                      {group.map((artifact) => {
                        const status = statusLabel(artifact.status);
                        const files = artifact.files ?? [];
                        return (
                          <li key={artifact.id} className="rounded-m px-2 py-1.5 hover:bg-hover">
                            <div className="flex min-h-[36px] items-center gap-2">
                              <span aria-hidden className="text-ink-tertiary">📄</span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-small text-ink-primary">
                                  {artifact.fileName}
                                </span>
                                <span className="block truncate text-caption text-ink-tertiary">
                                  {artifact.agentKey} · {formatSize(artifact.size)} ·{" "}
                                  <span className={status.className}>{status.text}</span>
                                  {artifact.errorMessage ? ` · ${artifact.errorMessage}` : ""}
                                </span>
                              </span>
                              {artifact.status === "failed" ? (
                                <button
                                  type="button"
                                  onClick={() => void retryOne(artifact.id)}
                                  disabled={busy}
                                  className="shrink-0 rounded-s px-1.5 text-caption text-danger hover:underline disabled:opacity-60"
                                >
                                  重试
                                </button>
                              ) : null}
                            </div>
                            {files.length > 0 ? (
                              <ul
                                aria-label={`${artifact.fileName} 生成文件`}
                                className="mt-1 space-y-1 border-l border-line-subtle pl-4"
                              >
                                {files.map((file) => {
                                  const fileState = fileStatusLabel(file.status);
                                  return (
                                    <li
                                      key={file.path}
                                      title={file.path}
                                      className="flex items-center gap-1.5 text-caption"
                                    >
                                      <span aria-hidden className="text-ink-tertiary">📎</span>
                                      <span className="min-w-0 flex-1 truncate font-mono text-ink-secondary">
                                        {file.path}
                                      </span>
                                      <span className="shrink-0 text-ink-tertiary">
                                        {formatSize(file.size)}
                                      </span>
                                      <span className={`shrink-0 ${fileState.className}`}>
                                        {fileState.text}
                                      </span>
                                    </li>
                                  );
                                })}
                              </ul>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-2 border-t-[.5px] border-line-subtle px-4 py-3">
          <button
            type="button"
            onClick={() => void openFolder()}
            className="text-caption text-ink-secondary hover:text-ink-primary"
          >
            在文件管理器中打开
          </button>
          {failedCount > 0 ? (
            <button
              type="button"
              onClick={() => void retryAll()}
              disabled={busy}
              className="h-8 rounded-m bg-brand px-3 text-caption font-medium text-white hover:bg-brand-hover disabled:opacity-60"
            >
              {busy ? "补写中…" : `补写全部失败项（${failedCount}）`}
            </button>
          ) : null}
        </footer>
      </aside>
    </div>,
    document.body,
  );
}
