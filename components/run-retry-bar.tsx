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
    <div className="flex items-center justify-between gap-3 rounded-m bg-danger-tint px-3 py-2 text-small text-danger">
      <span>{error ?? "上一次执行失败，已完成的任务与产出都已保留。"}</span>
      <button
        type="button"
        onClick={() => void retry()}
        disabled={retrying}
        className="shrink-0 rounded-m bg-danger px-2.5 py-1 text-caption font-medium text-white transition-colors duration-120 hover:bg-[#b23a40] disabled:opacity-60"
      >
        {retrying ? "重试中…" : "重试"}
      </button>
    </div>
  );
}
