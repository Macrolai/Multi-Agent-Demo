"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  FilePreviewDialog,
  downloadArtifactFile,
  formatFileSize,
  type ArtifactFileTarget,
} from "@/components/file-preview";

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
  /** project：落项目本地目录；cloud：普通会话产出，仅由服务端持久化。 */
  storage?: "project" | "cloud";
  files?: ArtifactFileSummary[];
}

function fileState(
  file: ArtifactFileSummary,
  storage: ArtifactSummary["storage"],
): { label: string; className: string } {
  const cloud = storage === "cloud";
  switch (file.status) {
    case "delivered":
      return { label: cloud ? "已保存" : "已交付", className: "text-success" };
    case "failed":
      return { label: cloud ? "未保存" : "未交付", className: "text-danger" };
    default:
      return { label: cloud ? "保存中" : "交付中", className: "text-ink-tertiary" };
  }
}

/** 展示 Agent 通过 file= 块生成的文件：项目产出已写盘，普通会话产出存于服务端。 */
function DeliveredFiles({
  files,
  storage,
  artifactId,
}: {
  files?: ArtifactFileSummary[];
  storage?: ArtifactSummary["storage"];
  artifactId: string;
}) {
  const [preview, setPreview] = useState<ArtifactFileTarget | null>(null);

  if (!files || files.length === 0) return null;
  const storageLabel = storage === "cloud" ? "已保存到云端" : "已交付到项目";

  return (
    <div className="mt-2 overflow-hidden rounded-m border-[.5px] border-line-subtle bg-surface-secondary">
      <p className="flex items-center gap-1.5 border-b-[.5px] border-line-subtle px-2.5 py-1.5 text-caption font-medium text-ink-primary">
        <span aria-hidden>📎</span>
        产出文件
        <span className="rounded-full bg-surface-tertiary px-1.5 text-micro text-ink-secondary">
          {files.length}
        </span>
        <span className="ml-auto font-normal text-ink-tertiary">{storageLabel}</span>
      </p>
      <ul className="divide-y divide-line-subtle">
        {files.map((file) => {
          const state = fileState(file, storage);
          const target = { artifactId, path: file.path, size: file.size };
          return (
            <li
              key={file.path}
              data-status={file.status}
              className="flex items-center gap-2 px-2.5 py-1.5"
            >
              <span aria-hidden className="shrink-0 text-ink-tertiary">
                📄
              </span>
              <span
                className="min-w-0 flex-1 truncate font-mono text-caption text-ink-secondary"
                title={file.path}
              >
                {file.path}
              </span>
              <span className="shrink-0 text-caption text-ink-tertiary">
                {formatFileSize(file.size)}
              </span>
              <span className={`hidden shrink-0 text-caption sm:inline ${state.className}`}>
                {state.label}
              </span>
              <button
                type="button"
                aria-label={`查看 ${file.path}`}
                onClick={() => setPreview(target)}
                className="press shrink-0 rounded-s px-1.5 py-0.5 text-caption font-medium text-brand-text transition-colors duration-120 hover:bg-brand-tint8"
              >
                查看
              </button>
              <button
                type="button"
                aria-label={`下载 ${file.path}`}
                onClick={() => void downloadArtifactFile(target)}
                className="press shrink-0 rounded-s px-1.5 py-0.5 text-caption text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
              >
                下载
              </button>
            </li>
          );
        })}
      </ul>
      <FilePreviewDialog file={preview} onClose={() => setPreview(null)} />
    </div>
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
    statusLine =
      artifact.storage === "cloud" ? (
        <p className="flex min-w-0 items-center gap-1.5 text-caption text-success">
          <span aria-hidden>☁</span>
          <span className="truncate text-ink-secondary">{artifact.fileName}</span>
          <span className="shrink-0">✓ 已保存到云端</span>
        </p>
      ) : (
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
      <DeliveredFiles
        files={artifact.files}
        storage={artifact.storage}
        artifactId={artifact.id}
      />
    </div>
  );
}
