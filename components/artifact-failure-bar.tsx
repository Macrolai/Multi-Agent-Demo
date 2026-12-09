"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function ArtifactFailureBar({
  projectId,
  count,
}: {
  projectId: string;
  count: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function retryAll() {
    setBusy(true);
    try {
      await fetch(`/api/projects/${projectId}/artifacts/retry-failed`, { method: "POST" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-m bg-danger-tint px-3 py-2 text-small text-danger">
      <span>{count} 个产出未保存；消息内容已保留，可稍后补写。</span>
      <button
        type="button"
        onClick={() => void retryAll()}
        disabled={busy}
        className="shrink-0 rounded-m bg-danger px-2.5 py-1 text-caption font-medium text-white hover:bg-[#b23a40] disabled:opacity-60"
      >
        {busy ? "补写中…" : "补写全部"}
      </button>
    </div>
  );
}
