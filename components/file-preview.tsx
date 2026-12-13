"use client";

import { useEffect, useState } from "react";
import { Modal, ModalButton } from "@/components/modal";
import { showToast } from "@/components/toast";
import { copyText } from "@/lib/clipboard";

export interface ArtifactFileTarget {
  artifactId: string;
  path: string;
  size: number;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function fetchFile(target: ArtifactFileTarget): Promise<{ content: string; size: number }> {
  const response = await fetch(
    `/api/artifacts/${target.artifactId}/files?path=${encodeURIComponent(target.path)}`,
  );
  const payload = await response.json();
  if (!response.ok) throw new Error(payload?.error?.message ?? "加载文件失败");
  return { content: payload.data.content as string, size: payload.data.size as number };
}

/** 直接下载产出文件内容；内容来自服务端已持久化的产物。 */
export async function downloadArtifactFile(target: ArtifactFileTarget): Promise<void> {
  try {
    const { content } = await fetchFile(target);
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = target.path.split("/").pop() || target.path;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    showToast("已开始下载");
  } catch {
    showToast("下载失败，请重试");
  }
}

export function FilePreviewDialog({
  file,
  onClose,
}: {
  file: ArtifactFileTarget | null;
  onClose: () => void;
}) {
  const [content, setContent] = useState("");
  const [size, setSize] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    setContent("");
    setSize(file.size);
    setError(null);
    setLoading(true);
    fetchFile(file)
      .then((data) => {
        if (cancelled) return;
        setContent(data.content);
        setSize(data.size);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : "加载文件失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [file]);

  async function copy() {
    const copied = await copyText(content);
    showToast(copied ? "已复制文件内容" : "复制失败，请手动选择文本");
  }

  return (
    <Modal
      open={file !== null}
      onClose={onClose}
      title={file ? file.path.split("/").pop() || file.path : ""}
      description={file ? `${file.path} · ${formatFileSize(size)}` : undefined}
      widthClassName="max-w-[720px]"
      footer={
        <>
          <ModalButton onClick={() => void copy()} disabled={loading || Boolean(error) || !content}>
            复制内容
          </ModalButton>
          <ModalButton
            onClick={() => file && downloadArtifactFile(file)}
            disabled={loading || Boolean(error) || !content}
          >
            下载
          </ModalButton>
          <ModalButton variant="primary" onClick={onClose}>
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
  );
}
