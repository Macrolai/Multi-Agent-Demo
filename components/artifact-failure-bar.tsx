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
    <div className="flex animate-slide-down items-center justify-between gap-3 rounded-m bg-danger-tint px-3 py-2 text-small text-danger ring-1 ring-inset ring-[rgba(201,68,74,.12)]">
      <span className="flex min-w-0 items-center gap-1.5">
        <span aria-hidden className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-[rgba(201,68,74,.10)] text-[10px] font-semibold">!</span>
        <span className="min-w-0">{count} 个产出未保存；消息内容已保留，可稍后补写。</span>
      </span>
      <button
        type="button"
        onClick={() => void retryAll()}
        disabled={busy}
        className="press shrink-0 rounded-m bg-danger px-2.5 py-1 text-caption font-medium text-white shadow-card hover:bg-[#b23a40] disabled:opacity-60"
      >
        {busy ? "补写中…" : "补写全部"}
      </button>
    </div>
  );
}
