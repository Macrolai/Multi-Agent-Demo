"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Modal, ModalButton } from "@/components/modal";
import { showToast } from "@/components/toast";
import { copyText } from "@/lib/clipboard";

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

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function downloadText(fileName: string, content: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName.split("/").pop() || fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** 逐个展示 Agent 通过 file= 块生成的文件：项目产出已写盘，普通会话产出存于服务端。 */
function DeliveredFiles({
  files,
  storage,
  artifactId,
}: {
  files?: ArtifactFileSummary[];
  storage?: ArtifactSummary["storage"];
  artifactId: string;
}) {
  const [active, setActive] = useState<ArtifactFileSummary | null>(null);
  const [content, setContent] = useState("");
  const [size, setSize] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open(file: ArtifactFileSummary) {
    setActive(file);
    setContent("");
    setSize(file.size);
    setError(null);
    setLoading(true);
    try {
      const response = await fetch(
        `/api/artifacts/${artifactId}/files?path=${encodeURIComponent(file.path)}`,
      );
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error?.message ?? "加载文件失败");
      setContent(payload.data.content as string);
      setSize(payload.data.size as number);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载文件失败");
    } finally {
      setLoading(false);
    }
  }

  async function copy() {
    const ok = await copyText(content);
    showToast(ok ? "已复制文件内容" : "复制失败，请手动选择文本");
  }

  if (!files || files.length === 0) return null;

  return (
    <>
      <ul aria-label="生成文件" className="mt-1 flex flex-wrap gap-1.5">
        {files.map((file) => {
          const state = fileState(file, storage);
          return (
            <li key={file.path}>
              <button
                type="button"
                title={file.path}
                data-status={file.status}
                aria-label={`${file.path}，${state.label}`}
                onClick={() => void open(file)}
                className="press inline-flex h-[24px] max-w-[240px] items-center gap-1 rounded-m bg-surface-secondary px-1.5 text-caption text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
              >
                <span aria-hidden>📎</span>
                <span className="truncate font-mono">{file.path}</span>
                <span aria-hidden className={`shrink-0 ${state.className}`}>
                  {file.status === "delivered" ? "✓" : file.status === "failed" ? "!" : "…"}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      <Modal
        open={active !== null}
        onClose={() => setActive(null)}
        title={active ? active.path.split("/").pop() || active.path : ""}
        description={
          active ? `${active.path} · ${formatSize(size)}` : undefined
        }
        widthClassName="max-w-[720px]"
        footer={
          <>
            <ModalButton
              onClick={() => void copy()}
              disabled={loading || Boolean(error) || !content}
            >
              复制内容
            </ModalButton>
            <ModalButton
              onClick={() => active && downloadText(active.path, content)}
              disabled={loading || Boolean(error) || !content}
            >
              下载
            </ModalButton>
            <ModalButton variant="primary" onClick={() => setActive(null)}>
              关闭
            </ModalButton>
          </>
        }
      >
        {loading ? (
          <p className="text-small text-ink-secondary">正在加载文件…</p>
        ) : error ? (
          <p className="text-small text-danger">{error}</p>
        ) : (
          <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap rounded-m bg-surface-tertiary p-3 font-mono text-code leading-5 text-ink-primary">
            {content}
          </pre>
        )}
      </Modal>
    </>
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
