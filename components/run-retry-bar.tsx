"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function RunRetryBar({ runId }: { runId: string }) {
  const router = useRouter();
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function retry() {
    setRetrying(true);
    setError(null);
    try {
      const response = await fetch(`/api/runs/${runId}/retry`, { method: "POST" });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        setError(payload?.error?.message ?? "重试失败");
        setRetrying(false);
        return;
      }
      router.refresh();
    } catch {
      setError("重试失败，请稍后再试");
      setRetrying(false);
    }
  }

  return (
    <div className="flex animate-slide-down items-center justify-between gap-3 rounded-m bg-danger-tint px-3 py-2 text-small text-danger ring-1 ring-inset ring-[rgba(201,68,74,.12)]">
      <span className="flex min-w-0 items-center gap-1.5">
        <span aria-hidden className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-[rgba(201,68,74,.10)] text-[10px] font-semibold">!</span>
        <span className="min-w-0">{error ?? "上一次执行失败，已完成的任务与产出都已保留。"}</span>
      </span>
      <button
        type="button"
        onClick={() => void retry()}
        disabled={retrying}
        className="press shrink-0 rounded-m bg-danger px-2.5 py-1 text-caption font-medium text-white shadow-card hover:bg-[#b23a40] disabled:opacity-60"
      >
        {retrying ? "重试中…" : "重试"}
      </button>
    </div>
  );
}
