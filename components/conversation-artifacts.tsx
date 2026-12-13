"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { AGENTS, type AgentKey } from "@/lib/agents";
import { CloseIcon } from "@/components/icons";
import type { ArtifactSummary } from "@/components/artifact-status-line";
import {
  FilePreviewDialog,
  downloadArtifactFile,
  formatFileSize,
  type ArtifactFileTarget,
} from "@/components/file-preview";

interface ConversationFile {
  artifactId: string;
  agentKey: string;
  path: string;
  size: number;
}

function conversationFiles(artifacts: ArtifactSummary[]): ConversationFile[] {
  return artifacts.flatMap((artifact) =>
    (artifact.files ?? []).map((file) => ({
      artifactId: artifact.id,
      agentKey: artifact.agentKey,
      path: file.path,
      size: file.size,
    })),
  );
}

function agentName(key: string): string {
  return AGENTS[key as AgentKey]?.name ?? key;
}

/** 普通任务没有项目抽屉，用会话级的「产出文件」按钮承载查看/下载入口。 */
export function ConversationArtifactsButton({
  title,
  artifacts,
}: {
  title: string;
  artifacts: ArtifactSummary[];
}) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ArtifactFileTarget | null>(null);
  const files = conversationFiles(artifacts);

  if (files.length === 0) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="press inline-flex h-7 shrink-0 items-center gap-1 rounded-m bg-brand-tint8 px-2.5 text-caption font-medium text-brand-text ring-1 ring-brand-tint30 transition-colors duration-120 hover:bg-brand-tint12"
      >
        <span aria-hidden>📎</span>
        产出文件
        <span className="rounded-full bg-brand px-1.5 text-micro text-white">{files.length}</span>
      </button>

      {open && typeof document !== "undefined"
        ? createPortal(
            <div className="fixed inset-0 z-[60] flex animate-fade justify-end bg-[rgba(12,12,12,.24)] backdrop-blur-[1px]">
              <button
                type="button"
                aria-label="关闭产出文件抽屉"
                className="absolute inset-0 cursor-default"
                onClick={() => setOpen(false)}
              />
              <aside
                role="dialog"
                aria-modal="true"
                aria-label="产出文件"
                className="relative flex h-dvh w-[480px] max-w-full animate-slide-right flex-col bg-surface-elevated shadow-float"
              >
                <header className="flex h-14 shrink-0 items-center justify-between border-b-[.5px] border-line-subtle px-6">
                  <div className="min-w-0">
                    <h2 className="text-h3 text-ink-primary">产出文件</h2>
                    <p className="truncate text-caption text-ink-tertiary">
                      {title} · {files.length} 个文件
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="关闭"
                    onClick={() => setOpen(false)}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-m text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
                  >
                    <CloseIcon size={16} />
                  </button>
                </header>

                <div className="min-h-0 flex-1 overflow-y-auto p-4">
                  <ul className="space-y-1">
                    {files.map((file) => (
                      <li
                        key={`${file.artifactId}:${file.path}`}
                        className="flex items-center gap-2 rounded-m px-2 py-2 hover:bg-hover"
                      >
                        <span aria-hidden className="shrink-0 text-ink-tertiary">
                          📄
                        </span>
                        <span className="min-w-0 flex-1">
                          <span
                            className="block truncate font-mono text-small text-ink-primary"
                            title={file.path}
                          >
                            {file.path}
                          </span>
                          <span className="block truncate text-caption text-ink-tertiary">
                            {agentName(file.agentKey)} · {formatFileSize(file.size)}
                          </span>
                        </span>
                        <button
                          type="button"
                          aria-label={`查看 ${file.path}`}
                          onClick={() =>
                            setPreview({
                              artifactId: file.artifactId,
                              path: file.path,
                              size: file.size,
                            })
                          }
                          className="press shrink-0 rounded-s px-1.5 py-0.5 text-caption font-medium text-brand-text transition-colors duration-120 hover:bg-brand-tint8"
                        >
                          查看
                        </button>
                        <button
                          type="button"
                          aria-label={`下载 ${file.path}`}
                          onClick={() => void downloadArtifactFile(file)}
                          className="press shrink-0 rounded-s px-1.5 py-0.5 text-caption text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
                        >
                          下载
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>

                <FilePreviewDialog file={preview} onClose={() => setPreview(null)} />
              </aside>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
