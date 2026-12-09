"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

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

  if (artifact.status === "writing" || artifact.status === "pending") {
    return (
      <p className="mt-2 flex items-center gap-1.5 text-caption text-ink-secondary">
        <span className="h-2.5 w-2.5 animate-spin rounded-full border border-brand border-t-transparent" />
        正在保存…
      </p>
    );
  }

  if (artifact.status === "written") {
    return (
      <p className="mt-2 flex min-w-0 items-center gap-1.5 text-caption text-success">
        <span aria-hidden>📄</span>
        <span className="truncate font-mono text-ink-secondary" title={artifact.relativePath}>
          {artifact.relativePath}
        </span>
        <span className="shrink-0">✓ 已保存</span>
      </p>
    );
  }

  if (artifact.status === "failed") {
    return (
      <p className="mt-2 flex items-center gap-2 text-caption text-danger">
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
  }

  return (
    <p
      className="mt-2 flex items-center gap-1.5 text-caption text-ink-tertiary"
      title={artifact.errorMessage ?? undefined}
    >
      <span aria-hidden>—</span> 未保存{artifact.errorMessage ? `：${artifact.errorMessage}` : ""}
    </p>
  );
}
