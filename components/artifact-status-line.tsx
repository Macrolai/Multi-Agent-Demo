"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";

export interface ArtifactFileSummary {
  /** 与 Agent 声明一致的项目内相对路径。 */
  path: string;
  size: number;
  status: "delivered" | "failed" | "pending";
}

export interface ArtifactSummary {
  id: string;
  runId: string | null;
  taskId: string | null;
  agentKey: string;
  seq: number;
  fileName: string;
  relativePath: string;
  status: "pending" | "writing" | "written" | "failed" | "skipped";
  errorMessage: string | null;
  files?: ArtifactFileSummary[];
}

const FILE_STATUS = {
  delivered: { label: "已交付", className: "text-success" },
  failed: { label: "未交付", className: "text-danger" },
  pending: { label: "交付中", className: "text-ink-tertiary" },
} as const;

/** 逐个展示 Agent 通过 file= 块生成并交付到项目目录的文件。 */
function DeliveredFiles({ files }: { files?: ArtifactFileSummary[] }) {
  if (!files || files.length === 0) return null;
  return (
    <ul aria-label="生成文件" className="mt-1 flex flex-wrap gap-1.5">
      {files.map((file) => {
        const state = FILE_STATUS[file.status];
        return (
          <li
            key={file.path}
            title={file.path}
            data-status={file.status}
            aria-label={`${file.path}，${state.label}`}
            className="inline-flex h-[24px] max-w-[240px] items-center gap-1 rounded-m bg-surface-secondary px-1.5 text-caption text-ink-secondary"
          >
            <span aria-hidden>📎</span>
            <span className="truncate font-mono">{file.path}</span>
            <span aria-hidden className={`shrink-0 ${state.className}`}>
              {file.status === "delivered" ? "✓" : file.status === "failed" ? "!" : "…"}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function ArtifactStatusLine({ artifact }: { artifact: ArtifactSummary }) {
  const router = useRouter();
  const [retrying, setRetrying] = useState(false);

  async function retry() {
    setRetrying(true);
    try {
      await fetch(`/api/artifacts/${artifact.id}/retry`, { method: "POST" });
      router.refresh();
    } finally {
      setRetrying(false);
    }
  }

  let statusLine: ReactNode;
  if (artifact.status === "writing" || artifact.status === "pending") {
    statusLine = (
      <p className="flex items-center gap-1.5 text-caption text-ink-secondary">
        <span className="h-2.5 w-2.5 animate-spin rounded-full border border-brand border-t-transparent" />
        正在保存…
      </p>
    );
  } else if (artifact.status === "written") {
    statusLine = (
      <p className="flex min-w-0 items-center gap-1.5 text-caption text-success">
        <span aria-hidden>📄</span>
        <span className="truncate font-mono text-ink-secondary" title={artifact.relativePath}>
          {artifact.relativePath}
        </span>
        <span className="shrink-0">✓ 已保存</span>
      </p>
    );
  } else if (artifact.status === "failed") {
    statusLine = (
      <p className="flex items-center gap-2 text-caption text-danger">
        <span aria-hidden>!</span>
        <span>保存失败{artifact.errorMessage ? `：${artifact.errorMessage}` : ""}</span>
        <button
          type="button"
          onClick={() => void retry()}
          disabled={retrying}
          className="rounded-s px-1 text-caption text-danger underline-offset-2 hover:underline disabled:opacity-60"
        >
          {retrying ? "重试中…" : "重试"}
        </button>
      </p>
    );
  } else {
    statusLine = (
      <p
        className="flex items-center gap-1.5 text-caption text-ink-tertiary"
        title={artifact.errorMessage ?? undefined}
      >
        <span aria-hidden>—</span> 未保存{artifact.errorMessage ? `：${artifact.errorMessage}` : ""}
      </p>
    );
  }

  return (
    <div className="mt-2">
      {statusLine}
      <DeliveredFiles files={artifact.files} />
    </div>
  );
}
